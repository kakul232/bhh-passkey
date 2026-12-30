import { timingSafeEqual } from 'node:crypto';
import { getAdminDb, handleCors, sendError } from '../../_lib/passkeyServer.js';
import { getClinicSettings } from '../../whatsapp/_lib/metaClient.js';

const GRACE_MAP = { '30m': 30, '45m': 45, '60m': 60 };
const MAX_BIN_RETENTION_MS = 48 * 60 * 60 * 1000; // 48 hours (DPDPA retention window)

function isAuthorizedCron(req) {
  const secret = (
    process.env.MAINTENANCE_CRON_SECRET ||
    process.env.CRON_SECRET ||
    process.env.WHATSAPP_CRON_SECRET ||
    ''
  ).trim();
  if (!secret) return false;

  const authHeader = String(req.headers?.authorization || '');
  if (!authHeader.startsWith('Bearer ')) return false;
  const provided = authHeader.slice(7).trim();
  if (!provided || provided.length !== secret.length) return false;

  return timingSafeEqual(Buffer.from(provided), Buffer.from(secret));
}

function getQueryParam(req, name) {
  const raw = req?.query?.[name];
  if (Array.isArray(raw)) return String(raw[0] || '').trim();
  if (raw !== undefined && raw !== null) return String(raw).trim();
  if (typeof req?.url === 'string' && req.url.includes('?')) {
    try {
      const parsed = new URL(req.url, 'http://localhost');
      const val = parsed.searchParams.get(name);
      if (val !== null) return val.trim();
    } catch {
      // Ignore malformed req.url
    }
  }
  return '';
}

export function parseSlotToMinutes(slotStr) {
  if (!slotStr || typeof slotStr !== 'string') return -1;
  const match = slotStr.match(/(\d+):(\d+)\s*(AM|PM)/i);
  if (!match) return -1;
  let h = parseInt(match[1], 10);
  const m = parseInt(match[2], 10);
  const isPm = match[3].toUpperCase() === 'PM';
  if (h === 12) h = 0;
  if (isPm) h += 12;
  return h * 60 + m;
}

export function getCurrentIst(dateInput = new Date()) {
  const targetDate = dateInput instanceof Date ? dateInput : new Date(dateInput);
  const todayIso = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(targetDate);

  const istTimeString = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).format(targetDate);

  const [rawHours, mins] = istTimeString.split(':').map(Number);
  const hours = rawHours === 24 ? 0 : rawHours;
  const currentMinutes = hours * 60 + mins;

  return {
    todayIso,
    currentMinutes,
    timeString: `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')} IST`
  };
}

/**
 * Determines whether a confirmed appointment should have its slot released early
 * (leadMinutes before the scheduled slot) and transition to Delayed-WalkIn (Walk-in Priority).
 * Late same-day bookings made inside the pre-slot window are skipped.
 */
export function isEligibleForPreSlotRelease(apt, ist, leadMinutes) {
  if (!apt || (apt.status && apt.status !== 'Confirmed')) {
    return { eligible: false };
  }
  if (
    apt.subStatus === 'In-Waiting' ||
    apt.subStatus === 'Delayed-WalkIn' ||
    apt.slotReleased === true
  ) {
    return { eligible: false };
  }
  if (apt.date !== ist.todayIso || !apt.timeSlot) {
    return { eligible: false };
  }

  const slotMin = parseSlotToMinutes(apt.timeSlot);
  if (slotMin === -1) return { eligible: false };

  const releaseMin = slotMin - leadMinutes;

  if (apt.createdAt) {
    const createdDate = new Date(apt.createdAt);
    if (!Number.isNaN(createdDate.getTime())) {
      const createdIst = getCurrentIst(createdDate);
      if (createdIst.todayIso === ist.todayIso && createdIst.currentMinutes > releaseMin) {
        return { eligible: false };
      }
    }
  }

  if (ist.currentMinutes >= releaseMin) {
    return { eligible: true, slotMin, releaseMin };
  }

  return { eligible: false };
}

/**
 * Past-date unarrived Confirmed appointments (never In-Waiting) expire at 00:00 IST.
 */
export function isExpiredAtMidnight(apt, ist) {
  if (!apt || apt.status !== 'Confirmed') return { expired: false };
  if (apt.subStatus === 'In-Waiting' || apt.status === 'In-Waiting') return { expired: false };
  if (!apt.date || !ist?.todayIso) return { expired: false };
  return { expired: apt.date < ist.todayIso };
}

