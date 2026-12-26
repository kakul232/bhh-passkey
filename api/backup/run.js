import { handleDatabaseBackup } from './_lib/backupHandler.js';

export const config = {
  maxDuration: 60
};

/**
 * Dedicated Vercel serverless endpoint for encrypted nightly Firestore backups:
 *   POST|GET /api/backup/run
 * Mirrors `.github/workflows/nightly-database-backup.yml` (AES-256-GCM BHBAK1 archive
 * pushed to private BACKUP_REPO + immutable `audit_logs` entry).
 */
export default async function handler(req, res) {
  return handleDatabaseBackup(req, res);
}
