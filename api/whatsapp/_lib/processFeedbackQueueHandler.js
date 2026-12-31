import { timingSafeEqual } from 'node:crypto';
import {
  getAdminDb,
  handleCors,
  isAuthorizedDoctorEmail,
  sendError,
  verifyFirebaseBearerToken
} from '../../_lib/passkeyServer.js';
import {
  ensureRxShareToken,
  fetchMetaPricingAnalytics,
  getClinicSettings,
  getWhatsAppOptOuts,
  isPhoneInOptOuts,
  isValidWhatsAppPhone,
  normalizeWhatsAppPhone,
  resolveTemplateLogText,
  resolveTemplateTargets,
  sendTemplateMessageWithAutoParams,
  sendTextMessage,
  writeWhatsAppLog
} from './metaClient.js';
import { handleProcessFollowupReminders } from './followupRemindersHandler.js';

const DEFAULT_FEEDBACK_LOOKBACK_HOURS = 72;

function resolveFeedbackLookbackHours(req) {
  const raw = req?.body?.lookbackHours ?? req?.query?.lookbackHours ?? process.env.FEEDBACK_QUEUE_LOOKBACK_HOURS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_FEEDBACK_LOOKBACK_HOURS;
  return Math.min(720, Math.max(1, Math.round(parsed)));
}

function isAuthorizedCron(req) {
  const secret = (process.env.WHATSAPP_CRON_SECRET || process.env.CRON_SECRET || '').trim();
  if (!secret) return false;

  const authHeader = String(req.headers?.authorization || '');
  if (!authHeader.startsWith('Bearer ')) return false;
  const provided = authHeader.slice(7).trim();
  if (!provided || provided.length !== secret.length) return false;

  return timingSafeEqual(Buffer.from(provided), Buffer.from(secret));
}

function getRawQueryParam(req, name) {
  const raw = req?.query?.[name];
  if (Array.isArray(raw)) {
    const match = raw.find((v) => v !== 'process-feedback-queue');
    if (match !== undefined) return String(match).trim();
  } else if (raw !== undefined && raw !== null) {
    const val = String(raw).trim();
    if (!(name === 'action' && val === 'process-feedback-queue')) {
      return val;
    }
  }
  if (typeof req?.url === 'string' && req.url.includes('?')) {
    try {
      const parsed = new URL(req.url, 'http://localhost');
      const fromUrl = parsed.searchParams.get(name);
      if (fromUrl !== null) return fromUrl.trim();
    } catch {
      // Ignore malformed req.url
    }
  }
  return '';
}

function isPricingAnalyticsRequest(req) {
  if (req.method !== 'GET') return false;
  // Vercel's /api/whatsapp/[action].js overwrites req.query.action with the route segment
  // ('process-feedback-queue'), so also inspect ?view= and the raw req.url query string.
  return (
    getRawQueryParam(req, 'view') === 'pricing-analytics' ||
    getRawQueryParam(req, 'action') === 'pricing-analytics'
  );
}

function getTodayIstIso(nowMs) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date(nowMs));
}

function shiftIsoDate(isoDate, deltaDays) {
  const match = String(isoDate || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const ms = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + deltaDays);
  return new Date(ms).toISOString().slice(0, 10);
}

function parseBoolFlag(val) {
  return val === true || val === 'true' || val === '1' || val === 1;
}

function parsePhoneFilter(raw) {
  const list = Array.isArray(raw)
    ? raw
    : (typeof raw === 'string' && raw.trim() ? raw.split(',') : []);
  const set = new Set();
  for (const item of list) {
    const norm = normalizeWhatsAppPhone(item);
    const last10 = norm.length > 10 ? norm.slice(-10) : norm;
    if (last10.length === 10) set.add(last10);
  }
  return set;
}

