import { handleCors } from '../_lib/passkeyServer.js';
import { handleFirebaseTelemetry } from './_lib/firebaseTelemetryHandler.js';

/**
 * Consolidated Vercel serverless router for /api/telemetry/[action].
 * Keeps total bhh-passkey function count at 9/12 (Hobby limit).
 * Routes:
 *   GET /api/telemetry/firebase?days=1|7|30&force=1
 */
export default async function handler(req, res) {
  const rawAction = req.query?.action;
  const action = Array.isArray(rawAction) ? rawAction[0] : String(rawAction || '').trim();

  if (action === 'firebase') return handleFirebaseTelemetry(req, res);

  if (handleCors(req, res)) return;
  return res.status(404).json({ error: `Unknown telemetry endpoint: ${action || 'none'}` });
}