async function releaseBookedSlot(db, date, timeSlot, nowIso) {
  if (!date || !timeSlot) return;
  const slotRef = db.collection('booked_slots').doc(date);
  const snap = await slotRef.get();
  if (!snap.exists) return;
  const data = snap.data() || {};
  const currentSlots = Array.isArray(data.slots) ? data.slots : [];
  if (!currentSlots.includes(timeSlot)) return;
  const updated = currentSlots.filter((s) => s !== timeSlot);
  await slotRef.set({ slots: updated, updatedAt: nowIso }, { merge: true });
}

async function writeAuditLog(db, event) {
  try {
    await db.collection('audit_logs').add(event);
  } catch {
    // Non-fatal: never fail maintenance because audit write failed
  }
}

async function queryConfirmedUpTo(db, maxDateIso) {
  const col = db.collection('appointments');
  const baseQuery = col.where('status', '==', 'Confirmed');
  try {
    const snap = await baseQuery.where('date', '<=', maxDateIso).get();
    return snap.docs.map((d) => ({ id: d.id, ref: d.ref, ...d.data() }));
  } catch (err) {
    if (err?.code === 9 || String(err?.message || '').toLowerCase().includes('index')) {
      const snap = await baseQuery.get();
      return snap.docs.map((d) => ({ id: d.id, ref: d.ref, ...d.data() }));
    }
    throw err;
  }
}

async function queryBinnedUpTo(db, cutoffIso) {
  const col = db.collection('appointments');
  const baseQuery = col.where('status', '==', 'Binned');
  try {
    const snap = await baseQuery.where('binnedAt', '<=', cutoffIso).get();
    return snap.docs.map((d) => ({ id: d.id, ref: d.ref, ...d.data() }));
  } catch (err) {
    if (err?.code === 9 || String(err?.message || '').toLowerCase().includes('index')) {
      const snap = await baseQuery.get();
      return snap.docs.map((d) => ({ id: d.id, ref: d.ref, ...d.data() }));
    }
    throw err;
  }
}

/**
 * Scheduled clinic auto-maintenance endpoint (replaces auto-cancel-no-show-cron.yml GitHub Action):
 *   POST|GET /api/booking/auto-maintenance?job=all|no-show|purge&dryRun=true
 *
 * Auth: `Authorization: Bearer <MAINTENANCE_CRON_SECRET | CRON_SECRET | WHATSAPP_CRON_SECRET>`
 */
