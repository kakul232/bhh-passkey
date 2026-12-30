import { handleCors } from '../_lib/passkeyServer.js';
import {
  handleBookingLookup,
  handleBookingCancel,
  handleBookingReschedule,
  handleBookingOtpSend,
  handleBookingOtpVerify
} from './_lib/bookingHandlers.js';
import { handleAutoMaintenance } from './_lib/autoMaintenanceHandler.js';

/**
 * Single Vercel serverless router for /api/booking/* (keeps Hobby function count at 9/12).
 * Routes:
 *   POST     /api/booking/lookup
 *   POST     /api/booking/cancel
 *   POST     /api/booking/reschedule
 *   POST     /api/booking/otp-send
 *   POST     /api/booking/otp-verify
 *   POST|GET /api/booking/auto-maintenance
 */
export default async function handler(req, res) {
  const rawAction = req.query?.action;
  const action = Array.isArray(rawAction) ? rawAction[0] : String(rawAction || '').trim();

  if (action === 'lookup') {
    return handleBookingLookup(req, res);
  }
  if (action === 'cancel') {
    return handleBookingCancel(req, res);
  }
  if (action === 'reschedule') {
    return handleBookingReschedule(req, res);
  }
  if (action === 'otp-send') {
    return handleBookingOtpSend(req, res);
  }
  if (action === 'otp-verify') {
    return handleBookingOtpVerify(req, res);
  }
  if (action === 'auto-maintenance') {
    return handleAutoMaintenance(req, res);
  }

  if (handleCors(req, res)) return;
  return res.status(404).json({ error: `Unknown booking endpoint: ${action || 'none'}` });
}
