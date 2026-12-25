import { getAdminDb, handleCors, sendError } from '../../_lib/passkeyServer.js';
import {
  buildFollowupReminderComponents,
  ensureRxShareToken,
  getClinicSettings,
  isValidWhatsAppPhone,
  normalizeWhatsAppPhone,
  resolveTemplateLogText,
  resolveTemplateTargets,
  sendTemplateMessage,
  writeWhatsAppLog
} from './metaClient.js';

const ACTIVE_STATUSES = new Set(['Confirmed', 'In Waiting', 'Consulting']);

export const FOLLOWUP_TRIGGER_BUCKETS = {
  1: { key: 'due_tomorrow', label: 'অহাকালি (আগন্তুক ১ দিন)' },
  0: { key: 'due_today', label: 'আজি' },
  '-1': { key: 'overdue_1d', label: "১ দিন উকলি গ'ল" },
  '-7': { key: 'overdue_7d', label: "৭ দিন উকলি গ'ল" }
};

function convertDurationToDays(val, unit = 'weeks') {
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0) return null;
  const u = String(unit || 'weeks').toLowerCase();
  if (u.startsWith('day')) return Math.round(num);
  if (u.startsWith('week')) return Math.round(num * 7);
  if (u.startsWith('month')) return Math.round(num * 30);
  return Math.round(num * 7);
}

export function getTodayIstIso(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(now);
}

