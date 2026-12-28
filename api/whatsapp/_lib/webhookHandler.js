import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { getAdminDb, getAdminMessaging, sendError } from '../../_lib/passkeyServer.js';
import { sendFcmPatientPush } from '../../push/_lib/fcmClient.js';
import {
  buildWhatsAppLogExpiry,
  detectAutoOptOutKeyword,
  formatMetaStatusError,
  getClinicSettings,
  normalizeWhatsAppPhone,
  recordPhoneOptOut,
  sendTemplateMessage,
  upsertWhatsAppStatusLog,
  writeWhatsAppLog
} from './metaClient.js';

function toInboundLogDocId(messageId) {
  const digest = createHash('sha256').update(String(messageId)).digest('hex').slice(0, 32);
  return `wa_in_${digest}`;
}

/**
 * Atomically claim an inbound webhook_inbound log doc by Meta messageId (wamid).
 * Returns { duplicate: true } when Meta retries an already-processed message.
 */
async function claimInboundLog(db, entry) {
  const messageId = entry?.messageId ? String(entry.messageId).trim() : '';
  const logsCol = db.collection('whatsapp_logs');

  if (messageId && typeof logsCol?.doc === 'function') {
    const docRef = logsCol.doc(toInboundLogDocId(messageId));
    if (typeof docRef?.create === 'function') {
      try {
        const nowMs = Date.now();
        await docRef.create({
          ...entry,
          createdAt: new Date(nowMs).toISOString(),
          expiresAt: buildWhatsAppLogExpiry(nowMs)
        });
        return { duplicate: false };
      } catch (err) {
        const msg = String(err?.message || '');
        if (err?.code === 6 || err?.code === 'already-exists' || /already exists/i.test(msg)) {
          return { duplicate: true };
        }
        throw err;
      }
    }
  }

  await writeWhatsAppLog(db, entry);
  return { duplicate: false };
}

const SIGNATURE_HEADER_RE = /^sha256=([a-f0-9]{64})$/i;

/**
 * Constant-time verification of Meta webhook GET hub.verify_token.
 */
