import { getAdminDb, handleCors, sendError } from '../../_lib/passkeyServer.js';
import {
  ensureRxShareToken,
  getClinicSettings,
  getWhatsAppOptOuts,
  isPhoneInOptOuts,
  isValidWhatsAppPhone,
  normalizeWhatsAppPhone,
  resolveTemplateLogText,
  resolveTemplateTargets,
  sendTemplateMessageWithAutoParams,
  writeWhatsAppLog
} from './metaClient.js';

const ACTIVE_STATUSES = new Set(['Confirmed', 'In Waiting', 'Consulting']);

export const DEFAULT_FOLLOWUP_REMINDER_DAYS = [1, 0, -1, -7];
export const MIN_FOLLOWUP_REMINDER_DAY = -90;
export const MAX_FOLLOWUP_REMINDER_DAY = 90;

export const FOLLOWUP_TRIGGER_BUCKETS = {
  1: { key: 'due_tomorrow', label: 'অহাকালি (আগন্তুক ১ দিন)', enLabel: 'Due Tomorrow' },
  0: { key: 'due_today', label: 'আজি', enLabel: 'Due Today' },
  '-1': { key: 'overdue_1d', label: "১ দিন উকলি গ'ল", enLabel: 'Overdue 1 Day' },
  '-7': { key: 'overdue_7d', label: "৭ দিন উকলি গ'ল", enLabel: 'Overdue 7 Days' }
};

function isAssameseTemplate(languageCode = '', templateName = '', clinicDefaultLang = '') {
  return /^as\b|_as$/i.test(String(languageCode || '').trim())
    || /_as$/i.test(String(templateName || '').trim())
    || String(clinicDefaultLang || '').trim().toLowerCase() === 'as';
}

const ASSAMESE_DIGITS = ['০', '১', '২', '৩', '৪', '৫', '৬', '৭', '৮', '৯'];

function toAssameseDigits(n) {
  return String(Math.abs(Math.trunc(Number(n) || 0)))
    .replace(/\d/g, (d) => ASSAMESE_DIGITS[Number(d)]);
}

/**
 * Normalizes doctor-configured follow-up reminder day offsets (`daysRemaining`).
 * Positive = days before due date, 0 = due today, negative = days overdue.
 * Falls back to DEFAULT_FOLLOWUP_REMINDER_DAYS only when `raw` is not an array.
 */
export function normalizeFollowupReminderDays(raw) {
  if (!Array.isArray(raw)) return [...DEFAULT_FOLLOWUP_REMINDER_DAYS];
  const unique = new Set();
  for (const item of raw) {
    const n = Number(item);
    if (!Number.isInteger(n)) continue;
    if (n < MIN_FOLLOWUP_REMINDER_DAY || n > MAX_FOLLOWUP_REMINDER_DAY) continue;
    unique.add(n);
  }
  return Array.from(unique).sort((a, b) => b - a);
}

/**
 * Returns { key, label } for any `daysRemaining` offset while preserving legacy keys.
 */
export function buildFollowupBucketMeta(daysRemaining) {
  const existing = FOLLOWUP_TRIGGER_BUCKETS[String(daysRemaining)];
  if (existing) return existing;
  if (daysRemaining > 1) {
    return {
      key: `due_in_${daysRemaining}d`,
      label: `আগন্তুক ${toAssameseDigits(daysRemaining)} দিন`,
      enLabel: `Due in ${daysRemaining} Days`
    };
  }
  const overdue = Math.abs(daysRemaining);
  return {
    key: `overdue_${overdue}d`,
    label: `${toAssameseDigits(overdue)} দিন উকলি গ'ল`,
    enLabel: overdue === 1 ? 'Overdue 1 Day' : `Overdue ${overdue} Days`
  };
}

/**
 * Builds a Map<string, { key, label }> for configured follow-up reminder days.
 */
