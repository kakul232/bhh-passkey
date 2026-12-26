import { handleWhatsAppCron } from './_lib/cronHandler.js';

/**
 * Dedicated Vercel serverless endpoint for WhatsApp cron jobs:
 *   POST|GET /api/whatsapp/cron?job=feedback|followup|both
 * Keeps cron execution cleanly separated from doctor-authenticated inbox/analytics APIs.
 */
export default async function handler(req, res) {
  return handleWhatsAppCron(req, res);
}
