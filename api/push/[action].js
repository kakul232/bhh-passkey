import { handleCors } from '../_lib/passkeyServer.js';
import { handlePushSend } from './_lib/sendHandler.js';
import { handleProcessReminders } from './_lib/processRemindersHandler.js';

/**
 * Single Vercel serverless router for /api/push/* to stay within the Hobby 12-function limit.
 * Routes:
 *   POST /api/push/send
 *   POST|GET /api/push/process-reminders
 */
export default async function handler(req, res) {
  const rawAction = req.query?.action;
  const action = Array.isArray(rawAction) ? rawAction[0] : String(rawAction || '').trim();

  if (action === 'send') {
    return handlePushSend(req, res);
  }
  if (action === 'process-reminders') {
    return handleProcessReminders(req, res);
  }

  if (handleCors(req, res)) return;
  return res.status(404).json({ error: `Unknown push endpoint: ${action || 'none'}` });
}
