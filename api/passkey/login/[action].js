import { handleCors } from '../../_lib/passkeyServer.js';
import { handlePasskeyLoginOptions, handlePasskeyLoginVerify } from '../_lib/passkeyHandlers.js';

/**
 * Consolidated Vercel serverless router for /api/passkey/login/[action].
 * Routes:
 *   POST /api/passkey/login/options
 *   POST /api/passkey/login/verify
 */
export default async function handler(req, res) {
  const rawAction = req.query?.action;
  const action = Array.isArray(rawAction) ? rawAction[0] : String(rawAction || '').trim();

  if (action === 'options') return handlePasskeyLoginOptions(req, res);
  if (action === 'verify') return handlePasskeyLoginVerify(req, res);

  if (handleCors(req, res)) return;
  return res.status(404).json({ error: `Unknown passkey login endpoint: ${action || 'none'}` });
}
