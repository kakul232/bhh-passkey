import { handleCors } from '../_lib/passkeyServer.js';
import { handleBookingConfirmation } from './_lib/bookingConfirmationHandler.js';
import { handleFeedbackRequest } from './_lib/feedbackRequestHandler.js';
import { handleProcessFeedbackQueue } from './_lib/processFeedbackQueueHandler.js';
import { handleWebhook } from './_lib/webhookHandler.js';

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

  if (action === 'booking-confirmation') return handleBookingConfirmation(req, res);
  if (action === 'feedback-request') return handleFeedbackRequest(req, res);
  if (action === 'process-feedback-queue') return handleProcessFeedbackQueue(req, res);
  if (action === 'webhook') return handleWebhook(req, res);

  if (handleCors(req, res)) return;
  return res.status(404).json({ error: `Unknown whatsapp endpoint: ${action || 'none'}` });
}
