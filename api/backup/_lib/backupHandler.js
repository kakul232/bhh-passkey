import crypto, { timingSafeEqual } from 'node:crypto';
import zlib from 'node:zlib';
import { GeoPoint, Timestamp } from 'firebase-admin/firestore';
import { getAdminDb, getBackupAdminDb, handleCors, isBackupDbConfigured } from '../../_lib/passkeyServer.js';
import { FAILOVER_SYNC_COLLECTIONS } from '../../failover/_lib/failoverHandler.js';

const ENCRYPTION_MAGIC = Buffer.from('BHBAK1', 'utf8'); // 6 bytes (compatible with homeo/scripts/restore-firestore.js)
const SALT_LENGTH = 16;
const IV_LENGTH = 12;
const KEY_LENGTH = 32;

const SUBCOLLECTION_ALLOWLIST = {
  appointments: ['lab_reports']
};

export function isAuthorizedBackupCron(req) {
  const candidates = [
    process.env.BACKUP_CRON_SECRET,
    process.env.WHATSAPP_CRON_SECRET,
    process.env.CRON_SECRET
  ]
    .map((v) => String(v || '').trim())
    .filter(Boolean);

  if (candidates.length === 0) return false;

  const authHeader = String(req.headers?.authorization || '');
  if (!authHeader.startsWith('Bearer ')) return false;
  const provided = authHeader.slice(7).trim();
  if (!provided) return false;

  const providedBuf = Buffer.from(provided);
  return candidates.some((secret) => {
    const secretBuf = Buffer.from(secret);
    return secretBuf.length === providedBuf.length && timingSafeEqual(providedBuf, secretBuf);
  });
}

export function getIstDateParts(now = new Date()) {
  const dateStr = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(now);

  const timeStr = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).format(now);

  const [year, month, day] = dateStr.split('-');
  return {
    dateStr,
    timeStr,
    year,
    month,
    day,
    isoIst: `${dateStr}T${timeStr}+05:30`
  };
}

export function serializeFirestoreValue(val) {
  if (val === null || val === undefined) return val;

  if (val instanceof Timestamp || (typeof val?.toDate === 'function' && typeof val?.seconds === 'number')) {
    return {
      __firestoreType: 'Timestamp',
      seconds: val.seconds,
      nanoseconds: val.nanoseconds ?? 0
    };
  }

  if (
    val instanceof GeoPoint ||
    (typeof val?.latitude === 'number' && typeof val?.longitude === 'number' && val.constructor?.name === 'GeoPoint')
  ) {
    return {
      __firestoreType: 'GeoPoint',
      latitude: val.latitude,
      longitude: val.longitude
    };
  }

  if (typeof val?.path === 'string' && typeof val?.id === 'string' && typeof val?.firestore === 'object') {
    return {
      __firestoreType: 'DocumentReference',
      path: val.path
    };
  }

  if (Buffer.isBuffer(val) || val instanceof Uint8Array) {
    return {
      __firestoreType: 'Bytes',
      base64: Buffer.from(val).toString('base64')
    };
  }

  if (val instanceof Date) {
    return {
      __firestoreType: 'Date',
      iso: val.toISOString()
    };
  }

  if (Array.isArray(val)) {
    return val.map((item) => serializeFirestoreValue(item));
  }

  if (typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) {
        out[k] = serializeFirestoreValue(v);
      }
    }
    return out;
  }

  return val;
}

export function encryptBuffer(plainBuffer, passphrase) {
  if (!passphrase || typeof passphrase !== 'string' || passphrase.length < 8) {
    throw new Error('BACKUP_ENCRYPTION_KEY must be at least 8 characters long.');
  }
  const salt = crypto.randomBytes(SALT_LENGTH);
  const iv = crypto.randomBytes(IV_LENGTH);
  const key = crypto.scryptSync(passphrase, salt, KEY_LENGTH);

  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plainBuffer), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return Buffer.concat([ENCRYPTION_MAGIC, salt, iv, authTag, encrypted]);
}

export function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function shouldCheckSubcollections(collectionId, docData, deepScan) {
  if (deepScan) return { mode: 'list' };
  const knownSubs = SUBCOLLECTION_ALLOWLIST[collectionId];
  if (!knownSubs) return { mode: 'none' };
  if (collectionId === 'appointments') {
    const hasOffloadedLab =
      Array.isArray(docData?.labReports) &&
      docData.labReports.some((r) => r?.payloadInSubcollection);
    return hasOffloadedLab ? { mode: 'known', names: knownSubs } : { mode: 'none' };
  }
  return { mode: 'known', names: knownSubs };
}

