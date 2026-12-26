import {
  getAdminDb,
  getBackupAdminDb,
  handleCors,
  isBackupDbConfigured,
  isQuotaExhaustedError,
  sendError
} from '../../_lib/passkeyServer.js';
import {
  buildFeedbackComponents,
  ensureRxShareToken,
  getClinicSettings,
  isValidBookingId,
  isValidWhatsAppPhone,
  normalizeWhatsAppPhone,
  resolveTemplateLogText,
  resolveTemplateTargets,
  sendTemplateMessage,
  writeWhatsAppLog
} from './metaClient.js';

/**
 * Send immediate post-visit feedback & follow-up WhatsApp template for a completed consultation.
 */
export async function handleFeedbackRequest(req, res, deps = {}) {
  if (handleCors(req, res)) return;
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const bookingId = String(req.body?.bookingId || '').trim();
    if (!isValidBookingId(bookingId)) {
      return res.status(400).json({ error: 'Valid bookingId is required.' });
    }

    const requestedSource = req.body?.source === 'backup' ? 'backup' : 'primary';
    const hasBackup = Boolean(deps.backupDb) || isBackupDbConfigured();
    let activeSource = requestedSource;
    let db = deps.db || (requestedSource === 'backup' && hasBackup ? getBackupAdminDb() : getAdminDb());
    const fetchImpl = deps.fetchImpl || fetch;

    let clinicSettings;
    let aptRef;
    let aptSnap;
    try {
      clinicSettings = await getClinicSettings(db);
      if (clinicSettings.whatsappAutoFeedbackEnabled === false) {
        return res.status(200).json({ ok: true, skipped: true, reason: 'auto_feedback_disabled' });
      }
      aptRef = db.collection('appointments').doc(bookingId);
      aptSnap = await aptRef.get();
    } catch (readErr) {
      if (activeSource === 'primary' && isQuotaExhaustedError(readErr) && hasBackup && !deps.db) {
        activeSource = 'backup';
        db = deps.backupDb || getBackupAdminDb();
        clinicSettings = await getClinicSettings(db);
        if (clinicSettings.whatsappAutoFeedbackEnabled === false) {
          return res.status(200).json({ ok: true, skipped: true, reason: 'auto_feedback_disabled' });
        }
        aptRef = db.collection('appointments').doc(bookingId);
        aptSnap = await aptRef.get();
      } else {
        throw readErr;
      }
    }

    if (!aptSnap.exists && activeSource === 'primary' && hasBackup && !deps.db) {
      const backupDb = deps.backupDb || getBackupAdminDb();
      const backupAptRef = backupDb.collection('appointments').doc(bookingId);
      const backupAptSnap = await backupAptRef.get().catch(() => null);
      if (backupAptSnap?.exists) {
        activeSource = 'backup';
        db = backupDb;
        aptRef = backupAptRef;
        aptSnap = backupAptSnap;
      }
    }

    if (!aptSnap.exists) {
      return res.status(404).json({ error: 'Appointment not found.' });
    }

    const apt = { id: aptSnap.id, ...aptSnap.data() };
    if (apt.status !== 'Completed') {
      return res.status(200).json({ ok: true, skipped: true, reason: 'not_completed' });
    }
    if (apt.whatsappOptIn === false) {
      return res.status(200).json({ ok: true, skipped: true, reason: 'opted_out' });
    }
    if (apt.whatsappFeedbackSentAt) {
      return res.status(200).json({ ok: true, skipped: true, reason: 'already_sent' });
    }

    const to = normalizeWhatsAppPhone(apt.patientPhone);
    if (!isValidWhatsAppPhone(to)) {
      return res.status(200).json({ ok: true, skipped: true, reason: 'invalid_phone' });
    }

    const rxShareToken = await ensureRxShareToken(db, apt);
    const targets = resolveTemplateTargets(
      'feedback',
      clinicSettings,
      apt.preferredLang
    );
    const components = buildFeedbackComponents(apt, rxShareToken, '', clinicSettings);

    const results = [];
    for (const { templateName, languageCode } of targets) {
      const result = await sendTemplateMessage({
        to,
        templateName,
        languageCode,
        components,
        fetchImpl
      });
      results.push({ templateName, languageCode, ...result });

      try {
        await writeWhatsAppLog(db, {
          type: 'feedback_request',
          bookingId,
          to,
          templateName,
          languageCode,
          text: await resolveTemplateLogText({
            db,
            fetchImpl,
            kind: 'feedback',
            apt,
            clinicSettings,
            languageCode,
            templateName
          }),
          status: result.ok ? 'sent' : (result.skipped ? 'skipped' : 'failed'),
          messageId: result.messageId || null,
          error: result.error || result.reason || null,
          ...(activeSource === 'backup' ? { source: 'backup' } : {})
        });
      } catch (logErr) {
        console.warn('[whatsapp] feedback log write skipped:', logErr?.message || logErr);
      }
    }

    const primarySuccess = results.find((r) => r.ok);
    if (!primarySuccess) {
      const skipped = results.every((r) => r.skipped);
      if (skipped) {
        return res.status(200).json({
          ok: true,
          skipped: true,
          reason: results[0]?.reason || 'whatsapp_not_configured'
        });
      }
      return res.status(502).json({
        ok: false,
        error: results[0]?.error || 'Failed to send feedback WhatsApp message.'
      });
    }

    const sentAt = new Date().toISOString();
    await aptRef.update({
      whatsappFeedbackSentAt: sentAt,
      whatsappFeedbackMessageId: primarySuccess.messageId || null,
      ...(activeSource === 'backup'
        ? { _failoverPendingSync: true, _failoverUpdatedAt: sentAt }
        : {})
    }).catch((err) => {
      console.warn('[whatsapp] feedback sent stamp skipped:', err?.message || err);
    });

    return res.status(200).json({
      ok: true,
      bookingId,
      source: activeSource,
      messageId: primarySuccess.messageId || null,
      sentAt
    });
  } catch (err) {
    return sendError(res, err, 'Could not process feedback WhatsApp message.');
  }
}

