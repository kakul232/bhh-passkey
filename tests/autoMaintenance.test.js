import test from 'node:test';
import assert from 'node:assert/strict';
import { handleAutoMaintenance } from '../api/booking/_lib/autoMaintenanceHandler.js';

function createMockRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(k, v) { this.headers[k] = v; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
    send(payload) { this.body = payload; return this; },
    end() { return this; }
  };
  return res;
}

function createMockDb(initial = {}) {
  const store = {
    clinic_config: { ...(initial.clinic_config || {}) },
    appointments: { ...(initial.appointments || {}) },
    booked_slots: { ...(initial.booked_slots || {}) },
    audit_logs: []
  };

  return {
    store,
    collection(name) {
      if (name === 'audit_logs') {
        return {
          async add(entry) {
            store.audit_logs.push(entry);
            return { id: `audit-${store.audit_logs.length}` };
          }
        };
      }
      if (name === 'appointments') {
        const makeDocRef = (id) => ({
          async get() {
            const data = store.appointments[id];
            return { exists: Boolean(data), id, data: () => data };
          },
          async update(patch) {
            store.appointments[id] = { ...(store.appointments[id] || {}), ...patch };
          },
          async delete() {
            delete store.appointments[id];
          }
        });
        return {
          doc: makeDocRef,
          where(field, op, value) {
            const filters = [{ field, op, value }];
            const q = {
              where(f2, o2, v2) { filters.push({ field: f2, op: o2, value: v2 }); return q; },
              async get() {
                const docs = Object.entries(store.appointments)
                  .filter(([, apt]) => filters.every(({ field: f, op: o, value: v }) => {
                    if (o === '==') return apt[f] === v;
                    if (o === '<=') return typeof apt[f] === 'string' && apt[f] <= v;
                    return false;
                  }))
                  .map(([id, apt]) => ({ id, ref: makeDocRef(id), data: () => apt }));
                return { docs };
              }
            };
            return q;
          }
        };
      }
      return {
        doc(id) {
          return {
            async get() {
              const data = store[name]?.[id];
              return { exists: Boolean(data), id, data: () => data };
            },
            async set(data, opts) {
              store[name] = store[name] || {};
              store[name][id] = opts?.merge
                ? { ...(store[name][id] || {}), ...data }
                : { ...data };
            },
            async update(data) {
              store[name] = store[name] || {};
              store[name][id] = { ...(store[name][id] || {}), ...data };
            }
          };
        }
      };
    }
  };
}

test('auto-maintenance enforces cron bearer secret', async () => {
  const prev = process.env.WHATSAPP_CRON_SECRET;
  process.env.WHATSAPP_CRON_SECRET = 'test-cron-secret';
  try {
    const res = createMockRes();
    await handleAutoMaintenance({ method: 'POST', headers: {}, query: {} }, res, { db: createMockDb() });
    assert.equal(res.statusCode, 401);
  } finally {
    if (prev === undefined) delete process.env.WHATSAPP_CRON_SECRET;
    else process.env.WHATSAPP_CRON_SECRET = prev;
  }
});