export async function handleAutoMaintenance(req, res, deps = {}) {
  if (handleCors(req, res)) return;
  if (req.method !== 'POST' && req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!isAuthorizedCron(req)) {
    return res.status(401).json({ error: 'Unauthorized cron request.' });
  }

  try {
    const db = deps.db || getAdminDb();
    const now = deps.now instanceof Date ? deps.now : new Date(deps.now || Date.now());
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const ist = getCurrentIst(now);

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const job = String(body.job || getQueryParam(req, 'job') || 'all').trim().toLowerCase();
    if (job !== 'all' && job !== 'no-show' && job !== 'purge') {
      return res.status(400).json({ error: `Invalid job "${job}". Expected all, no-show, or purge.` });
    }
    const dryRun = Boolean(body.dryRun === true || getQueryParam(req, 'dryRun') === 'true');

    const result = {
      ok: true,
      job,
      dryRun,
      todayIst: ist.todayIso,
      timeIst: ist.timeString,
      noShow: { skipped: false, released: 0, cancelled: 0 },
      purge: { purged: 0 },
      errors: []
    };

    // 1. Pre-slot release (Delayed-WalkIn) & midnight auto-cancel (past dates)
    if (job === 'all' || job === 'no-show') {
      const clinicSettings = await getClinicSettings(db);
      if (clinicSettings.autoCancelNoShowEnabled === false || clinicSettings.noShowGraceMinutes === 'disabled') {
        result.noShow.skipped = true;
        result.noShow.reason = 'disabled_in_settings';
      } else {
        const graceMinutes = GRACE_MAP[clinicSettings.noShowGraceMinutes] || 30;
        const confirmed = await queryConfirmedUpTo(db, ist.todayIso);
        const releasePreview = [];
        const cancelPreview = [];

        for (const apt of confirmed) {
          if (isExpiredAtMidnight(apt, ist).expired) {
            if (dryRun) {
              cancelPreview.push({ id: apt.id, date: apt.date, timeSlot: apt.timeSlot });
              continue;
            }
            try {
              const cancelReason = `Auto-cancelled at midnight: Patient did not arrive on scheduled date (${apt.date}).`;
              await db.collection('appointments').doc(apt.id).update({
                status: 'Cancelled',
                cancellationReason: cancelReason,
                cancelledAt: nowIso
              });
              if (!apt.slotReleased) {
                await releaseBookedSlot(db, apt.date, apt.timeSlot, nowIso);
              }
              await writeAuditLog(db, {
                category: 'PATIENT_NOTIFICATION',
                action: `No-Show Cancellation Alert (#${apt.id})`,
                details: `Appointment #${apt.id} was auto-cancelled due to no-show on ${apt.date}.`,
                actor: 'Vercel Cron Worker',
                status: 'SUCCESS',
                timestamp: nowIso,
                metadata: {
                  appointmentId: apt.id,
                  patientPhone: apt.patientPhone || '',
                  notificationType: 'NO_SHOW_CANCELLATION'
                }
              });
              await writeAuditLog(db, {
                category: 'SCHEDULE_MODIFY',
                action: `Cron Midnight Auto-Cancellation (${apt.id})`,
                details: `Booking #${apt.id} (${apt.patientName || ''}) for ${apt.timeSlot || ''} on ${apt.date} auto-cancelled at/after 00:00 IST.`,
                actor: 'Vercel Cron Worker',
                status: 'SUCCESS',
                timestamp: nowIso
              });
              result.noShow.cancelled += 1;
            } catch (err) {
              result.errors.push(`cancel:${apt.id}: ${err?.message || err}`);
            }
            continue;
          }

          const releaseCheck = isEligibleForPreSlotRelease(apt, ist, graceMinutes);
          if (releaseCheck.eligible) {
            if (dryRun) {
              releasePreview.push({ id: apt.id, date: apt.date, timeSlot: apt.timeSlot });
              continue;
            }
            try {
              const releaseNote = `Your ${apt.timeSlot} slot was opened for waiting patients. Your visit is still active today as Walk-in Priority — please check in at reception when you arrive.`;
              await db.collection('appointments').doc(apt.id).update({
                slotReleased: true,
                subStatus: 'Delayed-WalkIn',
                slotReleasedAt: nowIso,
                cancellationReason: releaseNote
              });
              await releaseBookedSlot(db, apt.date, apt.timeSlot, nowIso);
              await writeAuditLog(db, {
                category: 'SCHEDULE_MODIFY',
                action: `Cron Pre-Slot Release: Walk-in Priority (${apt.id})`,
                details: `Booking #${apt.id} (${apt.patientName || ''}) slot ${apt.timeSlot} on ${apt.date} released ${graceMinutes}m before slot. Retained as Walk-in Priority.`,
                actor: 'Vercel Cron Worker',
                status: 'SUCCESS',
                timestamp: nowIso
              });
              result.noShow.released += 1;
            } catch (err) {
              result.errors.push(`release:${apt.id}: ${err?.message || err}`);
            }
          }
        }

        result.noShow.graceMinutes = graceMinutes;
        if (dryRun) {
          result.noShow.wouldRelease = releasePreview;
          result.noShow.wouldCancel = cancelPreview;
        }
      }
    }

    // 2. Permanent Recycle Bin purge (>48h retention under DPDPA)
    if (job === 'all' || job === 'purge') {
      const cutoffIso = new Date(nowMs - MAX_BIN_RETENTION_MS).toISOString();
      const binned = await queryBinnedUpTo(db, cutoffIso);
      const expired = binned.filter((apt) => {
        if (!apt.binnedAt) return true;
        const binnedMs = new Date(apt.binnedAt).getTime();
        return Number.isNaN(binnedMs) || (nowMs - binnedMs) >= MAX_BIN_RETENTION_MS;
      });

      if (dryRun) {
        result.purge.wouldPurge = expired.map((apt) => ({ id: apt.id, binnedAt: apt.binnedAt || null }));
      } else {
        for (const apt of expired) {
          try {
            await db.collection('appointments').doc(apt.id).delete();
            await releaseBookedSlot(db, apt.date, apt.timeSlot, nowIso);
            await writeAuditLog(db, {
              category: 'DPDPA_DATA_ERASURE',
              action: `Cron Auto-Purge: 48-Hour Recycle Bin Expiration (${apt.id})`,
              details: `Appointment #${apt.id} (${apt.patientName || ''}) permanently deleted after 48-hour statutory recycle bin retention under DPDP Act 2023 Sec 8(7).`,
              actor: 'Vercel Cron Worker',
              status: 'SUCCESS',
              timestamp: nowIso
            });
            result.purge.purged += 1;
          } catch (err) {
            result.errors.push(`purge:${apt.id}: ${err?.message || err}`);
          }
        }
      }
    }

    return res.status(200).json(result);
  } catch (err) {
    return sendError(res, err, 'Failed to run clinic auto-maintenance.');
  }
}