/**
 * Delayed post-visit feedback worker (e.g. ?job=feedback&afterDays=20&template=bhh_feedback_20d_as&lang=en).
 * Supports optional `ph` array (10-digit/E.164 filter for targeted sends/tests; empty [] = all matched).
 * Uses existing (status ASC, date ASC) composite index to read only the exact target day's completed visits.
 */
async function handleDelayedFeedback(req, res, deps = {}, { afterDays, nowMs }) {
  const db = deps.db || getAdminDb();
  const fetchImpl = deps.fetchImpl || fetch;
  const dryRun = parseBoolFlag(req?.body?.dryRun) || parseBoolFlag(getRawQueryParam(req, 'dryRun'));
  const force = parseBoolFlag(req?.body?.force) || parseBoolFlag(getRawQueryParam(req, 'force'));
  const overrideTemplate = String(req?.body?.template || getRawQueryParam(req, 'template') || '').trim();
  const overrideLang = String(req?.body?.lang || req?.body?.language || getRawQueryParam(req, 'lang') || '').trim();
  const allowedPhones = parsePhoneFilter(req?.body?.ph ?? getRawQueryParam(req, 'ph'));
  const isPhoneTargeted = allowedPhones.size > 0;

  const todayIst = getTodayIstIso(nowMs);
  const targetDateIso = shiftIsoDate(todayIst, -afterDays);
  const delayedKey = `${afterDays}d`;

  const clinicSettings = await getClinicSettings(db);
  if (clinicSettings.whatsappAutoFeedbackEnabled === false && !force) {
    return res.status(200).json({ ok: true, mode: 'delayed', afterDays, skipped: true, reason: 'auto_feedback_disabled' });
  }

  // Daily idempotency guard per afterDays bucket (skipped for dryRun, force, or targeted `ph` sends)
  let stateRef = null;
  if (!dryRun && !force && !isPhoneTargeted) {
    try {
      const privateCol = db.collection('clinic_private');
      if (typeof privateCol?.doc === 'function') {
        stateRef = privateCol.doc(`whatsapp_feedback_delayed_state_${delayedKey}`);
        const stateSnap = await stateRef.get();
        if (stateSnap?.exists && stateSnap.data()?.lastRunDateIst === todayIst) {
          return res.status(200).json({
            ok: true,
            mode: 'delayed',
            afterDays,
            targetDateIso,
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
      stateRef = null;
    }
  }

  // Exact single-day query backed by composite index (status ASC, date ASC)
  const snapshot = await db
    .collection('appointments')
    .where('status', '==', 'Completed')
    .where('date', '==', targetDateIso)
    .limit(100)
    .get();

  const optOuts = await getWhatsAppOptOuts(db);

  let matched = 0;
  let sent = 0;
  let skipped = 0;
  let failed = 0;
  const preview = [];

  for (const docSnap of snapshot.docs) {
    const apt = { id: docSnap.id, ...docSnap.data() };

    if (apt.whatsappOptIn === false || apt.patientFeedback || apt.hasFeedback) {
      skipped += 1;
      continue;
    }

    const delayedMap = apt.whatsappFeedbackDelayedSent && typeof apt.whatsappFeedbackDelayedSent === 'object'
      ? apt.whatsappFeedbackDelayedSent
      : {};
    if (delayedMap[delayedKey] && !force) {
      skipped += 1;
      continue;
    }

    const to = normalizeWhatsAppPhone(apt.patientPhone);
    if (!isValidWhatsAppPhone(to)) {
      skipped += 1;
      continue;
    }

    if (isPhoneTargeted && !allowedPhones.has(to.slice(-10))) {
      skipped += 1;
      continue;
    }

    if (isPhoneInOptOuts(optOuts, to)) {
      if (!dryRun) {
        await writeWhatsAppLog(db, {
          type: 'feedback_delayed',
          bookingId: apt.id,
          to,
          afterDays,
          targetDate: targetDateIso,
          status: 'skipped_opted_out',
          error: 'skipped_opted_out'
        });
      }
      skipped += 1;
      continue;
    }

    let targets;
    if (overrideTemplate) {
      targets = [{ templateName: overrideTemplate, languageCode: overrideLang || 'en' }];
    } else {
      targets = resolveTemplateTargets('feedback', clinicSettings, apt.preferredLang);
    }

    matched += 1;
    if (dryRun) {
      preview.push({
        bookingId: apt.id,
        to,
        patientName: apt.patientName || '',
        date: apt.date,
        templateName: targets[0].templateName,
        languageCode: targets[0].languageCode
      });
      continue;
    }

    const rxShareToken = await ensureRxShareToken(db, apt);
    let primaryMessageId = null;
    let anySuccess = false;
    let allSkipped = true;

    const overrideParamMap =
      req?.body?.paramMap && typeof req.body.paramMap === 'object'
        ? req.body.paramMap
        : null;

    const effectiveSettings = overrideParamMap
      ? {
          ...clinicSettings,
          whatsappTemplateParamMaps: {
            ...(clinicSettings?.whatsappTemplateParamMaps || {}),
            feedback: overrideParamMap
          }
        }
      : (overrideTemplate && overrideTemplate !== clinicSettings?.whatsappSelectedTemplates?.feedback
          ? {
              ...clinicSettings,
              whatsappTemplateParamMaps: {
                ...(clinicSettings?.whatsappTemplateParamMaps || {}),
                feedback: null
              }
            }
          : clinicSettings);

    for (const { templateName, languageCode } of targets) {
      const { result, resolved } = await sendTemplateMessageWithAutoParams({
        to,
        templateName,
        languageCode,
        kind: 'feedback',
        db,
        fetchImpl,
        clinicSettings: effectiveSettings,
        apt,
        rxShareToken,
        afterDays
      });

      await writeWhatsAppLog(db, {
        type: 'feedback_delayed',
        bookingId: apt.id,
        to,
        templateName,
        languageCode,
        afterDays,
        targetDate: targetDateIso,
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
        [`whatsappFeedbackDelayedSent.${delayedKey}`]: new Date(nowMs).toISOString(),
        [`whatsappFeedbackDelayedMessageId.${delayedKey}`]: primaryMessageId
      });
      sent += 1;
    } else if (allSkipped) {
      skipped += 1;
    } else {
      failed += 1;
    }
  }

  if (!dryRun && failed === 0 && stateRef && typeof stateRef.set === 'function') {
    try {
      await stateRef.set(
        {
          lastRunDateIst: todayIst,
          lastRunAt: new Date(nowMs).toISOString(),
          afterDays,
          targetDateIso,
          matched,
          sent,
          skipped,
          failed
        },
        { merge: true }
      );
    } catch {
      // Non-fatal
    }
  }

  return res.status(200).json({
    ok: true,
    mode: 'delayed',
    afterDays,
    todayIst,
    targetDateIso,
    template: overrideTemplate || null,
    lang: overrideTemplate ? (overrideLang || 'en') : null,
    dryRun,
    processed: snapshot.docs.length,
    matched,
    sent,
    skipped,
    failed,
    ...(dryRun ? { preview } : {})
  });
}

/**
 * Scheduled worker to dispatch delayed (or missed immediate) post-visit feedback WhatsApp messages.
 */
export async function handleProcessFeedbackQueue(req, res, deps = {}) {
  if (handleCors(req, res)) return;
  if (req.method !== 'POST' && req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // Authenticated doctor pricing analytics (Meta pricing_analytics volume + INR cost)
  if (isPricingAnalyticsRequest(req)) {
    try {
      const verifyFn = deps.verifyBearerToken || verifyFirebaseBearerToken;
      const decoded = await verifyFn(req);
      if (!decoded?.email || !isAuthorizedDoctorEmail(decoded.email)) {
        return res.status(403).json({ ok: false, error: 'Authorized doctor account required.' });
      }

      const fetchImpl = deps.fetchImpl || fetch;
      const nowMs = typeof deps.nowMs === 'number' ? deps.nowMs : Date.now();
      const result = await fetchMetaPricingAnalytics({
        days: req.query?.days,
        startAt: req.query?.startAt || null,
        fetchImpl,
        nowMs
      });

      if (!result.ok) {
        return res.status(result.status || 502).json({
          ok: false,
          error: result.error || 'Could not fetch Meta pricing analytics.'
        });
      }

      res.setHeader('Cache-Control', 'private, max-age=300');
      return res.status(200).json(result);
    } catch (err) {
      return sendError(res, err, 'Could not fetch Meta pricing analytics.');
    }
  }

  // Authenticated doctor media proxy for inbound WhatsApp stickers/images/audio/video/documents
  if (req.method === 'GET' && req.query?.mediaId) {
    try {
      const verifyFn = deps.verifyBearerToken || verifyFirebaseBearerToken;
      const decoded = await verifyFn(req);
      if (!decoded?.email || !isAuthorizedDoctorEmail(decoded.email)) {
        return res.status(403).json({ error: 'Authorized doctor account required.' });
      }

      const mediaId = String(req.query.mediaId || '').trim();
      if (!/^[A-Za-z0-9_-]{4,128}$/.test(mediaId)) {
        return res.status(400).json({ error: 'Invalid mediaId.' });
      }

      const accessToken = (process.env.WHATSAPP_ACCESS_TOKEN || '').trim();
      if (!accessToken) {
        return res.status(503).json({ error: 'WhatsApp access token is not configured.' });
      }

      const graphVersion = (process.env.WHATSAPP_GRAPH_VERSION || 'v21.0').trim();
      const fetchImpl = deps.fetchImpl || fetch;

      const metaRes = await fetchImpl(
        `https://graph.facebook.com/${graphVersion}/${encodeURIComponent(mediaId)}`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );
      const metaJson = await metaRes.json().catch(() => ({}));
      if (!metaRes.ok || !metaJson?.url) {
        return res.status(metaRes.status === 404 ? 404 : 502).json({
          error: metaJson?.error?.message || 'Could not retrieve WhatsApp media metadata.'
        });
      }

      const binRes = await fetchImpl(metaJson.url, {
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      if (!binRes.ok) {
        return res.status(502).json({ error: 'Could not download WhatsApp media.' });
      }

      const arrayBuf = await binRes.arrayBuffer();
      if (arrayBuf.byteLength > 5 * 1024 * 1024) {
        return res.status(413).json({ error: 'Media file exceeds 5 MB preview limit.' });
      }

      const mimeType = String(metaJson.mime_type || binRes.headers?.get?.('content-type') || 'application/octet-stream');
      res.setHeader('Content-Type', mimeType);
      res.setHeader('Cache-Control', 'private, max-age=3600');
      return res.status(200).send(Buffer.from(arrayBuf));
    } catch (err) {
      return sendError(res, err, 'Could not fetch WhatsApp media.');
    }
  }

  // Authenticated doctor free-form reply (inside Meta 24-hour customer service window)
  if (req.method === 'POST' && req.body?.action === 'reply') {
    try {
      const verifyFn = deps.verifyBearerToken || verifyFirebaseBearerToken;
      const decoded = await verifyFn(req);
      if (!decoded?.email || !isAuthorizedDoctorEmail(decoded.email)) {
        return res.status(403).json({ ok: false, error: 'Authorized doctor account required.' });
      }

      const to = normalizeWhatsAppPhone(req.body?.to || '');
      const text = String(req.body?.text || '').trim().slice(0, 4000);
      if (!isValidWhatsAppPhone(to)) {
        return res.status(400).json({ ok: false, error: 'Valid recipient phone number is required.' });
      }
      if (!text) {
        return res.status(400).json({ ok: false, error: 'Reply message text cannot be empty.' });
      }

      const db = deps.db || getAdminDb();
      const fetchImpl = deps.fetchImpl || fetch;
      const result = await sendTextMessage({ to, text, fetchImpl });

      await writeWhatsAppLog(db, {
        type: 'doctor_reply',
        to,
        text,
        sentBy: decoded.email,
        status: result.ok ? 'sent' : (result.skipped ? 'skipped' : 'failed'),
        messageId: result.messageId || null,
        error: result.error || result.reason || null
      });

      if (!result.ok) {
        if (result.skipped) {
          return res.status(200).json({ ok: true, skipped: true, reason: result.reason || 'whatsapp_not_configured' });
        }
        return res.status(502).json({
          ok: false,
          error: result.error || 'Could not send WhatsApp reply.'
        });
      }

      return res.status(200).json({
        ok: true,
        to,
        messageId: result.messageId || null,
        sentAt: new Date().toISOString()
      });
    } catch (err) {
      return sendError(res, err, 'Could not send WhatsApp reply.');
    }
  }

  if (!isAuthorizedCron(req)) {
    return res.status(401).json({ error: 'Unauthorized cron request.' });
  }

  const job = String(req.body?.job || req.query?.job || '').trim().toLowerCase();
  if (job === 'followup') {
    return handleProcessFollowupReminders(req, res, deps);
  }

  try {
    const rawAfterDays = req?.body?.afterDays ?? getRawQueryParam(req, 'afterDays');
    if (rawAfterDays !== undefined && rawAfterDays !== null && String(rawAfterDays).trim() !== '') {
      const parsedAfterDays = Number(rawAfterDays);
      if (!Number.isInteger(parsedAfterDays) || parsedAfterDays < 1 || parsedAfterDays > 180) {
        return res.status(400).json({ ok: false, error: 'afterDays must be an integer between 1 and 180.' });
      }
      const nowMs = typeof deps.nowMs === 'number' ? deps.nowMs : Date.now();
      return handleDelayedFeedback(req, res, deps, { afterDays: parsedAfterDays, nowMs });
    }

    const db = deps.db || getAdminDb();
    const fetchImpl = deps.fetchImpl || fetch;
    const nowMs = typeof deps.nowMs === 'number' ? deps.nowMs : Date.now();

    const clinicSettings = await getClinicSettings(db);
    if (clinicSettings.whatsappAutoFeedbackEnabled === false) {
      return res.status(200).json({ ok: true, skipped: true, reason: 'auto_feedback_disabled' });
    }

    const cutoffIso = new Date(nowMs).toISOString();
    const lookbackHours = resolveFeedbackLookbackHours(req);
    const lookbackCutoffIso = new Date(nowMs - lookbackHours * 60 * 60 * 1000).toISOString();

    // Uses the existing (status ASC, completedAt ASC) composite index with a lower bound
    // so the cron never re-reads the 50 oldest completed appointments on every tick.
    const snapshot = await db
      .collection('appointments')
      .where('status', '==', 'Completed')
      .where('completedAt', '>=', lookbackCutoffIso)
      .where('completedAt', '<=', cutoffIso)
      .limit(50)
      .get();

    const optOuts = await getWhatsAppOptOuts(db);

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

      if (isPhoneInOptOuts(optOuts, to)) {
        await writeWhatsAppLog(db, {
          type: 'feedback_queue',
          bookingId: apt.id,
          to,
          status: 'skipped_opted_out',
          error: 'skipped_opted_out'
        });
        skipped += 1;
        continue;
      }

      const rxShareToken = await ensureRxShareToken(db, apt);
      const targets = resolveTemplateTargets(
        'feedback',
        clinicSettings,
        apt.preferredLang
      );

      let primaryMessageId = null;
      let anySuccess = false;
      let allSkipped = true;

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

        await writeWhatsAppLog(db, {
          type: 'feedback_queue',
          bookingId: apt.id,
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
      lookbackCutoffIso,
      lookbackHours,
      processed: snapshot.docs.length,
      sent,
      skipped,
      failed
    });
  } catch (err) {
    return sendError(res, err, 'Could not process WhatsApp feedback queue.');
  }
}