test('auto-maintenance handles pre-slot release, midnight cancel, late-booking skip, and 48h bin purge', async () => {
  const prev = process.env.WHATSAPP_CRON_SECRET;
  process.env.WHATSAPP_CRON_SECRET = 'test-cron-secret';
  try {
    // 2026-12-30 10:05 AM IST = 04:35:00Z
    const now = new Date('2026-12-30T04:35:00.000Z');
    const db = createMockDb({
      clinic_config: {
        settings: {
          clinicSettings: {
            autoCancelNoShowEnabled: true,
            noShowGraceMinutes: '30m'
          }
        }
      },
      booked_slots: {
        '2026-12-30': { slots: ['10:30 AM', '10:20 AM'] },
        '2026-12-29': { slots: ['11:00 AM'] }
      },
      appointments: {
        // Eligible for pre-slot release: 10:30 AM slot, release at 10:00 AM IST, created yesterday
        'BHH-REL': {
          id: 'BHH-REL',
          patientName: 'Release Me',
          date: '2026-12-30',
          timeSlot: '10:30 AM',
          status: 'Confirmed',
          createdAt: '2026-12-29T08:00:00.000Z'
        },
        // Late same-day booking created at 10:02 AM IST (after 09:50 AM release window) -> skip
        'BHH-LATE': {
          id: 'BHH-LATE',
          patientName: 'Late Booking',
          date: '2026-12-30',
          timeSlot: '10:20 AM',
          status: 'Confirmed',
          createdAt: '2026-12-30T04:32:00.000Z'
        },
        // In-Waiting past date -> NEVER cancel
        'BHH-WAIT': {
          id: 'BHH-WAIT',
          patientName: 'Waiting Patient',
          date: '2026-12-29',
          timeSlot: '10:00 AM',
          status: 'Confirmed',
          subStatus: 'In-Waiting'
        },
        // Past date unarrived -> midnight cancel
        'BHH-PAST': {
          id: 'BHH-PAST',
          patientName: 'Missed Yesterday',
          date: '2026-12-29',
          timeSlot: '11:00 AM',
          status: 'Confirmed'
        },
        // Expired binned (>48h) -> purge
        'BHH-BIN-OLD': {
          id: 'BHH-BIN-OLD',
          patientName: 'Old Bin',
          date: '2026-12-25',
          timeSlot: '10:00 AM',
          status: 'Binned',
          binnedAt: '2026-12-27T04:00:00.000Z'
        },
        // Recent binned (<48h) -> keep
        'BHH-BIN-NEW': {
          id: 'BHH-BIN-NEW',
          patientName: 'Fresh Bin',
          date: '2026-12-29',
          timeSlot: '10:00 AM',
          status: 'Binned',
          binnedAt: '2026-12-30T00:00:00.000Z'
        }
      }
    });

    // Dry run first changes nothing
    const dryRes = createMockRes();
    await handleAutoMaintenance(
      { method: 'POST', headers: { authorization: 'Bearer test-cron-secret' }, query: { dryRun: 'true' }, body: {} },
      dryRes,
      { db, now }
    );
    assert.equal(dryRes.statusCode, 200);
    assert.equal(dryRes.body.dryRun, true);
    assert.deepEqual(dryRes.body.noShow.wouldRelease.map((r) => r.id), ['BHH-REL']);
    assert.deepEqual(dryRes.body.noShow.wouldCancel.map((r) => r.id), ['BHH-PAST']);
    assert.deepEqual(dryRes.body.purge.wouldPurge.map((r) => r.id), ['BHH-BIN-OLD']);
    assert.equal(db.store.appointments['BHH-BIN-OLD'].status, 'Binned');

    // Live run executes exact mutations
    const liveRes = createMockRes();
    await handleAutoMaintenance(
      { method: 'POST', headers: { authorization: 'Bearer test-cron-secret' }, query: {}, body: {} },
      liveRes,
      { db, now }
    );
    assert.equal(liveRes.statusCode, 200);
    assert.equal(liveRes.body.noShow.released, 1);
    assert.equal(liveRes.body.noShow.cancelled, 1);
    assert.equal(liveRes.body.purge.purged, 1);
    assert.equal(db.store.appointments['BHH-REL'].subStatus, 'Delayed-WalkIn');
    assert.equal(db.store.appointments['BHH-REL'].slotReleased, true);
    assert.equal(db.store.appointments['BHH-LATE'].slotReleased, undefined);
    assert.equal(db.store.appointments['BHH-WAIT'].status, 'Confirmed');
    assert.equal(db.store.appointments['BHH-PAST'].status, 'Cancelled');
    assert.equal(db.store.appointments['BHH-BIN-OLD'], undefined);
    assert.equal(db.store.appointments['BHH-BIN-NEW'].status, 'Binned');
    assert.deepEqual(db.store.booked_slots['2026-12-30'].slots, ['10:20 AM']);
    assert.deepEqual(db.store.booked_slots['2026-12-29'].slots, []);
  } finally {
    if (prev === undefined) delete process.env.WHATSAPP_CRON_SECRET;
    else process.env.WHATSAPP_CRON_SECRET = prev;
  }
});