export function resolveFollowupTriggerBuckets(rawDays) {
  const days = normalizeFollowupReminderDays(rawDays);
  const map = new Map();
  for (const d of days) {
    map.set(String(d), buildFollowupBucketMeta(d));
  }
  return { days, map };
}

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
    const force = Boolean(req.body?.force || req.query?.force === 'true');

    const clinicSettings = await getClinicSettings(db);
    if (clinicSettings.whatsappAutoFollowupEnabled === false) {
      return res.status(200).json({ ok: true, skipped: true, reason: 'disabled_in_settings' });
    }

    const { days: configuredDays, map: triggerBuckets } = resolveFollowupTriggerBuckets(
      clinicSettings.whatsappFollowupReminderDays
    );
    if (configuredDays.length === 0) {
      return res.status(200).json({
        ok: true,
        skipped: true,
        reason: 'no_reminder_days_configured',
        configuredDays: []
      });
    }

    // Daily idempotency guard: avoids re-scanning 6+ months of appointments if cron
    // hits `job=followup` or `job=both` more than once in the same IST day.
    let followupStateRef = null;
    if (!dryRun && !force) {
      try {
        const privateCol = db.collection('clinic_private');
        if (typeof privateCol?.doc === 'function') {
          followupStateRef = privateCol.doc('whatsapp_followup_state');
          const stateSnap = await followupStateRef.get();
          if (stateSnap?.exists && stateSnap.data()?.lastRunDateIst === todayIst) {
            return res.status(200).json({
              ok: true,
              job: 'followup',
              todayIst,
              skipped: true,
              reason: 'already_ran_today',
              matched: 0,
              sent: 0,
              failed: 0
            });
          }
        }
      } catch {
        followupStateRef = null;
      }
    }

    // Cap daily cron reads to configured max overdue window + 180d and a hard 1,000-doc ceiling
    const FOLLOWUP_QUERY_LIMIT = 1000;
    const maxOverdueDays = configuredDays.reduce((max, d) => (d < 0 ? Math.max(max, Math.abs(d)) : max), 0);
    const lookbackDays = maxOverdueDays + 180;
    const cutoffIso = addDaysIso(todayIst, -lookbackDays);
    const snap = await db
      .collection('appointments')
      .where('date', '>=', cutoffIso)
      .orderBy('date', 'desc')
      .limit(FOLLOWUP_QUERY_LIMIT)
      .get();
    const byPhone = new Map();

    snap.docs.forEach((docSnap) => {
      const apt = { id: docSnap.id, ...docSnap.data() };
      if (apt.status === 'Binned') return;
      const phoneDigits = normalizeWhatsAppPhone(apt.patientPhone).slice(-10);
      if (phoneDigits.length !== 10) return;
      if (!byPhone.has(phoneDigits)) byPhone.set(phoneDigits, []);
      byPhone.get(phoneDigits).push({ apt, ref: docSnap.ref });
    });

    const optOuts = await getWhatsAppOptOuts(db);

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

      const bucket = triggerBuckets.get(String(info.daysRemaining));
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

      if (isPhoneInOptOuts(optOuts, to)) {
        await writeWhatsAppLog(db, {
          type: 'followup_reminder',
          bookingId: latestApt.id,
          to,
          bucket: bucket.key,
          targetDate: info.targetDateStr,
          status: 'skipped_opted_out',
          error: 'skipped_opted_out'
        });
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

        let anySuccess = false;
        let allSkipped = true;
        for (const { templateName, languageCode } of targets) {
          const statusLabel = isAssameseTemplate(languageCode, templateName, clinicSettings.whatsappDefaultLang)
            ? bucket.label
            : (bucket.enLabel || bucket.label);
          const { result, resolved } = await sendTemplateMessageWithAutoParams({
            to,
            templateName,
            languageCode,
            kind: 'followup',
            db,
            fetchImpl,
            clinicSettings,
            apt: latestApt,
            statusLabel,
            targetDateStr: info.targetDateStr,
            rxShareToken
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
              clinicSettings,
              languageCode,
              templateName,
              statusLabel,
              targetDateStr: info.targetDateStr,
              bodyText: resolved?.bodyText || null,
              bodyParamValues: resolved?.bodyParamValues || null,
              bodyParamMap: resolved?.bodyParamMap || null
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

    if (!dryRun && failed === 0 && followupStateRef && typeof followupStateRef.set === 'function') {
      try {
        await followupStateRef.set(
          {
            lastRunDateIst: todayIst,
            lastRunAt: new Date(now instanceof Date ? now.getTime() : Date.now()).toISOString(),
            matched,
            sent,
            skipped,
            failed
          },
          { merge: true }
        );
      } catch {
        // Non-fatal: never fail the cron response after messages were sent.
      }
    }

    return res.status(200).json({
      ok: true,
      job: 'followup',
      todayIst,
      cutoffIso,
      lookbackDays,
      configuredDays,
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
