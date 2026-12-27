import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import {
  exportCollection,
  handleDatabaseBackup,
  serializeFirestoreValue
} from '../api/backup/_lib/backupHandler.js';

function createMockRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(k, v) {
      this.headers[k] = v;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    end() {
      return this;
    }
  };
  return res;
}

function decryptBhbak1(encryptedBuffer, passphrase) {
  assert.equal(encryptedBuffer.subarray(0, 6).toString('utf8'), 'BHBAK1');
  const salt = encryptedBuffer.subarray(6, 22);
  const iv = encryptedBuffer.subarray(22, 34);
  const authTag = encryptedBuffer.subarray(34, 50);
  const ciphertext = encryptedBuffer.subarray(50);
  const key = crypto.scryptSync(passphrase, salt, 32);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function createFakeBackupDb() {
  const auditLogs = {};
  let listCollectionsCalls = 0;

  const labSubDocs = [
    {
      id: 'rep-1',
      data: () => ({ id: 'rep-1', fileData: 'data:image/png;base64,AAAA' }),
      ref: {}
    }
  ];

  const appointmentDocs = [
    {
      id: 'BHH-1226-00001',
      data: () => ({
        id: 'BHH-1226-00001',
        patientName: 'Test Patient',
        labReports: [{ id: 'rep-1', payloadInSubcollection: true }]
      }),
      ref: {
        listCollections: async () => {
          listCollectionsCalls += 1;
          return [];
        },
        collection: (subName) => {
          assert.equal(subName, 'lab_reports');
          return {
            id: 'lab_reports',
            get: async () => ({ docs: labSubDocs })
          };
        }
      }
    }
  ];

  const configDocs = [
    {
      id: 'settings',
      data: () => ({ doctorSlots: ['10:00 AM'] }),
      ref: {
        listCollections: async () => {
          listCollectionsCalls += 1;
          return [];
        }
      }
    }
  ];

  return {
    auditLogs,
    getListCollectionsCalls: () => listCollectionsCalls,
    listCollections: async () => [
      { id: 'appointments', get: async () => ({ docs: appointmentDocs }) },
      { id: 'clinic_config', get: async () => ({ docs: configDocs }) }
    ],
    collection: (name) => {
      assert.equal(name, 'audit_logs');
      return {
        doc: (id) => ({
          set: async (data) => {
            auditLogs[id] = data;
          }
        })
      };
    }
  };
}

test('handleDatabaseBackup enforces auth, encrypts BHBAK1 payload, uploads to GitHub, and writes audit log', async () => {
  const prevSecret = process.env.BACKUP_CRON_SECRET;
  const prevKey = process.env.BACKUP_ENCRYPTION_KEY;
  process.env.BACKUP_CRON_SECRET = 'backup-secret-xyz';
  process.env.BACKUP_ENCRYPTION_KEY = 'super-strong-test-key';

  try {
    // 1. Rejects unauthorized call
    const unauthRes = createMockRes();
    await handleDatabaseBackup({ method: 'POST', headers: {}, body: {}, query: {} }, unauthRes, {});
    assert.equal(unauthRes.statusCode, 401);

    // 2. Full backup upload + audit log + decrypt verification
    const db = createFakeBackupDb();
    const calls = [];
    const mockFetch = async (url, opts) => {
      calls.push({ url, method: opts.method, body: opts.body ? JSON.parse(opts.body) : null });
      if (opts.method === 'GET' && url.includes('manifest.json')) {
        return { ok: true, status: 200, json: async () => ({ sha: 'old-manifest-sha' }) };
      }
      if (opts.method === 'GET') {
        return { ok: false, status: 404, text: async () => 'Not Found' };
      }
      return { ok: true, status: 200, json: async () => ({ content: {} }) };
    };

    const res = createMockRes();
    const fixedNow = new Date('2026-12-26T18:30:00.000Z'); // 2026-12-27 00:00:00 IST
    await handleDatabaseBackup(
      { method: 'POST', headers: { authorization: 'Bearer backup-secret-xyz' }, body: {}, query: {} },
      res,
      {
        db,
        fetchImpl: mockFetch,
        backupRepo: 'kakul232/bhh-db-backups',
        backupRepoToken: 'fake-test-token',
        projectId: 'barman-homoeo-hall',
        now: fixedNow
      }
    );

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.backupPath, '2026/12/barman-homoeo-hall-2026-12-27-IST.json.gz.enc');
    assert.equal(res.body.manifestPath, '2026/12/barman-homoeo-hall-2026-12-27-IST-manifest.json');
    assert.equal(db.getListCollectionsCalls(), 0, 'should skip N+1 listCollections() RPCs by default');

    // Verify encrypted archive decrypts cleanly & contains offloaded lab_reports subcollection
    const putArchive = calls.find((c) => c.method === 'PUT' && c.url.endsWith('.json.gz.enc'));
    assert.ok(putArchive);
    assert.equal(putArchive.body.sha, undefined);
    const decryptedGz = decryptBhbak1(Buffer.from(putArchive.body.content, 'base64'), 'super-strong-test-key');
    const parsed = JSON.parse(zlib.gunzipSync(decryptedGz).toString('utf8'));
    assert.equal(parsed.meta.totalDocuments, 2);
    assert.equal(
      parsed.collections.appointments['BHH-1226-00001'].subcollections.lab_reports['rep-1'].data.fileData,
      'data:image/png;base64,AAAA'
    );

    // Verify manifest update included existing sha
    const putManifest = calls.find((c) => c.method === 'PUT' && c.url.endsWith('-manifest.json'));
    assert.equal(putManifest.body.sha, 'old-manifest-sha');

    // Verify audit log written
    const auditKeys = Object.keys(db.auditLogs);
    assert.equal(auditKeys.length, 1);
    assert.equal(db.auditLogs[auditKeys[0]].category, 'SYSTEM_BACKUP');
    assert.equal(db.auditLogs[auditKeys[0]].action, 'NIGHTLY_DATABASE_BACKUP');
    assert.equal(db.auditLogs[auditKeys[0]].status, 'SUCCESS');
  } finally {
    if (prevSecret === undefined) delete process.env.BACKUP_CRON_SECRET;
    else process.env.BACKUP_CRON_SECRET = prevSecret;
    if (prevKey === undefined) delete process.env.BACKUP_ENCRYPTION_KEY;
    else process.env.BACKUP_ENCRYPTION_KEY = prevKey;
  }
});