test('auto-maintenance skips no-show task when disabled in clinic settings', async () => {
  const prev = process.env.WHATSAPP_CRON_SECRET;
  process.env.WHATSAPP_CRON_SECRET = 'test-cron-secret';
  try {
    const db = createMockDb({
      clinic_config: { settings: { clinicSettings: { autoCancelNoShowEnabled: false } } }
    });
    const res = createMockRes();
    await handleAutoMaintenance(
      { method: 'POST', headers: { authorization: 'Bearer test-cron-secret' }, query: {}, body: {} },
      res,
      { db, now: new Date('2026-12-30T04:35:00.000Z') }
    );
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.noShow.skipped, true);
    assert.equal(res.body.noShow.reason, 'disabled_in_settings');
  } finally {
    if (prev === undefined) delete process.env.WHATSAPP_CRON_SECRET;
    else process.env.WHATSAPP_CRON_SECRET = prev;
  }
});

test('auto-maintenance job=slots creates rolling 8-day slots, respects Wed/Sat & dayWiseTimings, and prunes >14d keys', async () => {
  const prev = process.env.WHATSAPP_CRON_SECRET;
  process.env.WHATSAPP_CRON_SECRET = 'test-cron-secret';
  try {
    // 2026-12-30 (Wednesday) 00:05 AM IST = 2026-12-29T18:35:00Z
    const now = new Date('2026-12-29T18:35:00.000Z');
    const db = createMockDb({
      clinic_config: {
        settings: {
          dateWiseSlots: {
            '2026-12-10': ['10:00 AM'], // older than 14 days (cutoff 2026-12-16) -> prune
            '2026-12-30': ['10:00 AM', '10:20 AM'] // existing -> preserve
          }
        }
      }
    });

    // Dry run previews without mutating Firestore
    const dryRes = createMockRes();
    await handleAutoMaintenance(
      { method: 'POST', headers: { authorization: 'Bearer test-cron-secret' }, query: { job: 'slots', dryRun: 'true' }, body: {} },
      dryRes,
      { db, now }
    );
    assert.equal(dryRes.statusCode, 200);
    assert.equal(dryRes.body.slots.createdCount, 7); // 8-day window minus existing 2026-12-30
    assert.equal(dryRes.body.slots.prunedCount, 1);
    assert.deepEqual(dryRes.body.slots.wouldPrune, ['2026-12-10']);
    assert.equal(dryRes.body.slots.horizonEndIso, '2027-01-06');
    assert.ok(db.store.clinic_config.settings.dateWiseSlots['2026-12-10']);

    // Live run creates missing days, preserves 2026-12-30, prunes 2026-12-10
    const liveRes = createMockRes();
    await handleAutoMaintenance(
      { method: 'POST', headers: { authorization: 'Bearer test-cron-secret' }, query: { job: 'slots' }, body: {} },
      liveRes,
      { db, now }
    );
    assert.equal(liveRes.statusCode, 200);
    const saved = db.store.clinic_config.settings.dateWiseSlots;
    assert.equal(saved['2026-12-10'], undefined);
    assert.deepEqual(saved['2026-12-30'], ['10:00 AM', '10:20 AM']); // preserved
    assert.equal(saved['2026-12-31'].length, 19); // Thursday full day
    assert.equal(saved['2027-01-02'].length, 13); // Saturday 1st half only
    assert.equal(saved['2027-01-06'].length, 13); // Wednesday 1st half only

    // Repeat run is a clean no-op
    const repeatRes = createMockRes();
    await handleAutoMaintenance(
      { method: 'POST', headers: { authorization: 'Bearer test-cron-secret' }, query: { job: 'slots' }, body: {} },
      repeatRes,
      { db, now }
    );
    assert.equal(repeatRes.body.slots.createdCount, 0);
    assert.equal(repeatRes.body.slots.prunedCount, 0);
  } finally {
    if (prev === undefined) delete process.env.WHATSAPP_CRON_SECRET;
    else process.env.WHATSAPP_CRON_SECRET = prev;
  }
});
