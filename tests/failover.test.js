import test from 'node:test';
import assert from 'node:assert/strict';
import { isQuotaExhaustedError } from '../api/_lib/passkeyServer.js';
import { handleFailoverRequest, resetFailoverStatusCache } from '../api/failover/_lib/failoverHandler.js';

function createMockRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(k, v) { this.headers[k] = v; },
    status(code) { this.statusCode = code; return this; },
    json(data) { this.body = data; return this; },
    end() { return this; }
  };
}

function createInMemoryDb(initial = {}, { failQuotaOnCollections = new Set(), failQuotaAfterWrites = Infinity } = {}) {
  const store = new Map();
  let writeCount = 0;

  for (const [col, docs] of Object.entries(initial)) {
    const map = new Map();
    for (const [id, data] of Object.entries(docs)) {
      map.set(id, { ...data });
    }
    store.set(col, map);
  }

  function ensureCol(col) {
    if (!store.has(col)) store.set(col, new Map());
    return store.get(col);
  }

  function maybeThrowQuota(col) {
    if (failQuotaOnCollections.has(col)) {
      const err = new Error('Quota exceeded.');
      err.code = 8;
      throw err;
    }
  }

  function makeDocRef(col, id) {
    return {
      col,
      id,
      async get() {
        maybeThrowQuota(col);
        const map = ensureCol(col);
        const val = map.get(id);
        return {
          id,
          exists: Boolean(val),
          data: () => (val ? { ...val } : undefined)
        };
      },
      async set(data, opts) {
        maybeThrowQuota(col);
        writeCount += 1;
        if (writeCount > failQuotaAfterWrites) {
          const err = new Error('RESOURCE_EXHAUSTED: Quota exceeded.');
          err.code = 'resource-exhausted';
          throw err;
        }
        const map = ensureCol(col);
        if (opts?.merge && map.has(id)) {
          map.set(id, { ...map.get(id), ...data });
        } else {
          map.set(id, { ...data });
        }
      },
      async update(data) {
        return this.set(data, { merge: true });
      },
      async delete() {
        maybeThrowQuota(col);
        ensureCol(col).delete(id);
      }
    };
  }

  function makeCollectionRef(col) {
    return {
      doc(id) {
        return makeDocRef(col, id);
      },
      async get() {
        maybeThrowQuota(col);
        const map = ensureCol(col);
        const docs = [...map.entries()].map(([id, data]) => ({
          id,
          data: () => ({ ...data })
        }));
        return { docs };
      },
      where(field, op, value) {
        return {
          async get() {
            maybeThrowQuota(col);
            const map = ensureCol(col);
            const docs = [...map.entries()]
              .filter(([, data]) => (op === '==' ? data[field] === value : false))
              .map(([id, data]) => ({
                id,
                data: () => ({ ...data })
              }));
            return { docs };
          },
          count() {
            return {
              async get() {
                maybeThrowQuota(col);
                const map = ensureCol(col);
                const cnt = [...map.values()].filter((data) => (op === '==' ? data[field] === value : false)).length;
                return { data: () => ({ count: cnt }) };
              }
            };
          }
        };
      }
    };
  }

  return {
    _store: store,
    collection: makeCollectionRef,
    async runTransaction(fn) {
      const staged = [];
      const tx = {
        async get(ref) { return ref.get(); },
        set(ref, data, opts) { staged.push(() => ref.set(data, opts)); },
        delete(ref) { staged.push(() => ref.delete()); }
      };
      const result = await fn(tx);
      for (const op of staged) await op();
      return result;
    },
    batch() {
      const ops = [];
      return {
        set(ref, data, opts) { ops.push({ ref, data, opts }); },
        async commit() {
          for (const op of ops) await op.ref.set(op.data, op.opts);
        }
      };
    }
  };
}

test('isQuotaExhaustedError accurately identifies gRPC 8, 429, resource-exhausted and ignores unrelated errors', () => {
  assert.equal(isQuotaExhaustedError({ code: 8, message: 'Quota exceeded.' }), true);
  assert.equal(isQuotaExhaustedError({ code: 'resource-exhausted' }), true);
  assert.equal(isQuotaExhaustedError({ status: 429 }), true);
  assert.equal(isQuotaExhaustedError(new Error('HTTP 429 RESOURCE_EXHAUSTED')), true);
  assert.equal(isQuotaExhaustedError({ code: 'permission-denied', message: 'Missing permissions' }), false);
  assert.equal(isQuotaExhaustedError(new Error('Network offline')), false);
});

