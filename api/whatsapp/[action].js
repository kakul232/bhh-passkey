import { handleCors } from '../_lib/passkeyServer.js';
import { handleBookingConfirmation } from './_lib/bookingConfirmationHandler.js';
import { handleFeedbackRequest } from './_lib/feedbackRequestHandler.js';
import { handleProcessFeedbackQueue } from './_lib/processFeedbackQueueHandler.js';
import { handleSendWhatsApp } from './_lib/sendHandler.js';
import { handleWebhook } from './_lib/webhookHandler.js';

export const config = {
  api: {
    bodyParser: false
  }
};

const MAX_RAW_BODY_BYTES = 1024 * 1024; // 1 MB

async function readRawBody(req, maxBytes = MAX_RAW_BODY_BYTES) {
  if (Buffer.isBuffer(req.rawBody)) return req.rawBody;
  if (typeof req.rawBody === 'string') return Buffer.from(req.rawBody, 'utf8');
  if (Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === 'string') return Buffer.from(req.body, 'utf8');
  if (req.readableEnded || typeof req?.[Symbol.asyncIterator] !== 'function') {
    return null;
  }

  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      const err = new Error('Request payload too large.');
      err.statusCode = 413;
      throw err;
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

/**
 * Consolidated Vercel serverless router for /api/whatsapp/[action].
 * Keeps total bhh-passkey function count at 7/12 (Hobby limit) alongside dedicated /api/whatsapp/cron.
 * Routes:
 *   GET|POST /api/whatsapp/booking-confirmation
 *   POST     /api/whatsapp/feedback-request
 *   GET|POST /api/whatsapp/process-feedback-queue
 *   GET|POST /api/whatsapp/webhook
 */
export default async function handler(req, res) {
  const rawAction = req.query?.action;
  const action = Array.isArray(rawAction) ? rawAction[0] : String(rawAction || '').trim();

  if (action === 'webhook') {
    if (req.method === 'POST') {
      let rawBody = null;
      try {
        rawBody = await readRawBody(req);
      } catch (err) {
        return res.status(err?.statusCode || 400).json({ error: err?.message || 'Invalid request body.' });
      }
      return handleWebhook(req, res, { rawBody });
    }
    return handleWebhook(req, res);
  }

  if (
    (action === 'booking-confirmation' || action === 'feedback-request' || action === 'process-feedback-queue' || action === 'send') &&
    req.method === 'POST' &&
    (req.body === undefined || req.body === null || typeof req.body === 'string' || Buffer.isBuffer(req.body))
  ) {
    try {
      const rawBody = await readRawBody(req);
      if (rawBody && rawBody.length > 0) {
        req.body = JSON.parse(rawBody.toString('utf8'));
      } else if (req.body === undefined || req.body === null) {
        req.body = {};
      }
    } catch (err) {
      const status = err?.statusCode || 400;
      return res.status(status).json({ error: status === 413 ? err.message : 'Invalid JSON request body.' });
    }
  }

  if (action === 'booking-confirmation') return handleBookingConfirmation(req, res);
  if (action === 'feedback-request') return handleFeedbackRequest(req, res);
  if (action === 'process-feedback-queue') return handleProcessFeedbackQueue(req, res);
  if (action === 'send') return handleSendWhatsApp(req, res);

  if (handleCors(req, res)) return;
  return res.status(404).json({ error: `Unknown whatsapp endpoint: ${action || 'none'}` });
}
