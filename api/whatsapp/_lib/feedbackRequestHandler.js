import { getAdminDb, handleCors, sendError } from '../../_lib/passkeyServer.js';
import {
  ensureRxShareToken,
  getClinicSettings,
  getWhatsAppOptOuts,
  isPhoneInOptOuts,
  isValidBookingId,
  isValidWhatsAppPhone,
  normalizeWhatsAppPhone,
  resolveTemplateLogText,
  resolveTemplateTargets,
  sendTemplateMessageWithAutoParams,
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

    const db = deps.db || getAdminDb();
    const fetchImpl = deps.fetchImpl || fetch;

    const clinicSettings = await getClinicSettings(db);
    if (clinicSettings.whatsappAutoFeedbackEnabled === false) {
      return res.status(200).json({ ok: true, skipped: true, reason: 'auto_feedback_disabled' });
    }
    const aptRef = db.collection('appointments').doc(bookingId);
    const aptSnap = await aptRef.get();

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

    const optOuts = await getWhatsAppOptOuts(db);
    if (isPhoneInOptOuts(optOuts, to)) {
      await writeWhatsAppLog(db, {
        type: 'feedback_request',
        bookingId,
        to,
        status: 'skipped_opted_out',
        error: 'skipped_opted_out'
      });
      return res.status(200).json({ ok: true, skipped: true, reason: 'skipped_opted_out' });
    }

    const rxShareToken = await ensureRxShareToken(db, apt);
    const targets = resolveTemplateTargets(
      'feedback',
      clinicSettings,
      apt.preferredLang
    );

    const results = [];
    for (const { templateName, languageCode } of targets) {
      const { result, resolved } = await sendTemplateMessageWithAutoParams({
        to,
        templateName,
        languageCode,
        kind: 'feedback',
        db,
        fetchImpl,
        clinicSettings,
        apt,
        rxShareToken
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
            templateName,
            bodyText: resolved?.bodyText || null,
            bodyParamValues: resolved?.bodyParamValues || null,
            bodyParamMap: resolved?.bodyParamMap || null
          }),
          status: result.ok ? 'sent' : (result.skipped ? 'skipped' : 'failed'),
          messageId: result.messageId || null,
          error: result.error || result.reason || null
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
      whatsappFeedbackMessageId: primarySuccess.messageId || null
    }).catch((err) => {
      console.warn('[whatsapp] feedback sent stamp skipped:', err?.message || err);
    });

    return res.status(200).json({
      ok: true,
      bookingId,
      messageId: primarySuccess.messageId || null,
      sentAt
    });
  } catch (err) {
    return sendError(res, err, 'Could not process feedback WhatsApp message.');
  }
}