export async function exportCollection(collectionRef, { deepScan = false } = {}) {
  const snapshot = await collectionRef.get();
  const documents = {};
  const subFetchTasks = [];

  for (const docSnap of snapshot.docs) {
    const rawData = docSnap.data();
    const scanPlan = shouldCheckSubcollections(collectionRef.id, rawData, deepScan);
    documents[docSnap.id] = { data: serializeFirestoreValue(rawData) };

    if (scanPlan.mode === 'list' && typeof docSnap.ref?.listCollections === 'function') {
      subFetchTasks.push(
        (async () => {
          const subcollections = await docSnap.ref.listCollections();
          const subEntries = await Promise.all(
            subcollections.map(async (subCol) => [subCol.id, await exportCollection(subCol, { deepScan })])
          );
          if (subEntries.length > 0) {
            documents[docSnap.id].subcollections = Object.fromEntries(subEntries);
          }
        })()
      );
    } else if (scanPlan.mode === 'known' && typeof docSnap.ref?.collection === 'function') {
      subFetchTasks.push(
        (async () => {
          const subEntries = await Promise.all(
            scanPlan.names.map(async (subName) => [
              subName,
              await exportCollection(docSnap.ref.collection(subName), { deepScan })
            ])
          );
          const nonEmpty = subEntries.filter(([, subDocs]) => Object.keys(subDocs).length > 0);
          if (nonEmpty.length > 0) {
            documents[docSnap.id].subcollections = Object.fromEntries(nonEmpty);
          }
        })()
      );
    }
  }

  if (subFetchTasks.length > 0) {
    await Promise.all(subFetchTasks);
  }

  return documents;
}

async function upsertGitHubRepoFile({ repo, token, path, contentBuffer, message, fetchImpl = fetch }) {
  const apiBase = `https://api.github.com/repos/${repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}`;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'bhh-passkey-backup-cron',
    'Content-Type': 'application/json'
  };

  let existingSha = null;
  const getRes = await fetchImpl(apiBase, {
    method: 'GET',
    headers,
    signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(15000) : undefined
  });
  if (getRes.ok) {
    const existingJson = await getRes.json().catch(() => null);
    if (existingJson?.sha) existingSha = existingJson.sha;
  } else if (getRes.status !== 404) {
    const errText = await getRes.text().catch(() => '');
    const err = new Error(`GitHub lookup failed (${getRes.status}) for ${repo}/${path}: ${errText.slice(0, 200)}`);
    err.statusCode = 502;
    throw err;
  }

  const putRes = await fetchImpl(apiBase, {
    method: 'PUT',
    headers,
    signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(25000) : undefined,
    body: JSON.stringify({
      message,
      content: contentBuffer.toString('base64'),
      ...(existingSha ? { sha: existingSha } : {})
    })
  });

  if (!putRes.ok) {
    const errText = await putRes.text().catch(() => '');
    const err = new Error(`GitHub upload failed (${putRes.status}) for ${repo}/${path}: ${errText.slice(0, 200)}`);
    err.statusCode = 502;
    throw err;
  }

  return putRes.json().catch(() => ({}));
}

function resolveProjectId() {
  const rawJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson);
      if (parsed?.project_id) return parsed.project_id;
    } catch {
      // ignore
    }
  }
  return process.env.VITE_FIREBASE_PROJECT_ID || process.env.FIREBASE_PROJECT_ID || 'barman-homoeo-hall';
}

/**
 * Dedicated DB Backup Cron Endpoint (DPDPA 2023 compliant).
 * Mirrors `.github/workflows/nightly-database-backup.yml` & `scripts/backup-firestore.js`:
 *   1. Exports all Firestore collections (with targeted subcollection allowlist)
 *   2. Serializes Firestore types losslessly, gzips, and encrypts with AES-256-GCM (BHBAK1)
 *   3. Commits encrypted archive + non-PHI manifest to private BACKUP_REPO via GitHub REST API
 *   4. Writes immutable audit log entry in `audit_logs`
 *
 * Route: POST|GET /api/backup/run
 * Auth:  Authorization: Bearer <BACKUP_CRON_SECRET | WHATSAPP_CRON_SECRET | CRON_SECRET>
 * Query/Body options:
 *   - deepScan: boolean (default false)
 *   - dryRun: boolean (default false; skips GitHub upload and audit log)
 */
