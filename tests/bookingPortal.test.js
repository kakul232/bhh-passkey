import test from 'node:test';
import assert from 'node:assert/strict';
import {
  handleBookingLookup,
  handleBookingCancel,
  handleBookingReschedule
} from '../api/booking/_lib/bookingHandlers.js';

function createMockRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(k, v) { this.headers[k] = v; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
    end() { return this; }
  };
}

function createMockDb(initial = {}) {
  const store = {
    appointments: { ...(initial.appointments || {}) },
    booked_slots: { ...(initial.booked_slots || {}) },
    staff_push_subscriptions: { ...(initial.staff_push_subscriptions || {}) }
  };

  return {
    store,
    collection(name) {
      return {
        doc(id) {
          return {
            async get() {
              const data = store[name]?.[id];
              return { exists: Boolean(data), id, data: () => data };
            },
            async update(patch) {
              store[name][id] = { ...(store[name][id] || {}), ...patch };
            },
            async set(data, opts) {
              store[name] = store[name] || {};
              store[name][id] = opts?.merge ? { ...(store[name][id] || {}), ...data } : { ...data };
            }
          };
        },
        where(field, op, value) {
          return {
            limit() { return this; },
            async get() {
              const docs = Object.entries(store[name] || {})
                .filter(([, item]) => op === '==' && item[field] === value)
                .map(([id, item]) => ({
                  id,
                  data: () => item,
                  ref: {
                    async update(patch) {
                      store[name][id] = { ...store[name][id], ...patch };
                    },
                    async delete() {
                      delete store[name][id];
                    }
                  }
                }));
              return { docs };
            }
          };
        },
        limit() {
          return {
            async get() {
              const docs = Object.entries(store[name] || {}).map(([id, item]) => ({
                id,
                data: () => item,
                ref: {
                  async delete() { delete store[name][id]; }
                }
              }));
              return { docs };
            }
          };
        }
      };
    }
  };
}

test('booking/lookup verifies Booking ID + phone, returns all matching visits, excludes Binned', async () => {
  const db = createMockDb({
    appointments: {
      'BHH-1226-00001': {
        id: 'BHH-1226-00001',
        patientName: 'Rina Das',
        patientPhone: '9871229599',
        date: '2026-12-22',
        timeSlot: '10:00 AM',
        status: 'Confirmed'
      },
      'BHH-1226-00002': {
        id: 'BHH-1226-00002',
        patientName: 'Rina Das',
        patientPhone: '+919871229599',
        date: '2026-12-10',
        timeSlot: '11:00 AM',
        status: 'Cancelled',
        cancellationReason: 'Travel'
      },
      'BHH-1226-00003': {
        id: 'BHH-1226-00003',
        patientName: 'Rina Das',
        patientPhone: '9871229599',
        date: '2026-12-01',
        timeSlot: '09:00 AM',
        status: 'Binned'
      },
      'BHH-1226-99999': {
        id: 'BHH-1226-99999',
        patientName: 'Other Patient',
        patientPhone: '9000000000',
        date: '2026-12-22',
        timeSlot: '12:00 PM',
        status: 'Confirmed'
      }
    }
  });

  const badRes = createMockRes();
  await handleBookingLookup(
    { method: 'POST', headers: {}, body: { bookingId: 'BHH-1226-00001', phoneOrEmail: '9111111111' } },
    badRes,
    { db }
  );
  assert.equal(badRes.statusCode, 403);

  const okRes = createMockRes();
  await handleBookingLookup(
    { method: 'POST', headers: {}, body: { bookingId: 'BHH-1226-00001', phoneOrEmail: '9871229599' } },
    okRes,
    { db }
  );
  assert.equal(okRes.statusCode, 200);
  assert.equal(okRes.body.success, true);
  assert.ok(okRes.body.sessionToken);
  assert.equal(okRes.body.appointments.length, 2);
  assert.deepEqual(okRes.body.appointments.map((a) => a.id), ['BHH-1226-00001', 'BHH-1226-00002']);
});

test('booking/reschedule and booking/cancel enforce session ownership and update booked_slots', async () => {
  const db = createMockDb({
    appointments: {
      'BHH-1226-00010': {
        id: 'BHH-1226-00010',
        patientName: 'Rina Das',
        patientPhone: '9871229599',
        date: '2026-12-22',
        timeSlot: '10:00 AM',
        status: 'Confirmed'
      },
      'BHH-1226-00099': {
        id: 'BHH-1226-00099',
        patientName: 'Someone Else',
        patientPhone: '9999999999',
        date: '2026-12-22',
        timeSlot: '11:00 AM',
        status: 'Confirmed'
      }
    },
    booked_slots: {
      '2026-12-22': { date: '2026-12-22', slots: ['10:00 AM', '11:00 AM'] },
      '2026-12-23': { date: '2026-12-23', slots: ['04:00 PM'] }
    }
  });

  const loginRes = createMockRes();
  await handleBookingLookup(
    { method: 'POST', headers: {}, body: { bookingId: 'BHH-1226-00010', phoneOrEmail: '9871229599' } },
    loginRes,
    { db }
  );
  const token = loginRes.body.sessionToken;

  // Reject modifying another patient's appointment
  const forbiddenRes = createMockRes();
  await handleBookingCancel(
    { method: 'POST', headers: {}, body: { sessionToken: token, bookingId: 'BHH-1226-00099' } },
    forbiddenRes,
    { db, messaging: null }
  );
  assert.equal(forbiddenRes.statusCode, 403);

  // Reject already-booked target slot
  const conflictRes = createMockRes();
  await handleBookingReschedule(
    {
      method: 'POST',
      headers: {},
      body: { sessionToken: token, bookingId: 'BHH-1226-00010', newDate: '2026-12-23', newTimeSlot: '04:00 PM' }
    },
    conflictRes,
    { db, messaging: null }
  );
  assert.equal(conflictRes.statusCode, 409);

  // Move to open slot
  const moveRes = createMockRes();
  await handleBookingReschedule(
    {
      method: 'POST',
      headers: {},
      body: { sessionToken: token, bookingId: 'BHH-1226-00010', newDate: '2026-12-23', newTimeSlot: '05:00 PM' }
    },
    moveRes,
    { db, messaging: null }
  );
  assert.equal(moveRes.statusCode, 200);
  assert.equal(moveRes.body.appointment.date, '2026-12-23');
  assert.equal(moveRes.body.appointment.timeSlot, '05:00 PM');
  assert.deepEqual(moveRes.body.appointment.previousSlot, { date: '2026-12-22', timeSlot: '10:00 AM' });
  assert.deepEqual(db.store.booked_slots['2026-12-22'].slots, ['11:00 AM']);
  assert.deepEqual(db.store.booked_slots['2026-12-23'].slots, ['04:00 PM', '05:00 PM']);

  // Cancel and verify slot is freed
  const cancelRes = createMockRes();
  await handleBookingCancel(
    { method: 'POST', headers: {}, body: { sessionToken: token, bookingId: 'BHH-1226-00010' } },
    cancelRes,
    { db, messaging: null }
  );
  assert.equal(cancelRes.statusCode, 200);
  assert.equal(cancelRes.body.appointment.status, 'Cancelled');
  assert.deepEqual(db.store.booked_slots['2026-12-23'].slots, ['04:00 PM']);
});