function isoToUtcDayMs(isoDate) {
  const match = String(isoDate || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return null;
  return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
}

function addDaysIso(baseIso, daysToAdd) {
  const baseMs = isoToUtcDayMs(baseIso);
  if (baseMs === null) return null;
  const d = new Date(baseMs + daysToAdd * 24 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10);
}

/**
 * Computes follow-up target date (YYYY-MM-DD) and daysRemaining vs todayIst.
 * Matches frontend `calculateFollowUpTarget()` in homeo/src/utils/clinicalUtils.js.
 */
export function calculateFollowUpTargetServer(apt, todayIst = getTodayIstIso()) {
  if (!apt) return null;
  const rx = apt.prescription || {};
  const consult = apt.consultation || {};
  const followUp = rx.followUp || consult.followUp;
  const followUpText = String(rx.followUpText || consult.followUpText || '');
  const baseDateRaw = apt.date || consult.recordedAt || apt.createdAt;
  const baseIso = String(baseDateRaw || '').slice(0, 10);

  let daysToAdd = null;
  if (followUp && followUp.enabled !== false) {
    daysToAdd = convertDurationToDays(followUp.val, followUp.unit || 'weeks');
  }
  if (daysToAdd === null && followUpText) {
    const match = followUpText.match(/(\d+)\s*(day|week|month)s?/i);
    if (match) daysToAdd = convertDurationToDays(match[1], match[2]);
  }
  if (daysToAdd === null) return null;

  const targetDateStr = addDaysIso(baseIso, daysToAdd);
  const targetMs = isoToUtcDayMs(targetDateStr);
  const todayMs = isoToUtcDayMs(todayIst);
  if (targetMs === null || todayMs === null) return null;

  const daysRemaining = Math.round((targetMs - todayMs) / (24 * 60 * 60 * 1000));
  return { targetDateStr, daysRemaining, daysToAdd };
}

function getSortTimestamp(apt) {
  const val = apt?.date || apt?.createdAt || '';
  const t = new Date(val).getTime();
  return Number.isNaN(t) ? 0 : t;
}

/**
 * Cron worker: sends morning 10:00 AM IST WhatsApp follow-up reminders
 * for daysRemaining in { +1 (tomorrow), 0 (today), -1 (1d overdue), -7 (7d overdue) }.
 * Invoked via POST /api/whatsapp/process-feedback-queue with { "job": "followup" }.
 */
export async function handleProcessFollowupReminders(req, res, deps = {}) {
  if (handleCors(req, res)) return;

  try {
    const db = deps.db || getAdminDb();
    const fetchImpl = deps.fetchImpl || fetch;
    const now = deps.now || new Date();
    const todayIst = getTodayIstIso(now);
    const dryRun = Boolean(req.body?.dryRun || req.query?.dryRun === 'true');

    const clinicSettings = await getClinicSettings(db);
    if (clinicSettings.whatsappAutoFollowupEnabled === false) {
      return res.status(200).json({ ok: true, skipped: true, reason: 'disabled_in_settings' });
    }

    const snap = await db.collection('appointments').get();
    const byPhone = new Map();

    snap.docs.forEach((docSnap) => {
      const apt = { id: docSnap.id, ...docSnap.data() };
      if (apt.status === 'Binned') return;
      const phoneDigits = normalizeWhatsAppPhone(apt.patientPhone).slice(-10);
      if (phoneDigits.length !== 10) return;
      if (!byPhone.has(phoneDigits)) byPhone.set(phoneDigits, []);
      byPhone.get(phoneDigits).push({ apt, ref: docSnap.ref });
    });

    let matched = 0;
    let sent = 0;
    let skipped = 0;
    let failed = 0;
    const preview = [];
    const pendingJobs = [];

    for (const [, records] of byPhone.entries()) {
      records.sort((a, b) => getSortTimestamp(b.apt) - getSortTimestamp(a.apt));
      const completedRecords = records.filter(
        (r) => r.apt.status === 'Completed' || r.apt.prescription || r.apt.consultation
      );
      if (completedRecords.length === 0) continue;

      const latest = completedRecords[0];
      const latestApt = latest.apt;
      const latestTs = getSortTimestamp(latestApt);

      // Skip if patient already has a newer active booking after the completed visit
      const hasNewerActiveBooking = records.some(
        (r) =>
          r.apt.id !== latestApt.id &&
          ACTIVE_STATUSES.has(r.apt.status) &&
          getSortTimestamp(r.apt) >= latestTs &&
          String(r.apt.date || '') >= todayIst
      );
      if (hasNewerActiveBooking) {
        skipped += 1;
        continue;
      }

      const info = calculateFollowUpTargetServer(latestApt, todayIst);
      if (!info) continue;

      const bucket = FOLLOWUP_TRIGGER_BUCKETS[String(info.daysRemaining)];
      if (!bucket) continue;

      matched += 1;

      if (latestApt.whatsappOptIn === false) {
        skipped += 1;
        continue;
      }

      const alreadySentMap = latestApt.whatsappFollowupRemindersSent || {};
      if (alreadySentMap[bucket.key]) {
        skipped += 1;
        continue;
      }

      const to = normalizeWhatsAppPhone(latestApt.patientPhone);
      if (!isValidWhatsAppPhone(to)) {
        skipped += 1;
        continue;
      }

      let targets;
      try {
        targets = resolveTemplateTargets('followup', clinicSettings, latestApt.preferredLang);
      } catch (err) {
        return res.status(200).json({
          ok: true,
          skipped: true,
          reason: err?.message || 'followup_template_not_configured'
        });
      }

      if (dryRun) {
        preview.push({
          bookingId: latestApt.id,
          to,
          bucket: bucket.key,
          daysRemaining: info.daysRemaining,
          targetDateStr: info.targetDateStr,
          templateName: targets[0].templateName,
          languageCode: targets[0].languageCode
        });
        continue;
      }

      pendingJobs.push({ latest, latestApt, to, bucket, info, targets });
    }

    // Send in bounded parallel batches of 5 so large runs finish well under cron-job.org's 30s timeout
    const BATCH_SIZE = 5;
    for (let i = 0; i < pendingJobs.length; i += BATCH_SIZE) {
      const batch = pendingJobs.slice(i, i + BATCH_SIZE);
      await Promise.all(batch.map(async ({ latest, latestApt, to, bucket, info, targets }) => {
        const rxShareToken = await ensureRxShareToken(db, latestApt);
        const components = buildFollowupReminderComponents(
          latestApt,
          bucket.label,
          info.targetDateStr,
          rxShareToken
        );

        let anySuccess = false;
        let allSkipped = true;
        for (const { templateName, languageCode } of targets) {
          const result = await sendTemplateMessage({
            to,
            templateName,
            languageCode,
            components,
            fetchImpl
          });

          await writeWhatsAppLog(db, {
            type: 'followup_reminder',
            bookingId: latestApt.id,
            to,
            templateName,
            languageCode,
            bucket: bucket.key,
            targetDate: info.targetDateStr,
            text: await resolveTemplateLogText({
              db,
              fetchImpl,
              kind: 'followup',
              apt: latestApt,
              languageCode,
              templateName,
              statusLabel: bucket.label,
              targetDateStr: info.targetDateStr
            }),
            status: result.ok ? 'sent' : (result.skipped ? 'skipped' : 'failed'),
            messageId: result.messageId || null,
            error: result.error || result.reason || null
          });

          if (result.ok) {
            anySuccess = true;
            allSkipped = false;
          } else if (!result.skipped) {
            allSkipped = false;
          }
        }

        if (anySuccess) {
          sent += 1;
          await latest.ref.update({
            [`whatsappFollowupRemindersSent.${bucket.key}`]: new Date().toISOString()
          });
        } else if (allSkipped) {
          skipped += 1;
        } else {
          failed += 1;
        }
      }));
    }

    return res.status(200).json({
      ok: true,
      job: 'followup',
      todayIst,
      dryRun,
      matched,
      sent,
      skipped,
      failed,
      ...(dryRun ? { preview } : {})
    });
  } catch (err) {
    return sendError(res, err, 'Failed to process follow-up reminders.');
  }
}