export async function handleDatabaseBackup(req, res, deps = {}) {
  if (handleCors(req, res)) return;
  if (req.method !== 'POST' && req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  if (!isAuthorizedBackupCron(req)) {
    return res.status(401).json({ error: 'Unauthorized backup cron request.' });
  }

  const encryptionKey = String(deps.encryptionKey ?? process.env.BACKUP_ENCRYPTION_KEY ?? '').trim();
  if (!encryptionKey || encryptionKey.length < 8) {
    return res.status(503).json({
      ok: false,
      error: 'BACKUP_ENCRYPTION_KEY (min 8 chars) is required for DPDPA-compliant encrypted backups.'
    });
  }

  let parsedBody = {};
  try {
    if (req.body && typeof req.body === 'object') parsedBody = req.body;
    else if (typeof req.body === 'string' && req.body.trim()) parsedBody = JSON.parse(req.body);
  } catch {
    parsedBody = {};
  }

  const dryRun =
    String(parsedBody.dryRun ?? req.query?.dryRun ?? '').toLowerCase() === 'true' ||
    parsedBody.dryRun === true;
  const deepScan =
    String(parsedBody.deepScan ?? req.query?.deepScan ?? '').toLowerCase() === 'true' ||
    parsedBody.deepScan === true;

  const backupRepo = String(deps.backupRepo ?? process.env.BACKUP_REPO ?? '').trim();
  const backupRepoToken = String(deps.backupRepoToken ?? process.env.BACKUP_REPO_TOKEN ?? '').trim();

  if (!dryRun && (!backupRepo || !backupRepoToken)) {
    return res.status(503).json({
      ok: false,
      error: 'BACKUP_REPO and BACKUP_REPO_TOKEN environment variables are required.'
    });
  }

  try {
    const t0 = Date.now();
    const db = deps.db || getAdminDb();
    const fetchImpl = deps.fetchImpl || fetch;
    const now = deps.now instanceof Date ? deps.now : new Date();
    const projectId = deps.projectId || resolveProjectId();
    const ist = getIstDateParts(now);

    const rootCollections = await db.listCollections();
    const collectionsData = {};
    const collectionCounts = {};
    let totalDocuments = 0;

    // Export all root collections in parallel (avoids sequential cross-region RTT stacking)
    const exportedEntries = await Promise.all(
      rootCollections.map(async (colRef) => {
        const docs = await exportCollection(colRef, { deepScan });
        return [colRef.id, docs];
      })
    );

    for (const [colId, docs] of exportedEntries) {
      const count = Object.keys(docs).length;
      collectionsData[colId] = docs;
      collectionCounts[colId] = count;
      totalDocuments += count;
    }
    const exportMs = Date.now() - t0;

    const exportedAtUtc = now.toISOString();
    const payload = {
      meta: {
        version: 1,
        projectId,
        exportedAtIst: ist.isoIst,
        exportedAtUtc,
        totalCollections: rootCollections.length,
        totalDocuments,
        collectionCounts
      },
      collections: collectionsData
    };

    const tCompress = Date.now();
    const jsonBuffer = Buffer.from(JSON.stringify(payload), 'utf8');
    const plainSha256 = sha256Hex(jsonBuffer);
    // Use Z_BEST_SPEED (level 1) so serverless backup finishes fast well under the 60s cap;
    // still fully standard gzip & compatible with homeo/scripts/restore-firestore.js.
    const gzipBuffer = zlib.gzipSync(jsonBuffer, { level: zlib.constants.Z_BEST_SPEED });
    const encryptedBuffer = encryptBuffer(gzipBuffer, encryptionKey);
    const artifactSha256 = sha256Hex(encryptedBuffer);
    const packMs = Date.now() - tCompress;

    const baseName = `${projectId}-${ist.dateStr}-IST`;
    const backupFileName = `${baseName}.json.gz.enc`;
    const manifestFileName = `${baseName}-manifest.json`;

    const manifest = {
      version: 1,
      projectId,
      dateIst: ist.dateStr,
      exportedAtIst: ist.isoIst,
      exportedAtUtc,
      encrypted: true,
      algorithm: 'AES-256-GCM (scrypt)',
      fileName: backupFileName,
      uncompressedBytes: jsonBuffer.length,
      gzipBytes: gzipBuffer.length,
      outputBytes: encryptedBuffer.length,
      plainSha256,
      artifactSha256,
      totalCollections: rootCollections.length,
      totalDocuments,
      collectionCounts
    };

    console.log(
      `[backup] export=${exportMs}ms pack=${packMs}ms docs=${totalDocuments} raw=${jsonBuffer.length}B gz=${gzipBuffer.length}B enc=${encryptedBuffer.length}B dryRun=${dryRun}`
    );

    if (!dryRun) {
      const tUpload = Date.now();
      const targetDir = `${ist.year}/${ist.month}`;
      const commitMessage = `chore(backup): nightly Firestore backup ${ist.dateStr} IST`;
      const manifestBuffer = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8');

      // Sequential PUTs to avoid GitHub branch head 409 conflicts
      await upsertGitHubRepoFile({
        repo: backupRepo,
        token: backupRepoToken,
        path: `${targetDir}/${backupFileName}`,
        contentBuffer: encryptedBuffer,
        message: commitMessage,
        fetchImpl
      });

      await upsertGitHubRepoFile({
        repo: backupRepo,
        token: backupRepoToken,
        path: `${targetDir}/${manifestFileName}`,
        contentBuffer: manifestBuffer,
        message: commitMessage,
        fetchImpl
      });
      const uploadMs = Date.now() - tUpload;

      const tAudit = Date.now();
      const auditId = `backup_${ist.dateStr}_${crypto.randomUUID().slice(0, 8)}`;
      await db.collection('audit_logs').doc(auditId).set({
        id: auditId,
        timestamp: exportedAtUtc,
        istTimestamp: ist.isoIst,
        category: 'SYSTEM_BACKUP',
        action: 'NIGHTLY_DATABASE_BACKUP',
        actor: 'vercel-backup-cron',
        projectId,
        encrypted: true,
        fileName: backupFileName,
        totalCollections: rootCollections.length,
        totalDocuments,
        collectionCounts,
        plainSha256,
        artifactSha256,
        status: 'SUCCESS'
      });

      // Best-effort warm mirror of essential failover collections to barman-homoeo-hall-live-2
      let mirroredDocs = 0;
      const shouldMirror = Boolean(deps.backupDb) || isBackupDbConfigured();
      if (shouldMirror) {
        try {
          const backupDb = deps.backupDb || getBackupAdminDb();
          for (const colId of FAILOVER_SYNC_COLLECTIONS) {
            const colDocs = collectionsData[colId];
            if (!colDocs) continue;
            const entries = Object.entries(colDocs);
            for (let i = 0; i < entries.length; i += 400) {
              const chunk = entries.slice(i, i + 400);
              const batch = backupDb.batch();
              for (const [docId, docWrap] of chunk) {
                if (docWrap?.data && typeof docWrap.data === 'object') {
                  batch.set(
                    backupDb.collection(colId).doc(docId),
                    { ...docWrap.data, _failoverPendingSync: false },
                    { merge: true }
                  );
                  mirroredDocs += 1;
                }
              }
              await batch.commit();
            }
          }
          console.log(`[backup] mirrored=${mirroredDocs} docs to backup DB`);
        } catch (mirrorErr) {
          console.warn('[backup] backup DB mirror skipped:', mirrorErr?.message || mirrorErr);
        }
      }

      console.log(`[backup] upload=${uploadMs}ms audit=${Date.now() - tAudit}ms total=${Date.now() - t0}ms`);

      return res.status(200).json({
        ok: true,
        dryRun: false,
        backupPath: `${targetDir}/${backupFileName}`,
        manifestPath: `${targetDir}/${manifestFileName}`,
        auditId,
        mirroredDocs,
        manifest,
        timingsMs: { exportMs, packMs, uploadMs, totalMs: Date.now() - t0 }
      });
    }

    return res.status(200).json({
      ok: true,
      dryRun: true,
      manifest,
      timingsMs: { exportMs, packMs, totalMs: Date.now() - t0 }
    });
  } catch (err) {
    const status = err?.statusCode || 500;
    return res.status(status).json({
      ok: false,
      error: err?.message || 'Database backup failed.'
    });
  }
}
