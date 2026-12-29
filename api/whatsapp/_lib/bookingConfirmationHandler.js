import {
  getAdminDb,
  handleCors,
  isAuthorizedDoctorEmail,
  sendError,
  verifyFirebaseBearerToken
} from '../../_lib/passkeyServer.js';
import {
  buildAutoTemplateComponents,
  getCachedMetaTemplateSchemaWithMeta,
  getClinicSettings,
  getWhatsAppOptOuts,
  inspectTemplateSchema,
  isPhoneInOptOuts,
  isValidBookingId,
  isValidWhatsAppPhone,
  listMetaTemplates,
  normalizeWhatsAppPhone,
  parseWhatsAppTemplates,
  resolveTemplateLogText,
  resolveTemplateTargets,
  sendTemplateMessage,
  sendTemplateMessageWithAutoParams,
  suggestTemplateParamMap,
  TEMPLATE_PARAM_CATALOG,
  writeWhatsAppLog
} from './metaClient.js';

const VALID_TEMPLATE_KINDS = new Set(['booking', 'feedback', 'followup', 'otp']);

function buildSampleTestContext(to) {
  return {
    apt: {
      id: 'BHH-65830',
      patientName: 'Latika Das',
      patientPhone: to,
      date: '2026-12-29',
      timeSlot: '10:00 AM',
      type: 'In-Clinic Consultation',
      rxShareToken: 'AbCdEf123456'
    },
    statusLabel: 'Due Today',
    targetDateStr: '2026-12-29',
    rxShareToken: 'AbCdEf123456',
    otp: '482910',
    purpose: 'Login'
  };
}

function getQueryParam(req, key) {
  const raw = req?.query?.[key];
  if (Array.isArray(raw)) return String(raw[0] || '').trim();
  if (raw !== undefined && raw !== null) return String(raw).trim();
  if (typeof req?.url === 'string' && req.url.includes('?')) {
    try {
      const parsed = new URL(req.url, 'http://localhost');
      return String(parsed.searchParams.get(key) || '').trim();
    } catch {
      return '';
    }
  }
  return '';
}

/**
 * Send automated booking confirmation WhatsApp template for a confirmed appointment.
 * GET supports:
 *   - ?view=template-schema&name=<name>&lang=<lang>&kind=<kind> (doctor-authenticated live Meta schema check)
 *   - plain GET returns legacy WHATSAPP_TEMPLATES if present, or [] without erroring.
 */
