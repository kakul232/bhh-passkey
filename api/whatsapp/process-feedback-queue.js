import { timingSafeEqual } from 'node:crypto';
import { getAdminDb, sendError } from '../_lib/passkeyServer.js';
import {
  buildFeedbackComponents,
  ensureRxShareToken,
  getClinicSettings,
  isValidWhatsAppPhone,
  normalizeWhatsAppPhone,
  resolveTemplateTargets,
  sendTemplateMessage,
  writeWhatsAppLog
} from './_lib/metaClient.js';
import { handleProcessFollowupReminders } from './_lib/followupRemindersHandler.js';

function isAuthorizedCron(req) {
  const secret = (process.env.WHATSAPP_CRON_SECRET || process.env.CRON_SECRET || '').trim();
  if (!secret) return false;

  const authHeader = String(req.headers?.authorization || '');
  if (!authHeader.startsWith('Bearer ')) return false;
  const provided = authHeader.slice(7).trim();
  if (!provided || provided.length !== secret.length) return false;

  return timingSafeEqual(Buffer.from(provided), Buffer.from(secret));
}

/**
 * Scheduled worker to dispatch delayed (or missed immediate) post-visit feedback WhatsApp messages.
 */
export async function handleProcessFeedbackQueue(req, res, deps = {}) {
  if (req.method !== 'POST' && req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  if (!isAuthorizedCron(req)) {
    return res.status(401).json({ error: 'Unauthorized cron request.' });
  }

  const job = String(req.body?.job || req.query?.job || '').trim().toLowerCase();
  if (job === 'followup') {
    return handleProcessFollowupReminders(req, res, deps);
  }

  try {
    const db = deps.db || getAdminDb();
    const fetchImpl = deps.fetchImpl || fetch;
    const nowMs = typeof deps.nowMs === 'number' ? deps.nowMs : Date.now();

    const clinicSettings = await getClinicSettings(db);
    if (clinicSettings.whatsappAutoFeedbackEnabled === false) {
      return res.status(200).json({ ok: true, skipped: true, reason: 'auto_feedback_disabled' });
    }

    const isDelayed = clinicSettings.whatsappFeedbackTimingMode === 'delayed';
    const delayMinutes = isDelayed
      ? Math.max(1, Number(clinicSettings.whatsappFeedbackDelayMinutes) || 90)
      : 0;
    const cutoffIso = new Date(nowMs - delayMinutes * 60_000).toISOString();

    const snapshot = await db
      .collection('appointments')
      .where('status', '==', 'Completed')
      .where('completedAt', '<=', cutoffIso)
      .limit(50)
      .get();

    let sent = 0;
    let skipped = 0;
    let failed = 0;

    for (const docSnap of snapshot.docs) {
      const apt = { id: docSnap.id, ...docSnap.data() };

      if (apt.whatsappFeedbackSentAt || apt.whatsappOptIn === false) {
        skipped += 1;
        continue;
      }

      const to = normalizeWhatsAppPhone(apt.patientPhone);
      if (!isValidWhatsAppPhone(to)) {
        skipped += 1;
        continue;
      }

      const rxShareToken = await ensureRxShareToken(db, apt);
      const targets = resolveTemplateTargets(
        'feedback',
        clinicSettings,
        apt.preferredLang
      );
      const components = buildFeedbackComponents(apt, rxShareToken);

      let primaryMessageId = null;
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
          type: 'feedback_queue',
          bookingId: apt.id,
          to,
          templateName,
          languageCode,
          status: result.ok ? 'sent' : (result.skipped ? 'skipped' : 'failed'),
          messageId: result.messageId || null,
          error: result.error || result.reason || null
        });

        if (result.ok) {
          anySuccess = true;
          allSkipped = false;
          if (!primaryMessageId) primaryMessageId = result.messageId || null;
        } else if (!result.skipped) {
          allSkipped = false;
        }
      }

      if (anySuccess) {
        await docSnap.ref.update({
          whatsappFeedbackSentAt: new Date(nowMs).toISOString(),
          whatsappFeedbackMessageId: primaryMessageId
        });
        sent += 1;
      } else if (allSkipped) {
        skipped += 1;
      } else {
        failed += 1;
      }
    }

    return res.status(200).json({
      ok: true,
      cutoffIso,
      delayMinutes,
      processed: snapshot.docs.length,
      sent,
      skipped,
      failed
    });
  } catch (err) {
    return sendError(res, err, 'Could not process WhatsApp feedback queue.');
  }
}

export default async function handler(req, res) {
  return handleProcessFeedbackQueue(req, res);
}
