import { getAdminDb, handleCors, sendError } from '../../_lib/passkeyServer.js';
import {
  buildBookingConfirmationComponents,
  getClinicSettings,
  getWhatsAppOptOuts,
  isPhoneInOptOuts,
  isValidBookingId,
  isValidWhatsAppPhone,
  normalizeWhatsAppPhone,
  parseWhatsAppTemplates,
  resolveTemplateLogText,
  resolveTemplateTargets,
  sendTemplateMessage,
  writeWhatsAppLog
} from './metaClient.js';

/**
 * Send automated booking confirmation WhatsApp template for a confirmed appointment.
 */
export async function handleBookingConfirmation(req, res, deps = {}) {
  if (handleCors(req, res)) return;
  if (req.method === 'GET') {
    try {
      const templates = parseWhatsAppTemplates();
      return res.status(200).json({ ok: true, templates });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err?.message || 'Templates not configured.' });
    }
  }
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
    if (clinicSettings.whatsappAutoBookingEnabled === false) {
      return res.status(200).json({ ok: true, skipped: true, reason: 'auto_booking_disabled' });
    }
    const aptRef = db.collection('appointments').doc(bookingId);
    const aptSnap = await aptRef.get();

    if (!aptSnap.exists) {
      return res.status(404).json({ error: 'Appointment not found.' });
    }

    const apt = { id: aptSnap.id, ...aptSnap.data() };
    if (apt.whatsappOptIn === false) {
      return res.status(200).json({ ok: true, skipped: true, reason: 'opted_out' });
    }
    if (apt.whatsappBookingSentAt) {
      return res.status(200).json({ ok: true, skipped: true, reason: 'already_sent' });
    }

    const to = normalizeWhatsAppPhone(apt.patientPhone);
    if (!isValidWhatsAppPhone(to)) {
      return res.status(200).json({ ok: true, skipped: true, reason: 'invalid_phone' });
    }

    const optOuts = await getWhatsAppOptOuts(db);
    if (isPhoneInOptOuts(optOuts, to)) {
      await writeWhatsAppLog(db, {
        type: 'booking_confirmation',
        bookingId,
        to,
        status: 'skipped_opted_out',
        error: 'skipped_opted_out'
      });
      return res.status(200).json({ ok: true, skipped: true, reason: 'skipped_opted_out' });
    }

    const targets = resolveTemplateTargets(
      'booking',
      clinicSettings,
      apt.preferredLang
    );
    const components = buildBookingConfirmationComponents(apt, clinicSettings);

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
          type: 'booking_confirmation',
          bookingId,
          to,
          templateName,
          languageCode,
          text: await resolveTemplateLogText({
            db,
            fetchImpl,
            kind: 'booking',
            apt,
            clinicSettings,
            languageCode,
            templateName
          }),
          status: result.ok ? 'sent' : (result.skipped ? 'skipped' : 'failed'),
          messageId: result.messageId || null,
          error: result.error || result.reason || null
        });
      } catch (logErr) {
        console.warn('[whatsapp] booking confirmation log write skipped:', logErr?.message || logErr);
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
        error: results[0]?.error || 'Failed to send booking confirmation WhatsApp message.'
      });
    }

    const sentAt = new Date().toISOString();
    await aptRef.update({
      whatsappBookingSentAt: sentAt,
      whatsappBookingMessageId: primarySuccess.messageId || null
    }).catch((err) => {
      console.warn('[whatsapp] booking sent stamp skipped:', err?.message || err);
    });

    return res.status(200).json({
      ok: true,
      bookingId,
      messageId: primarySuccess.messageId || null,
      sentAt
    });
  } catch (err) {
    return sendError(res, err, 'Could not process booking confirmation WhatsApp message.');
  }
}

