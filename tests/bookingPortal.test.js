import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  handleBookingLookup,
  handleBookingCancel,
  handleBookingReschedule,
  handleBookingOtpSend,
  handleBookingOtpVerify,
  verifyPatientSession
} from '../api/booking/_lib/bookingHandlers.js';

const TEST_APP_SECRET = 'test-whatsapp-app-secret-0123456789abcdef';
let savedAppSecret;

beforeEach(() => {
  savedAppSecret = process.env.WHATSAPP_CRON_SECRET;
  process.env.WHATSAPP_CRON_SECRET = TEST_APP_SECRET;
});

afterEach(() => {
  if (savedAppSecret === undefined) delete process.env.WHATSAPP_CRON_SECRET;
  else process.env.WHATSAPP_CRON_SECRET = savedAppSecret;
});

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
    staff_push_subscriptions: { ...(initial.staff_push_subscriptions || {}) },
    patient_otps: { ...(initial.patient_otps || {}) },
    whatsapp_logs: { ...(initial.whatsapp_logs || {}) }
  };

  let logSeq = 0;

  return {
    store,
    collection(name) {
      return {
        async add(data) {
          logSeq += 1;
          const id = `log-${logSeq}`;
          store[name] = store[name] || {};
          store[name][id] = { ...data };
          return { id };
        },
        doc(id) {
          return {
            async get() {
              const data = store[name]?.[id];
              return { exists: Boolean(data), id, data: () => data };
            },
            async update(patch) {
              store[name] = store[name] || {};
              store[name][id] = { ...(store[name][id] || {}), ...patch };
            },
            async set(data, opts) {
              store[name] = store[name] || {};
              store[name][id] = opts?.merge ? { ...(store[name][id] || {}), ...data } : { ...data };
            },
            async delete() {
              if (store[name]) delete store[name][id];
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

test('booking/otp-send & otp-verify authenticate via bhh_otp, enforce cooldown/lockout, and enable cancel/reschedule', async () => {
  const prevPhoneId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const prevToken = process.env.WHATSAPP_ACCESS_TOKEN;
  const prevTemplates = process.env.WHATSAPP_TEMPLATES;
  process.env.WHATSAPP_TEMPLATES = JSON.stringify([
    { type: 'otp', template: 'bhh_otp', lang: 'en_US' }
  ]);
  const prevCopyBtn = process.env.WHATSAPP_OTP_HAS_COPY_BUTTON;
  process.env.WHATSAPP_PHONE_NUMBER_ID = '123456';
  process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
  process.env.WHATSAPP_OTP_HAS_COPY_BUTTON = 'true';

  try {
    const sentPayloads = [];
    const fetchImpl = async (_url, opts) => {
      sentPayloads.push(JSON.parse(opts.body));
      return {
        ok: true,
        status: 200,
        async json() { return { messages: [{ id: 'wamid.otp123' }] }; }
      };
    };

    const db = createMockDb({
      appointments: {
        'BHH-1226-10001': {
          id: 'BHH-1226-10001',
          patientName: 'Ananya Roy',
          patientPhone: '9876543210',
          date: '2026-12-25',
          timeSlot: '10:00 AM',
          status: 'Confirmed'
        },
        'BHH-1226-10002': {
          id: 'BHH-1226-10002',
          patientName: 'Ananya Roy',
          patientPhone: '+919876543210',
          date: '2026-12-12',
          timeSlot: '05:00 PM',
          status: 'Completed'
        }
      },
      booked_slots: {
        '2026-12-25': { date: '2026-12-25', slots: ['10:00 AM'] }
      }
    });

    const t0 = Date.parse('2026-12-22T12:00:00.000Z');

    // No bookings -> 404 without calling Meta API
    const noBookingRes = createMockRes();
    await handleBookingOtpSend(
      { method: 'POST', headers: {}, body: { phone: '9111111111' } },
      noBookingRes,
      { db, fetchImpl, nowMs: t0, otpCode: '123456' }
    );
    assert.equal(noBookingRes.statusCode, 404);
    assert.equal(sentPayloads.length, 0);

    // Valid send
    const sendRes = createMockRes();
    await handleBookingOtpSend(
      { method: 'POST', headers: {}, body: { phone: '9876543210' } },
      sendRes,
      { db, fetchImpl, nowMs: t0, otpCode: '482910' }
    );
    assert.equal(sendRes.statusCode, 200);
    assert.equal(sendRes.body.success, true);
    assert.equal(sentPayloads.length, 1);
    assert.equal(sentPayloads[0].template.name, 'bhh_otp');
    assert.equal(sentPayloads[0].to, '919876543210');
    assert.notEqual(db.store.patient_otps['9876543210'].otpHash, '482910');

    // Resend within 45s cooldown -> 429
    const cooldownRes = createMockRes();
    await handleBookingOtpSend(
      { method: 'POST', headers: {}, body: { phone: '9876543210' } },
      cooldownRes,
      { db, fetchImpl, nowMs: t0 + 10_000, otpCode: '654321' }
    );
    assert.equal(cooldownRes.statusCode, 429);

    // Wrong OTP -> 403
    const wrongRes = createMockRes();
    await handleBookingOtpVerify(
      { method: 'POST', headers: {}, body: { phone: '9876543210', otp: '000000' } },
      wrongRes,
      { db, nowMs: t0 + 20_000 }
    );
    assert.equal(wrongRes.statusCode, 403);

    // Valid OTP -> 200, deletes OTP, returns all bookings + working sessionToken
    const okRes = createMockRes();
    await handleBookingOtpVerify(
      { method: 'POST', headers: {}, body: { phone: '9876543210', otp: '482910' } },
      okRes,
      { db, nowMs: t0 + 30_000 }
    );
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.body.success, true);
    assert.equal(okRes.body.appointments.length, 2);
    assert.equal(db.store.patient_otps['9876543210'], undefined);

    // Session token from OTP works with cancel endpoint
    const cancelRes = createMockRes();
    await handleBookingCancel(
      { method: 'POST', headers: {}, body: { sessionToken: okRes.body.sessionToken, bookingId: 'BHH-1226-10001' } },
      cancelRes,
      { db, messaging: null, nowMs: t0 + 35_000 }
    );
    assert.equal(cancelRes.statusCode, 200);
    assert.equal(cancelRes.body.appointment.status, 'Cancelled');
    assert.deepEqual(db.store.booked_slots['2026-12-25'].slots, []);
  } finally {
    process.env.WHATSAPP_PHONE_NUMBER_ID = prevPhoneId;
    process.env.WHATSAPP_ACCESS_TOKEN = prevToken;
    if (prevTemplates === undefined) delete process.env.WHATSAPP_TEMPLATES;
    else process.env.WHATSAPP_TEMPLATES = prevTemplates;
    process.env.WHATSAPP_OTP_HAS_COPY_BUTTON = prevCopyBtn;
  }
});

test('booking session and OTP handlers fail closed when WHATSAPP_CRON_SECRET is missing or too short', async () => {
  const db = createMockDb({
    appointments: {
      'BHH-1226-20001': {
        id: 'BHH-1226-20001',
        patientName: 'Test User',
        patientPhone: '9876543210',
        date: '2026-12-25',
        timeSlot: '10:00 AM',
        status: 'Confirmed'
      }
    }
  });

  for (const badSecret of [undefined, '', 'short-secret']) {
    if (badSecret === undefined) delete process.env.WHATSAPP_CRON_SECRET;
    else process.env.WHATSAPP_CRON_SECRET = badSecret;

    const lookupRes = createMockRes();
    await handleBookingLookup(
      { method: 'POST', headers: {}, body: { bookingId: 'BHH-1226-20001', phoneOrEmail: '9876543210' } },
      lookupRes,
      { db }
    );
    assert.equal(lookupRes.statusCode, 500);

    const otpRes = createMockRes();
    await handleBookingOtpSend(
      { method: 'POST', headers: {}, body: { phone: '9876543210' } },
      otpRes,
      { db, fetchImpl: async () => { throw new Error('Should not call Meta'); } }
    );
    assert.equal(otpRes.statusCode, 500);

    assert.throws(() => verifyPatientSession('abc.def'));
  }
});
