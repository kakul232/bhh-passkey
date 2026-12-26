import { handleFailoverRequest } from './_lib/failoverHandler.js';

export const config = {
  maxDuration: 60
};

/**
 * Consolidated Vercel serverless endpoint for Backup DB failover & migration
 * (barman-homoeo-hall-live-2):
 *   GET  /api/failover/status
 *   POST /api/failover/slots
 *   POST /api/failover/register
 *   POST /api/failover/prescription
 *   POST /api/failover/shared-rx
 *   POST /api/failover/migrate
 */
export default async function handler(req, res) {
  return handleFailoverRequest(req, res);
}
