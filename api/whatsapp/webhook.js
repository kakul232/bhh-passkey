import { getAdminDb, getAdminMessaging, sendError } from '../_lib/passkeyServer.js';
import { sendFcmPatientPush } from '../push/_lib/fcmClient.js';
import {
  formatMetaStatusError,
  getClinicSettings,
  normalizeWhatsAppPhone,
  sendTemplateMessage,
  writeWhatsAppLog
} from './_lib/metaClient.js';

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

    if (mode === 'subscribe' && expectedToken && token === expectedToken) {
      return res.status(200).send(String(challenge || ''));
    }
    return res.status(403).json({ error: 'Webhook verification failed.' });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const db = deps.db || getAdminDb();
    const fetchImpl = deps.fetchImpl || fetch;
    const objectType = String(req.body?.object || '').trim().toLowerCase();
    const entries = Array.isArray(req.body?.entry) ? req.body.entry : [];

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
          await writeWhatsAppLog(db, {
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

          await writeWhatsAppLog(db, {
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

          const senderPhone = normalizeWhatsAppPhone(msg.from || '');
          const sanitizedPreview = (text || `[${msg.type || 'media'} message]`)
            .replace(/[\r\n\t]+/g, ' ')
            .trim()
            .slice(0, 500);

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

              for (const docSnap of subSnap.docs) {
                const sub = docSnap.data() || {};
                const fcmToken = String(sub.fcmToken || '').trim();
                if (!fcmToken) continue;
                const pushRes = await sendFcmPatientPush({
                  messaging,
                  fcmToken,
                  payload: fcmPayload,
                  apt: fcmApt
                });
                if (pushRes.invalidToken) {
                  await docSnap.ref.delete().catch(() => {});
                }
              }
            }
          } catch (pushErr) {
            console.warn('[whatsapp webhook] FCM push failed:', pushErr?.message || pushErr);
          }

          // Optional auto-forward inbound patient reply to clinic/doctor WhatsApp number from Clinic Settings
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
        }
      }
    }

    return res.status(200).json({ received: true });
  } catch (err) {
    return sendError(res, err, 'Could not process WhatsApp webhook.');
  }
}

export default async function handler(req, res) {
  return handleWebhook(req, res);
}