test('serializeFirestoreValue preserves Date and nested structures', () => {
  const out = serializeFirestoreValue({ d: new Date('2026-12-26T00:00:00.000Z'), a: [1, 'x'] });
  assert.deepEqual(out, {
    d: { __firestoreType: 'Date', iso: '2026-12-26T00:00:00.000Z' },
    a: [1, 'x']
  });
});

test('exportCollection windows ephemeral audit_logs and whatsapp_logs to last 48h unless includeAllLogs is true', async () => {
  const calls = [];
  const makeCol = (id) => {
    const ref = {
      id,
      where(field, op, value) {
        calls.push({ id, step: 'where', field, op, value });
        return ref;
      },
      orderBy(field, dir) {
        calls.push({ id, step: 'orderBy', field, dir });
        return ref;
      },
      limit(n) {
        calls.push({ id, step: 'limit', n });
        return ref;
      },
      async get() {
        calls.push({ id, step: 'get' });
        return { docs: [] };
      }
    };
    return ref;
  };

  const now = new Date('2026-12-28T00:00:00.000Z');
  await exportCollection(makeCol('audit_logs'), { now });
  await exportCollection(makeCol('whatsapp_logs'), { now });
  assert.ok(calls.some((c) => c.id === 'audit_logs' && c.step === 'where' && c.field === 'timestamp' && c.value === '2026-12-26T00:00:00.000Z'));
  assert.ok(calls.some((c) => c.id === 'whatsapp_logs' && c.step === 'where' && c.field === 'createdAt' && c.value === '2026-12-26T00:00:00.000Z'));
  assert.ok(calls.some((c) => c.id === 'audit_logs' && c.step === 'limit' && c.n === 500));

  calls.length = 0;
  await exportCollection(makeCol('audit_logs'), { includeAllLogs: true, now });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].step, 'get');
});