test('failover/status detects exhausted primary and ready backup, including pending sync count', async () => {
  resetFailoverStatusCache();
  const primaryDb = createInMemoryDb({}, { failQuotaOnCollections: new Set(['clinic_config']) });
  const backupDb = createInMemoryDb({
    clinic_config: { settings: { clinicSettings: { doctorName: 'Dr Barman' } } },
    appointments: {
      'BHH-2026-10001': { id: 'BHH-2026-10001', _failoverPendingSync: true },
      'BHH-2026-10002': { id: 'BHH-2026-10002', _failoverPendingSync: false }
    }
  });

  const reqPublic = { method: 'GET', query: { action: 'status', public: '1', force: '1' }, headers: {} };
  const resPublic = createMockRes();
  await handleFailoverRequest(reqPublic, resPublic, { primaryDb, backupDb, backupConfigured: true });
  assert.equal(resPublic.statusCode, 200);
  assert.equal(resPublic.body.primaryQuotaExhausted, true);
  assert.equal(resPublic.body.backupReady, true);
  assert.equal(resPublic.body.pendingCount, undefined);

  const reqDoctor = {
    method: 'GET',
    query: { action: 'status', force: '1' },
    headers: { authorization: 'Bearer tok' }
  };
  const resDoctor = createMockRes();
  await handleFailoverRequest(reqDoctor, resDoctor, {
    primaryDb,
    backupDb,
    backupConfigured: true,
    verifyBearerToken: async () => ({ email: 'dr.barmanhomeohall@gmail.com' }),
    isAuthorizedDoctorEmail: () => true
  });
  assert.equal(resDoctor.statusCode, 200);
  assert.equal(resDoctor.body.pendingCount, 1);
  assert.equal(resDoctor.body.primaryStatus, 'quota_exhausted');
});

test('failover/register atomically books slot, rejects duplicates, and marks _failoverPendingSync', async () => {
  const backupDb = createInMemoryDb({
    clinic_config: { settings: { clinicSettings: { doctorName: 'Dr Barman' } } }
  });

  const req1 = {
    method: 'POST',
    query: { action: 'register' },
    headers: {},
    body: {
      patientName: 'Asha Das',
      patientPhone: '9876543210',
      date: '2026-12-28',
      timeSlot: '10:00 AM'
    }
  };
  const res1 = createMockRes();
  await handleFailoverRequest(req1, res1, { backupDb, backupConfigured: true });
  assert.equal(res1.statusCode, 200);
  assert.equal(res1.body.ok, true);
  assert.equal(res1.body.source, 'backup');
  assert.match(res1.body.bookingId, /^BHH-1226-\d{5}$/);
  assert.equal(backupDb._store.get('appointments').get(res1.body.bookingId)._failoverPendingSync, true);

  // Duplicate slot rejected with 409
  const res2 = createMockRes();
  await handleFailoverRequest(req1, res2, { backupDb, backupConfigured: true });
  assert.equal(res2.statusCode, 409);
});

test('failover/prescription saves Rx and shared_prescriptions snapshot in backup DB (doctor-only)', async () => {
  const backupDb = createInMemoryDb({
    appointments: {
      'BHH-2026-20001': { id: 'BHH-2026-20001', patientName: 'Ramen Roy', status: 'Confirmed' }
    }
  });

  const unauthRes = createMockRes();
  await handleFailoverRequest(
    { method: 'POST', query: { action: 'prescription' }, headers: {}, body: { appointmentId: 'BHH-2026-20001' } },
    unauthRes,
    { backupDb, backupConfigured: true }
  );
  assert.equal(unauthRes.statusCode, 401);

  const req = {
    method: 'POST',
    query: { action: 'prescription' },
    headers: { authorization: 'Bearer doc-tok' },
    body: {
      appointmentId: 'BHH-2026-20001',
      updates: { status: 'Completed', consultation: { remedy: 'Arnica 200' } },
      sharedPrescription: { patientName: 'Ramen Roy', remedy: 'Arnica 200' }
    }
  };
  const res = createMockRes();
  await handleFailoverRequest(req, res, {
    backupDb,
    backupConfigured: true,
    verifyBearerToken: async () => ({ email: 'dr.barmanhomeohall@gmail.com' }),
    isAuthorizedDoctorEmail: () => true
  });
  assert.equal(res.statusCode, 200);
  assert.ok(res.body.rxShareToken.length >= 12);
  assert.equal(backupDb._store.get('appointments').get('BHH-2026-20001')._failoverPendingSync, true);
  assert.equal(backupDb._store.get('shared_prescriptions').get(res.body.rxShareToken)._failoverPendingSync, true);

  // Public shared-rx lookup works
  const rxRes = createMockRes();
  await handleFailoverRequest(
    { method: 'POST', query: { action: 'shared-rx' }, headers: {}, body: { token: res.body.rxShareToken } },
    rxRes,
    { backupDb, backupConfigured: true }
  );
  assert.equal(rxRes.statusCode, 200);
  assert.equal(rxRes.body.data.remedy, 'Arnica 200');
});