export function isValidVerifyToken(provided, expected) {
  const cleanProvided = String(provided ?? '');
  const cleanExpected = String(expected ?? '');
  if (!cleanProvided || !cleanExpected) return false;
  const a = Buffer.from(cleanProvided, 'utf8');
  const b = Buffer.from(cleanExpected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Verify Meta Cloud API X-Hub-Signature-256 HMAC-SHA256 signature against exact raw body bytes.
 * Fails closed: 503 when WHATSAPP_CRON_SECRET is missing, 401 when signature or rawBody is missing/invalid.
 */
export function verifyMetaWebhookSignature({ rawBody, signatureHeader, appSecret } = {}) {
  const secret = String(appSecret ?? process.env.WHATSAPP_CRON_SECRET ?? '').trim();
  if (!secret) {
    return { ok: false, status: 503, error: 'Webhook app secret is not configured.' };
  }

  const match = String(signatureHeader || '').trim().match(SIGNATURE_HEADER_RE);
  if (!match) {
    return { ok: false, status: 401, error: 'Missing or invalid webhook signature.' };
  }

  let rawBuf = null;
  if (Buffer.isBuffer(rawBody)) {
    rawBuf = rawBody;
  } else if (typeof rawBody === 'string') {
    rawBuf = Buffer.from(rawBody, 'utf8');
  }
  if (!rawBuf) {
    return { ok: false, status: 401, error: 'Missing raw webhook body for signature verification.' };
  }

  const expectedDigest = createHmac('sha256', secret).update(rawBuf).digest();
  const providedDigest = Buffer.from(match[1], 'hex');
  if (expectedDigest.length !== providedDigest.length || !timingSafeEqual(expectedDigest, providedDigest)) {
    return { ok: false, status: 401, error: 'Invalid webhook signature.' };
  }

  return { ok: true };
}

/**
 * Meta Cloud API Webhook endpoint (WhatsApp + Facebook Page Messenger log-only):
 * - GET: Hub verification challenge
 * - POST:
 *   - WhatsApp (object: "whatsapp_business_account"): delivery statuses & inbound notifications -> whatsapp_logs
 *   - Facebook Page Messenger (object: "page"): log-only inbound events (no auto-reply) -> messenger_logs
 */
export async function handleWebhook(req, res, deps = {}) {
  if (req.method === 'GET') {
    const mode = req.query?.['hub.mode'];
    const token = req.query?.['hub.verify_token'];
    const challenge = req.query?.['hub.challenge'];
    const expectedToken = (
      process.env.FB_WEBHOOK_VERIFY_TOKEN ||
      process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN ||
      ''
    ).trim();

    if (mode === 'subscribe' && isValidVerifyToken(token, expectedToken)) {
      return res.status(200).send(String(challenge || ''));
    }
    return res.status(403).json({ error: 'Webhook verification failed.' });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const appSecret = String(deps.appSecret ?? process.env.WHATSAPP_CRON_SECRET ?? '').trim();
  const sigHeader = req.headers?.['x-hub-signature-256'] || req.headers?.['X-Hub-Signature-256'] || '';
  const rawBody = deps.rawBody ?? req.rawBody ?? null;
  const sigCheck = verifyMetaWebhookSignature({ rawBody, signatureHeader: sigHeader, appSecret });
  if (!sigCheck.ok) {
    return res.status(sigCheck.status).json({ error: sigCheck.error });
  }

  let body = req.body;
  if (body === undefined || body === null || Buffer.isBuffer(body) || typeof body === 'string') {
    const rawStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || '');
    try {
      body = rawStr ? JSON.parse(rawStr) : {};
    } catch {
      return res.status(400).json({ error: 'Invalid JSON webhook payload.' });
    }
  }

  try {
    const db = deps.db || getAdminDb();
    const fetchImpl = deps.fetchImpl || fetch;
    const objectType = String(body?.object || '').trim().toLowerCase();
    const entries = Array.isArray(body?.entry) ? body.entry : [];

    // Facebook Page Messenger (log-only, no auto-reply, DPDPA-safe minimal metadata)
    if (objectType === 'page') {
      const nowIso = new Date().toISOString();
      for (const entry of entries) {
        const pageId = entry?.id || null;
        const messagingEvents = Array.isArray(entry?.messaging) ? entry.messaging : [];
        for (const ev of messagingEvents) {
          const eventType = ev?.message
            ? 'message'
            : ev?.postback
              ? 'postback'
              : ev?.read
                ? 'read'
                : ev?.delivery
                  ? 'delivery'
                  : 'other';

          await db.collection('messenger_logs').add({
            pageId,
            senderId: ev?.sender?.id || null,
            recipientId: ev?.recipient?.id || null,
            eventType,
            messageId: ev?.message?.mid || null,
            isEcho: Boolean(ev?.message?.is_echo),
            hasText: Boolean(ev?.message?.text),
            hasAttachments: Array.isArray(ev?.message?.attachments) && ev.message.attachments.length > 0,
            timestamp: ev?.timestamp || null,
            createdAt: nowIso
          });
        }
      }
      return res.status(200).json({ received: true });
    }

    for (const entry of entries) {
      const changes = Array.isArray(entry?.changes) ? entry.changes : [];
      for (const change of changes) {
        const value = change?.value || {};
        const statuses = Array.isArray(value.statuses) ? value.statuses : [];
        const messages = Array.isArray(value.messages) ? value.messages : [];

        for (const st of statuses) {
          const errors = Array.isArray(st.errors) ? st.errors : null;
          const errorText = formatMetaStatusError(errors);
          await upsertWhatsAppStatusLog(db, {
            type: 'webhook_status',
            messageId: st.id || null,
            recipientId: st.recipient_id || null,
            status: st.status || 'unknown',
            timestamp: st.timestamp || null,
            errors,
            ...(errorText ? { error: errorText } : {})
          });
        }

        for (const msg of messages) {
          const rawText =
            msg.text?.body ||
            msg.button?.text ||
            msg.interactive?.button_reply?.title ||
            msg.interactive?.list_reply?.title ||
            msg.image?.caption ||
            msg.document?.caption ||
            msg.video?.caption ||
            '';
          const text = rawText ? String(rawText).trim().slice(0, 1000) : null;

          const mediaObj =
            msg.image ||
            msg.sticker ||
            msg.audio ||
            msg.video ||
            msg.document ||
            null;
          const mediaId = mediaObj?.id ? String(mediaObj.id).trim() : null;
          const mediaMimeType = mediaObj?.mime_type ? String(mediaObj.mime_type).trim() : null;
          const mediaFilename = msg.document?.filename ? String(msg.document.filename).trim().slice(0, 200) : null;

          const { duplicate } = await claimInboundLog(db, {
            type: 'webhook_inbound',
            messageId: msg.id || null,
            from: msg.from || null,
            messageType: msg.type || 'unknown',
            text,
            ...(mediaId ? { mediaId } : {}),
            ...(mediaMimeType ? { mediaMimeType } : {}),
            ...(mediaFilename ? { mediaFilename } : {}),
            timestamp: msg.timestamp || null
          });
          if (duplicate) {
            continue;
          }

          const senderPhone = normalizeWhatsAppPhone(msg.from || '');
          const sanitizedPreview = (text || `[${msg.type || 'media'} message]`)
            .replace(/[\r\n\t]+/g, ' ')
            .trim()
            .slice(0, 500);

          // Auto-opt-out immediately on exact STOP / UNSUBSCRIBE replies (works 24/7)
          if (senderPhone && text && detectAutoOptOutKeyword(text)) {
            try {
              await recordPhoneOptOut(db, {
                phone: senderPhone,
                reason: 'opted_out',
                autoDetected: true,
                note: text
              });
            } catch (optOutErr) {
              console.warn('[whatsapp webhook] auto opt-out write failed:', optOutErr?.message || optOutErr);
            }
          }

          // Notify signed-in doctor devices via FCM push (never fail webhook ACK if push fails)
          try {
            const messaging = deps.messaging || getAdminMessaging();
            const subSnap = await db
              .collection('staff_push_subscriptions')
              .where('role', '==', 'doctor')
              .limit(25)
              .get();

            if (subSnap.docs.length > 0) {
              const fcmPayload = {
                title: `New WhatsApp — ${senderPhone || 'Patient'}`,
                body: sanitizedPreview.slice(0, 140),
                url: '/doctor/messages',
                tag: `bhh-wa-inbound-${msg.id || senderPhone || Date.now()}`,
                actions: [{ action: 'open', title: 'Open Chat' }]
              };
              const fcmApt = { id: '', patientName: '', patientPhone: senderPhone };

              await Promise.allSettled(
                subSnap.docs.map(async (docSnap) => {
                  const sub = docSnap.data() || {};
                  const fcmToken = String(sub.fcmToken || '').trim();
                  if (!fcmToken) return;
                  const pushRes = await sendFcmPatientPush({
                    messaging,
                    fcmToken,
                    payload: fcmPayload,
                    apt: fcmApt
                  });
                  if (pushRes.invalidToken) {
                    await docSnap.ref.delete().catch(() => {});
                  }
                })
              );
            }
          } catch (pushErr) {
            console.warn('[whatsapp webhook] FCM push failed:', pushErr?.message || pushErr);
          }

          // Optional auto-forward inbound patient reply to clinic/doctor WhatsApp number from Clinic Settings
          // Wrapped in try/catch so a forwarding error never fails webhook ACK and causes Meta retries
          try {
            const clinicSettings = await getClinicSettings(db);
            const forwardToRaw = String(
              clinicSettings?.whatsappForwardToPhone ||
              process.env.WHATSAPP_FORWARD_TO_PHONE ||
              ''
            ).trim();
            const forwardTo = normalizeWhatsAppPhone(forwardToRaw);
            if (forwardTo && senderPhone && forwardTo !== senderPhone) {
              const templateName = (process.env.WHATSAPP_INBOUND_TEMPLATE || 'patient_responds_en').trim();
              const languageCode = (process.env.WHATSAPP_INBOUND_LANG || 'en').trim();

              const fwdResult = await sendTemplateMessage({
                to: forwardTo,
                templateName,
                languageCode,
                components: [
                  {
                    type: 'body',
                    parameters: [
                      { type: 'text', text: senderPhone },
                      { type: 'text', text: sanitizedPreview }
                    ]
                  }
                ],
                fetchImpl
              });

              await writeWhatsAppLog(db, {
                type: 'inbound_forward',
                to: forwardTo,
                from: senderPhone,
                templateName,
                languageCode,
                status: fwdResult.ok ? 'sent' : (fwdResult.skipped ? 'skipped' : 'failed'),
                messageId: fwdResult.messageId || null,
                error: fwdResult.error || fwdResult.reason || null
              });
            }
          } catch (fwdErr) {
            console.warn('[whatsapp webhook] auto-forward failed:', fwdErr?.message || fwdErr);
          }
        }
      }
    }

    return res.status(200).json({ received: true });
  } catch (err) {
    return sendError(res, err, 'Could not process WhatsApp webhook.');
  }
}

