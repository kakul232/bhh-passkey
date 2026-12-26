import { handleCors } from '../../_lib/passkeyServer.js';
import { handlePasskeyRegisterOptions, handlePasskeyRegisterVerify } from '../_lib/passkeyHandlers.js';

/**
 * Consolidated Vercel serverless router for /api/passkey/register/[action].
 * Routes:
 *   POST /api/passkey/register/options
 *   POST /api/passkey/register/verify
 */
export default async function handler(req, res) {
  const rawAction = req.query?.action;
  const action = Array.isArray(rawAction) ? rawAction[0] : String(rawAction || '').trim();

  if (action === 'options') return handlePasskeyRegisterOptions(req, res);
  if (action === 'verify') return handlePasskeyRegisterVerify(req, res);

  if (handleCors(req, res)) return;
  return res.status(404).json({ error: `Unknown passkey register endpoint: ${action || 'none'}` });
}