test('failover/migrate supports dryRun, conflict-safe merge, slot union, and clears pending flags', async () => {
  const primaryDb = createInMemoryDb({
    booked_slots: {
      '2026-12-28': { date: '2026-12-28', slots: ['09:00 AM'] }
    },
    appointments: {
      'BHH-2026-30001': { id: 'BHH-2026-30001', patientName: 'Newer Primary', updatedAt: '2026-12-27T12:00:00.000Z' }
    }
  });
  const backupDb = createInMemoryDb({
    booked_slots: {
      '2026-12-28': { date: '2026-12-28', slots: ['10:00 AM'], _failoverPendingSync: true }
    },
    appointments: {
      'BHH-2026-30001': { id: 'BHH-2026-30001', patientName: 'Older Backup', _failoverPendingSync: true, _failoverUpdatedAt: '2026-12-27T08:00:00.000Z' },
      'BHH-2026-30002': { id: 'BHH-2026-30002', patientName: 'New Backup Booking', _failoverPendingSync: true, _failoverUpdatedAt: '2026-12-27T10:00:00.000Z' }
    }
  });
  const deps = {
    primaryDb,
    backupDb,
    backupConfigured: true,
    verifyBearerToken: async () => ({ email: 'dr.barmanhomeohall@gmail.com' }),
    isAuthorizedDoctorEmail: () => true
  };

  // Dry run does not mutate primary
  const dryRes = createMockRes();
  await handleFailoverRequest(
    { method: 'POST', query: { action: 'migrate' }, headers: { authorization: 'Bearer doc' }, body: { direction: 'backup-to-primary', dryRun: true } },
    dryRes,
    deps
  );
  assert.equal(dryRes.statusCode, 200);
  assert.equal(dryRes.body.summary.toCreate, 1);
  assert.equal(dryRes.body.summary.toUpdate, 1); // booked_slots union
  assert.equal(dryRes.body.summary.skippedNewer, 1);
  assert.equal(primaryDb._store.get('appointments').has('BHH-2026-30002'), false);

  // Execute migration
  const runRes = createMockRes();
  await handleFailoverRequest(
    { method: 'POST', query: { action: 'migrate' }, headers: { authorization: 'Bearer doc' }, body: { direction: 'backup-to-primary', dryRun: false } },
    runRes,
    deps
  );
  assert.equal(runRes.statusCode, 200);
  assert.equal(runRes.body.ok, true);
  assert.equal(primaryDb._store.get('appointments').get('BHH-2026-30001').patientName, 'Newer Primary');
  assert.equal(primaryDb._store.get('appointments').get('BHH-2026-30002').patientName, 'New Backup Booking');
  assert.equal(primaryDb._store.get('appointments').get('BHH-2026-30002')._failoverPendingSync, undefined);
  assert.deepEqual(primaryDb._store.get('booked_slots').get('2026-12-28').slots, ['09:00 AM', '10:00 AM']);
  assert.equal(backupDb._store.get('appointments').get('BHH-2026-30002')._failoverPendingSync, false);
});

