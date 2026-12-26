import { handleCors } from '../_lib/passkeyServer.js';
import { handlePasskeyList, handlePasskeyRevoke } from './_lib/passkeyHandlers.js';

/**
 * Consolidated Vercel serverless router for /api/passkey/[action].
 * Routes:
 *   GET  /api/passkey/list
 *   POST /api/passkey/revoke
 */
export default async function handler(req, res) {
  const rawAction = req.query?.action;
  const action = Array.isArray(rawAction) ? rawAction[0] : String(rawAction || '').trim();

  if (action === 'list') return handlePasskeyList(req, res);
  if (action === 'revoke') return handlePasskeyRevoke(req, res);

  if (handleCors(req, res)) return;
  return res.status(404).json({ error: `Unknown passkey endpoint: ${action || 'none'}` });
}