export async function handleBookingConfirmation(req, res, deps = {}) {
  if (handleCors(req, res)) return;
  if (req.method === 'GET') {
    const view = getQueryParam(req, 'view');
    if (view === 'templates') {
      try {
        const verifyFn = deps.verifyBearerToken || verifyFirebaseBearerToken;
        const decoded = await verifyFn(req);
        if (!decoded?.email || !isAuthorizedDoctorEmail(decoded.email)) {
          return res.status(403).json({ ok: false, error: 'Authorized doctor account required.' });
        }

        const forceRefresh = getQueryParam(req, 'refresh') === '1';
        const result = await listMetaTemplates({
          fetchImpl: deps.fetchImpl || fetch,
          forceRefresh
        });

        if (!result.ok) {
          return res.status(result.status || 502).json({
            ok: false,
            error: result.error || 'Could not list Meta WhatsApp templates.'
          });
        }

        const templates = result.templates.map((t) => {
          const inspected = inspectTemplateSchema(t);
          const placeholderCount =
            (inspected.header?.format === 'IMAGE' ? 1 : (inspected.header?.placeholders?.length || 0))
            + (inspected.body?.placeholders?.length || 0)
            + (inspected.buttons?.filter((b) => b.isDynamic).length || 0);
          return {
            name: t.templateName,
            language: t.languageCode,
            status: t.status,
            category: t.category || '',
            parameterFormat: inspected.parameterFormat || 'POSITIONAL',
            placeholderCount
          };
        });

        return res.status(200).json({
          ok: true,
          templates,
          count: templates.length,
          fetchedAt: new Date(result.fetchedAt).toISOString(),
          fromCache: Boolean(result.fromCache)
        });
      } catch (err) {
        const status = err?.statusCode === 401 ? 401 : (err?.statusCode === 403 ? 403 : 500);
        if (status === 401 || status === 403) {
          return res.status(status).json({ ok: false, error: err.message || 'Authentication required.' });
        }
        return sendError(res, err, 'Could not fetch available WhatsApp templates.');
      }
    }

    if (view === 'template-schema') {
      try {
        const verifyFn = deps.verifyBearerToken || verifyFirebaseBearerToken;
        const decoded = await verifyFn(req);
        if (!decoded?.email || !isAuthorizedDoctorEmail(decoded.email)) {
          return res.status(403).json({ ok: false, error: 'Authorized doctor account required.' });
        }

        const templateName = getQueryParam(req, 'name');
        const languageCode = getQueryParam(req, 'lang');
        const rawKind = getQueryParam(req, 'kind').toLowerCase();
        const kind = VALID_TEMPLATE_KINDS.has(rawKind) ? rawKind : 'followup';

        if (!templateName) {
          return res.status(400).json({ ok: false, error: 'Template name is required.' });
        }
        if (!languageCode) {
          return res.status(400).json({ ok: false, error: 'Template language code is required.' });
        }

        const db = deps.db || getAdminDb();
        const fetchImpl = deps.fetchImpl || fetch;
        const result = await getCachedMetaTemplateSchemaWithMeta({
          db,
          templateName,
          languageCode,
          fetchImpl,
          forceRefresh: true
        });

        if (!result.schema || !Array.isArray(result.schema.components)) {
          return res.status(404).json({
            ok: false,
            error: result.error || `Template "${templateName}" (${languageCode}) could not be loaded from Meta.`
          });
        }

        const inspected = inspectTemplateSchema(result.schema);
        const suggestedMap = suggestTemplateParamMap(inspected, kind);
        return res.status(200).json({
          ok: true,
          schema: inspected,
          suggestedMap,
          paramOptions: TEMPLATE_PARAM_CATALOG[kind] || []
        });
      } catch (err) {
        const status = err?.statusCode === 401 ? 401 : (err?.statusCode === 403 ? 403 : 500);
        if (status === 401 || status === 403) {
          return res.status(status).json({ ok: false, error: err.message || 'Authentication required.' });
        }
        return sendError(res, err, 'Could not fetch WhatsApp template schema.');
      }
    }

    try {
      const rawEnv = String(process.env.WHATSAPP_TEMPLATES || '').trim();
      const templates = rawEnv ? parseWhatsAppTemplates(rawEnv) : [];
      return res.status(200).json({ ok: true, templates });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err?.message || 'Templates not configured.' });
    }
  }
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // Doctor-authenticated live template test send using sample values (and optional unsaved paramMap)
  if (req.body?.action === 'test-template') {
    try {
      const verifyFn = deps.verifyBearerToken || verifyFirebaseBearerToken;
      const decoded = await verifyFn(req);
      if (!decoded?.email || !isAuthorizedDoctorEmail(decoded.email)) {
        return res.status(403).json({ ok: false, error: 'Authorized doctor account required.' });
      }

      const to = normalizeWhatsAppPhone(req.body?.to || '');
      if (!isValidWhatsAppPhone(to)) {
        return res.status(400).json({ ok: false, error: 'Enter a valid recipient phone number (10–15 digits).' });
      }

      const templateName = String(req.body?.templateName || '').trim();
      const languageCode = String(req.body?.languageCode || '').trim();
      const rawKind = String(req.body?.kind || 'booking').trim().toLowerCase();
      const kind = VALID_TEMPLATE_KINDS.has(rawKind) ? rawKind : 'booking';

      if (!templateName || !languageCode) {
        return res.status(400).json({ ok: false, error: 'Template name and language code are required.' });
      }

      const db = deps.db || getAdminDb();
      const fetchImpl = deps.fetchImpl || fetch;
      const clinicSettings = await getClinicSettings(db);

      const schemaResult = await getCachedMetaTemplateSchemaWithMeta({
        db,
        templateName,
        languageCode,
        fetchImpl,
        forceRefresh: false
      });

      if (!schemaResult.schema || !Array.isArray(schemaResult.schema.components)) {
        return res.status(404).json({
          ok: false,
          error: schemaResult.error || `Template "${templateName}" (${languageCode}) could not be loaded from Meta.`
        });
      }

      const sampleCtx = buildSampleTestContext(to);
      const overrideMap = req.body?.paramMap && typeof req.body.paramMap === 'object'
        ? req.body.paramMap
        : (clinicSettings?.whatsappTemplateParamMaps?.[kind] || null);

      let built;
      try {
        built = buildAutoTemplateComponents({
          schema: schemaResult.schema,
          kind,
          paramMap: overrideMap,
          context: { ...sampleCtx, clinicSettings }
        });
      } catch (mapErr) {
        return res.status(400).json({
          ok: false,
          error: mapErr?.message || 'Template parameters are incomplete or invalid.'
        });
      }

      const result = await sendTemplateMessage({
        to,
        templateName,
        languageCode,
        components: built.components,
        fetchImpl
      });

      try {
        await writeWhatsAppLog(db, {
          type: 'template_test',
          to,
          sentBy: decoded.email,
          templateName,
          languageCode,
          text: await resolveTemplateLogText({
            db,
            fetchImpl,
            kind,
            apt: sampleCtx.apt,
            clinicSettings,
            languageCode,
            templateName,
            bodyText: built.bodyText || null,
            bodyParamValues: built.bodyParamValues || null,
            bodyParamMap: built.bodyParamMap || null
          }),
          status: result.ok ? 'sent' : (result.skipped ? 'skipped' : 'failed'),
          messageId: result.messageId || null,
          error: result.error || result.reason || null
        });
      } catch (logErr) {
        console.warn('[whatsapp] template test log write skipped:', logErr?.message || logErr);
      }

      if (!result.ok) {
        if (result.skipped) {
          return res.status(200).json({
            ok: true,
            skipped: true,
            reason: result.reason || 'whatsapp_not_configured'
          });
        }
        return res.status(502).json({
          ok: false,
          error: result.error || 'Meta rejected the test template message.'
        });
      }

      return res.status(200).json({
        ok: true,
        to,
        templateName,
        languageCode,
        messageId: result.messageId || null,
        sentAt: new Date().toISOString()
      });
    } catch (err) {
      const status = err?.statusCode === 401 ? 401 : (err?.statusCode === 403 ? 403 : 500);
      if (status === 401 || status === 403) {
        return res.status(status).json({ ok: false, error: err.message || 'Authentication required.' });
      }
      return sendError(res, err, 'Could not send test WhatsApp template.');
    }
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

    const results = [];
    for (const { templateName, languageCode } of targets) {
      const { result, resolved } = await sendTemplateMessageWithAutoParams({
        to,
        templateName,
        languageCode,
        kind: 'booking',
        db,
        fetchImpl,
        clinicSettings,
        apt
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