test('failover/appointment-update lets doctor & attendance modify appointments, enforces staff allowlist, and swaps slots', async () => {
  const backupDb = createInMemoryDb({
    booked_slots: {
      '2026-12-28': { date: '2026-12-28', slots: ['09:00 AM'] },
      '2026-12-29': { date: '2026-12-29', slots: [] }
    },
    appointments: {
      'BHH-2026-40001': {
        id: 'BHH-2026-40001',
        patientName: 'Maya Das',
        patientPhone: '9876543210',
        date: '2026-12-28',
        timeSlot: '09:00 AM',
        status: 'Confirmed'
      }
    }
  });

  // Attendance staff blocked from modifying doctor-only clinical fields
  const staffBlockedRes = createMockRes();
  await handleFailoverRequest(
    {
      method: 'POST',
      query: { action: 'appointment-update' },
      headers: { authorization: 'Bearer staff-tok' },
      body: { appointmentId: 'BHH-2026-40001', updates: { consultation: { remedy: 'Arnica' } } }
    },
    staffBlockedRes,
    {
      backupDb,
      backupConfigured: true,
      verifyBearerToken: async () => ({ email: 'desk@example.com' }),
      isAuthorizedDoctorEmail: () => false,
      isAuthorizedForPortal: async () => true
    }
  );
  assert.equal(staffBlockedRes.statusCode, 403);

  // Attendance staff CAN reschedule & mark arrived with atomic slot swap
  const staffOkRes = createMockRes();
  await handleFailoverRequest(
    {
      method: 'POST',
      query: { action: 'appointment-update' },
      headers: { authorization: 'Bearer staff-tok' },
      body: {
        appointmentId: 'BHH-2026-40001',
        updates: { date: '2026-12-29', timeSlot: '11:00 AM', status: 'In-Waiting', notes: 'Called to shift' }
      }
    },
    staffOkRes,
    {
      backupDb,
      backupConfigured: true,
      verifyBearerToken: async () => ({ email: 'desk@example.com' }),
      isAuthorizedDoctorEmail: () => false,
      isAuthorizedForPortal: async () => true
    }
  );
  assert.equal(staffOkRes.statusCode, 200);
  assert.equal(staffOkRes.body.appointment.date, '2026-12-29');
  assert.equal(staffOkRes.body.appointment.timeSlot, '11:00 AM');
  assert.equal(backupDb._store.get('appointments').get('BHH-2026-40001')._failoverPendingSync, true);
  assert.deepEqual(backupDb._store.get('booked_slots').get('2026-12-28').slots, []);
  assert.deepEqual(backupDb._store.get('booked_slots').get('2026-12-29').slots, ['11:00 AM']);
});

test('failover/appointment-delete is doctor-only, deletes appointment + booking_ids + shared Rx, and frees slot', async () => {
  const backupDb = createInMemoryDb({
    booked_slots: {
      '2026-12-28': { date: '2026-12-28', slots: ['09:00 AM', '10:00 AM'] }
    },
    booking_ids: {
      'BHH-1226-50001': { createdAt: '2026-12-27T01:00:00.000Z' }
    },
    shared_prescriptions: {
      'abc123def45678': { appointmentId: 'BHH-1226-50001' }
    },
    appointments: {
      'BHH-1226-50001': {
        id: 'BHH-1226-50001',
        date: '2026-12-28',
        timeSlot: '09:00 AM',
        rxShareToken: 'abc123def45678'
      }
    }
  });

  // Non-doctor staff is rejected with 403
  const staffRes = createMockRes();
  await handleFailoverRequest(
    {
      method: 'POST',
      query: { action: 'appointment-delete' },
      headers: { authorization: 'Bearer staff-tok' },
      body: { appointmentId: 'BHH-1226-50001' }
    },
    staffRes,
    {
      backupDb,
      backupConfigured: true,
      verifyBearerToken: async () => ({ email: 'desk@example.com' }),
      isAuthorizedDoctorEmail: () => false,
      isAuthorizedForPortal: async () => true
    }
  );
  assert.equal(staffRes.statusCode, 403);
  assert.equal(backupDb._store.get('appointments').has('BHH-1226-50001'), true);

  // Doctor deletes permanently and frees the slot
  const docRes = createMockRes();
  await handleFailoverRequest(
    {
      method: 'POST',
      query: { action: 'appointment-delete' },
      headers: { authorization: 'Bearer doc-tok' },
      body: { appointmentId: 'BHH-1226-50001' }
    },
    docRes,
    {
      backupDb,
      backupConfigured: true,
      verifyBearerToken: async () => ({ email: 'dr.barmanhomeohall@gmail.com' }),
      isAuthorizedDoctorEmail: () => true
    }
  );
  assert.equal(docRes.statusCode, 200);
  assert.equal(backupDb._store.get('appointments').has('BHH-1226-50001'), false);
  assert.equal(backupDb._store.get('booking_ids').has('BHH-1226-50001'), false);
  assert.equal(backupDb._store.get('shared_prescriptions').has('abc123def45678'), false);
  assert.deepEqual(backupDb._store.get('booked_slots').get('2026-12-28').slots, ['10:00 AM']);
});
