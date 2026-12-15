import { getAdminDb, sendError } from '../_lib/passkeyServer.js';
import { writeWhatsAppLog } from './_lib/metaClient.js';

/**
 * Meta WhatsApp Cloud API Webhook endpoint:
 * - GET: Hub verification challenge
 * - POST: Delivery status updates (sent/delivered/read/failed) & incoming message notifications
 */
export async function handleWebhook(req, res, deps = {}) {
  if (req.method === 'GET') {
    const mode = req.query?.['hub.mode'];
    const token = req.query?.['hub.verify_token'];
    const challenge = req.query?.['hub.challenge'];
    const expectedToken = (process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN || '').trim();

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
    const entries = Array.isArray(req.body?.entry) ? req.body.entry : [];

    for (const entry of entries) {
      const changes = Array.isArray(entry?.changes) ? entry.changes : [];
      for (const change of changes) {
        const value = change?.value || {};
        const statuses = Array.isArray(value.statuses) ? value.statuses : [];
        const messages = Array.isArray(value.messages) ? value.messages : [];

        for (const st of statuses) {
          await writeWhatsAppLog(db, {
            type: 'webhook_status',
            messageId: st.id || null,
            recipientId: st.recipient_id || null,
            status: st.status || 'unknown',
            timestamp: st.timestamp || null,
            errors: Array.isArray(st.errors) ? st.errors : null
          });
        }

        for (const msg of messages) {
          await writeWhatsAppLog(db, {
            type: 'webhook_inbound',
            messageId: msg.id || null,
            from: msg.from || null,
            messageType: msg.type || 'unknown',
            timestamp: msg.timestamp || null
          });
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
