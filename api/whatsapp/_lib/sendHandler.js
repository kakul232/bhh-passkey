import { timingSafeEqual } from 'node:crypto';
import {
  getAdminDb,
  handleCors,
  isAuthorizedDoctorEmail,
  sendError,
  verifyFirebaseBearerToken
} from '../../_lib/passkeyServer.js';
import {
  getClinicSettings,
  isValidWhatsAppPhone,
  normalizeWhatsAppPhone,
  sendTemplateMessageWithAutoParams,
  writeWhatsAppLog
} from './metaClient.js';
import { handleProcessFollowupReminders } from './followupRemindersHandler.js';
import { handleProcessFeedbackQueue } from './processFeedbackQueueHandler.js';

function isAuthorizedCron(req) {
  const secret = (process.env.WHATSAPP_CRON_SECRET || process.env.CRON_SECRET || '').trim();
  if (!secret) return false;

  const authHeader = String(req.headers?.authorization || '');
  if (!authHeader.startsWith('Bearer ')) return false;
  const provided = authHeader.slice(7).trim();
  if (!provided || provided.length !== secret.length) return false;

  return timingSafeEqual(Buffer.from(provided), Buffer.from(secret));
}

async function authorizeSendRequest(req, deps = {}) {
  if (isAuthorizedCron(req)) {
    return { ok: true, actor: 'cron' };
  }
  const verifyFn = deps.verifyBearerToken || verifyFirebaseBearerToken;
  try {
    const decoded = await verifyFn(req);
    if (decoded?.email && isAuthorizedDoctorEmail(decoded.email)) {
      return { ok: true, actor: decoded.email };
    }
    return { ok: false, status: 403, error: 'Authorized doctor account or cron secret required.' };
  } catch (err) {
    const status = err?.statusCode === 403 ? 403 : 401;
    return { ok: false, status, error: err?.message || 'Unauthorized.' };
  }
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
      // Ignore malformed url
    }
  }
  return '';
}

function parseDaysList(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'number' && Number.isFinite(raw)) return [raw];
  const str = String(raw || '').trim();
  if (!str) return null;
  const parts = str.split(',').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n));
  return parts.length > 0 ? parts : null;
}

/**
 * Unified WhatsApp send endpoint: POST /api/whatsapp/send
 * Supports JSON body (with query param fallback):
 *   {
 *     "template": "bhh_followup_0days", // optional override
 *     "lang": "en",                     // optional override
 *     "process": "followup",            // "followup" | "feedback" (omit for direct single send)
 *     "to": "all",                      // "all" for batch, or phone number for single send
 *     "days": [0],                      // optional followup day offsets (0=today, -3=3d overdue, +1=tomorrow)
 *     "dedupeBy": "bucket",             // "bucket" (default) | "template"
 *     "dryRun": false,
 *     "force": false
 *   }
 */
export async function handleSendWhatsApp(req, res, deps = {}) {
  if (handleCors(req, res)) return;
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method not allowed. Use POST.' });
  }

  const auth = await authorizeSendRequest(req, deps);
  if (!auth.ok) {
    return res.status(auth.status).json({ ok: false, error: auth.error });
  }

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const rawProcess = String(body.process || getQueryParam(req, 'process') || '').trim().toLowerCase();
  const processKey = rawProcess === 'follow_up' ? 'followup' : rawProcess;
  const templateName = String(body.template || getQueryParam(req, 'template') || '').trim();
  const languageCode = String(body.lang || body.language || getQueryParam(req, 'lang') || '').trim();
  const toRaw = String(body.to || getQueryParam(req, 'to') || '').trim();
  const days = parseDaysList(body.days ?? getQueryParam(req, 'days'));
  const dryRun = Boolean(body.dryRun === true || body.dryRun === 'true' || getQueryParam(req, 'dryRun') === '1' || getQueryParam(req, 'dryRun') === 'true');
  const force = Boolean(body.force === true || body.force === 'true' || getQueryParam(req, 'force') === '1' || getQueryParam(req, 'force') === 'true');
  const dedupeBy = String(body.dedupeBy || getQueryParam(req, 'dedupeBy') || 'bucket').trim().toLowerCase() === 'template'
    ? 'template'
    : 'bucket';

  // Route 1: Batch follow-up reminders with optional days/template/lang overrides
  if (processKey === 'followup') {
    req.body = {
      ...body,
      dryRun,
      force,
      ...(days ? { days } : {}),
      ...(templateName ? { template: templateName } : {}),
      ...(languageCode ? { lang: languageCode } : {}),
      dedupeBy
    };
    return handleProcessFollowupReminders(req, res, deps);
  }

  // Route 2: Post-visit feedback queue
  if (processKey === 'feedback') {
    req.body = {
      ...body,
      job: 'feedback',
      dryRun,
      force
    };
    return handleProcessFeedbackQueue(req, res, deps);
  }

  // Route 3: Direct single-recipient template send
  if (!templateName) {
    return res.status(400).json({
      ok: false,
      error: 'Provide "process" ("followup" | "feedback") or "template" with a recipient phone number in "to".'
    });
  }
  if (!toRaw || toRaw.toLowerCase() === 'all') {
    return res.status(400).json({
      ok: false,
      error: 'A valid recipient phone number is required in "to" for direct template sends.'
    });
  }

  const to = normalizeWhatsAppPhone(toRaw);
  if (!isValidWhatsAppPhone(to)) {
    return res.status(400).json({ ok: false, error: 'Enter a valid recipient phone number (10–15 digits).' });
  }

  try {
    const db = deps.db || getAdminDb();
    const fetchImpl = deps.fetchImpl || fetch;
    const clinicSettings = await getClinicSettings(db);
    const resolvedLang = languageCode || clinicSettings.whatsappDefaultLang || 'en';

    if (dryRun) {
      return res.status(200).json({
        ok: true,
        dryRun: true,
        to,
        template: templateName,
        lang: resolvedLang
      });
    }

    const { result } = await sendTemplateMessageWithAutoParams({
      to,
      templateName,
      languageCode: resolvedLang,
      kind: 'followup',
      db,
      fetchImpl,
      clinicSettings,
      apt: body.apt && typeof body.apt === 'object' ? body.apt : { id: 'DIRECT', patientPhone: to }
    });

    await writeWhatsAppLog(db, {
      type: 'direct_send',
      to,
      sentBy: auth.actor,
      templateName,
      languageCode: resolvedLang,
      status: result.ok ? 'sent' : (result.skipped ? 'skipped' : 'failed'),
      messageId: result.messageId || null,
      error: result.error || result.reason || null
    });

    if (!result.ok) {
      return res.status(result.skipped ? 200 : 502).json({
        ok: Boolean(result.skipped),
        skipped: Boolean(result.skipped),
        error: result.error || result.reason || 'Meta rejected the template message.'
      });
    }

    return res.status(200).json({
      ok: true,
      to,
      template: templateName,
      lang: resolvedLang,
      messageId: result.messageId || null,
      sentAt: new Date().toISOString()
    });
  } catch (err) {
    return sendError(res, err, 'Could not send WhatsApp template.');
  }
}
