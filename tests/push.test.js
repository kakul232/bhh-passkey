import test from 'node:test';
import assert from 'node:assert/strict';
import { handlePushSend } from '../api/push/_lib/sendHandler.js';
import { handleProcessReminders } from '../api/push/_lib/processRemindersHandler.js';
import { parseSlotIstMs } from '../api/push/_lib/fcmClient.js';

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
    patient_push_subscriptions: { ...(initial.patient_push_subscriptions || {}) },
    staff_push_subscriptions: { ...(initial.staff_push_subscriptions || {}) },
    patient_feedbacks: { ...(initial.patient_feedbacks || {}) },
    patient_messages: { ...(initial.patient_messages || {}) }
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
        }
      };
    }
  };
}

test('push/send dispatches FCM webpush payload for valid subscription', async () => {
  const db = createMockDb({
    patient_push_subscriptions: {
      'BHH-2026-00010': {
        appointmentId: 'BHH-2026-00010',
        fcmToken: 'fcm-token-abc'
      }
    },
    appointments: {
      'BHH-2026-00010': {
        id: 'BHH-2026-00010',
        patientName: 'Test Patient',
        patientPhone: '9871229599',
        date: '2026-12-20',
        timeSlot: '10:00 AM',
        status: 'In Waiting'
      }
    }
  });

  let sentMessage = null;
  const messaging = {
    async send(msg) {
      sentMessage = msg;
      return 'projects/bhh/messages/123';
    }
  };

  const res = createMockRes();
  await handlePushSend(
    { method: 'POST', headers: {}, body: { bookingId: 'BHH-2026-00010', eventType: 'next_patient' } },
    res,
    { db, messaging }
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  assert.equal(sentMessage.token, 'fcm-token-abc');
  assert.match(sentMessage.webpush.notification.title, /You Are Next/);
});

test('push/send clears expired FCM token and skips gracefully', async () => {
  const db = createMockDb({
    patient_push_subscriptions: {
      'BHH-2026-00011': {
        appointmentId: 'BHH-2026-00011',
        fcmToken: 'stale-token'
      }
    },
    appointments: {
      'BHH-2026-00011': { id: 'BHH-2026-00011', status: 'Confirmed' }
    }
  });

  const messaging = {
    async send() {
      const err = new Error('Requested entity was not found.');
      err.code = 'messaging/registration-token-not-registered';
      throw err;
    }
  };

  const res = createMockRes();
  await handlePushSend(
    { method: 'POST', headers: {}, body: { bookingId: 'BHH-2026-00011', eventType: 'ask_to_ready' } },
    res,
    { db, messaging }
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.skipped, true);
  assert.equal(res.body.reason, 'token_expired');
  assert.equal(db.store.patient_push_subscriptions['BHH-2026-00011'].fcmToken, null);
});

test('push/process-reminders sends 2h and 1h reminders once each', async () => {
  process.env.PUSH_CRON_SECRET = 'push-secret-123';
  const slotMs = parseSlotIstMs('2026-12-20', '11:00 AM');
  const nowMs2h = slotMs - (110 * 60 * 1000); // 1h50m before slot
  const nowMs1h = slotMs - (50 * 60 * 1000);  // 50m before slot

  const db = createMockDb({
    patient_push_subscriptions: {
      'BHH-2026-00012': {
        appointmentId: 'BHH-2026-00012',
        patientName: 'Test Patient',
        patientPhone: '9871229599',
        date: '2026-12-20',
        timeSlot: '11:00 AM',
        fcmToken: 'fcm-token-xyz'
      }
    },
    appointments: {
      'BHH-2026-00012': {
        id: 'BHH-2026-00012',
        patientName: 'Test Patient',
        patientPhone: '9871229599',
        date: '2026-12-20',
        timeSlot: '11:00 AM',
        status: 'Confirmed'
      }
    }
  });

  const sentTitles = [];
  const messaging = {
    async send(msg) {
      sentTitles.push(msg.webpush.notification.title);
      return `msg-${sentTitles.length}`;
    }
  };

  const res2h = createMockRes();
  await handleProcessReminders(
    { method: 'POST', headers: { authorization: 'Bearer push-secret-123' } },
    res2h,
    { db, messaging, nowMs: nowMs2h }
  );
  assert.equal(res2h.statusCode, 200);
  assert.equal(res2h.body.sent, 1);
  assert.match(sentTitles[0], /2 Hours/);

  const res2hRepeat = createMockRes();
  await handleProcessReminders(
    { method: 'POST', headers: { authorization: 'Bearer push-secret-123' } },
    res2hRepeat,
    { db, messaging, nowMs: nowMs2h }
  );
  assert.equal(res2hRepeat.body.sent, 0);

  const res1h = createMockRes();
  await handleProcessReminders(
    { method: 'POST', headers: { authorization: 'Bearer push-secret-123' } },
    res1h,
    { db, messaging, nowMs: nowMs1h }
  );
  assert.equal(res1h.body.sent, 1);
  assert.match(sentTitles[1], /1 Hour/);
});

test('push/send fans out FCM notifications to doctor and attendance subscribers', async () => {
  const db = createMockDb({
    appointments: {
      'BHH-2026-00020': {
        id: 'BHH-2026-00020',
        patientName: 'Aarav Das',
        patientPhone: '9871229599',
        date: '2026-12-20',
        timeSlot: '10:30 AM',
        type: 'In-Clinic',
        chiefComplaint: 'Cold and cough'
      }
    },
    staff_push_subscriptions: {
      'doc-1': { role: 'doctor', fcmToken: 'doc-token-1' },
      'att-1': { role: 'attendance', fcmToken: 'att-token-1' },
      'att-stale': { role: 'attendance', fcmToken: 'att-stale-token' }
    }
  });

  const sent = [];
  const messaging = {
    async send(msg) {
      if (msg.token === 'att-stale-token') {
        const err = new Error('Not registered');
        err.code = 'messaging/registration-token-not-registered';
        throw err;
      }
      sent.push({ token: msg.token, title: msg.webpush.notification.title });
      return `ok-${sent.length}`;
    }
  };

  const docRes = createMockRes();
  await handlePushSend(
    { method: 'POST', headers: {}, body: { bookingId: 'BHH-2026-00020', eventType: 'booking_created', role: 'doctor' } },
    docRes,
    { db, messaging }
  );
  assert.equal(docRes.statusCode, 200);
  assert.equal(docRes.body.sent, 1);
  assert.match(sent[0].title, /Appointment #BHH-2026-00020/);

  const attRes = createMockRes();
  await handlePushSend(
    { method: 'POST', headers: {}, body: { bookingId: 'BHH-2026-00020', eventType: 'booking_created', role: 'attendance' } },
    attRes,
    { db, messaging }
  );
  assert.equal(attRes.statusCode, 200);
  assert.equal(attRes.body.sent, 1);
  assert.equal(attRes.body.skipped, 1);
  assert.equal(db.store.staff_push_subscriptions['att-stale'], undefined);
});

test('push/send notifies doctor via FCM when patient submits feedback', async () => {
  const db = createMockDb({
    appointments: {
      'BHH-2026-00030': { id: 'BHH-2026-00030', patientName: 'Riya Sen', patientPhone: '9871229599' }
    },
    patient_feedbacks: {
      'BHH-2026-00030': {
        appointmentId: 'BHH-2026-00030',
        name: 'Riya Sen',
        rating: 5,
        condition: 'Allergy',
        review: 'Very calm and attentive doctor!'
      }
    },
    staff_push_subscriptions: {
      'doc-1': { role: 'doctor', fcmToken: 'doc-token-fb' }
    }
  });

  let captured = null;
  const messaging = {
    async send(msg) {
      captured = msg;
      return 'ok-fb-1';
    }
  };

  const res = createMockRes();
  await handlePushSend(
    { method: 'POST', headers: {}, body: { bookingId: 'BHH-2026-00030', eventType: 'feedback_submitted', role: 'doctor' } },
    res,
    { db, messaging }
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.sent, 1);
  assert.equal(captured.webpush.notification.title, 'New Review (5/5★) — Riya Sen (#BHH-2026-00030)');
  assert.match(captured.webpush.notification.body, /Very calm and attentive doctor!/);
});

test('push/send notifies doctor via FCM when patient sends a message', async () => {
  const db = createMockDb({
    appointments: {
      'BHH-2026-00040': { id: 'BHH-2026-00040', patientName: 'Amit Roy', patientPhone: '9871229599' }
    },
    patient_messages: {
      'msg-1': {
        id: 'msg-1',
        appointmentId: 'BHH-2026-00040',
        patientName: 'Amit Roy',
        feelingStatus: 'feeling_better',
        message: 'Thank you doctor, the fever is gone today.'
      }
    },
    staff_push_subscriptions: {
      'doc-1': { role: 'doctor', fcmToken: 'doc-token-msg' }
    }
  });

  let captured = null;
  const messaging = {
    async send(msg) {
      captured = msg;
      return 'ok-msg-1';
    }
  };

  const res = createMockRes();
  await handlePushSend(
    {
      method: 'POST',
      headers: {},
      body: { bookingId: 'BHH-2026-00040', eventType: 'patient_message', role: 'doctor', messageId: 'msg-1' }
    },
    res,
    { db, messaging }
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.sent, 1);
  assert.equal(captured.webpush.notification.title, 'New Patient Message — Amit Roy (#BHH-2026-00040)');
  assert.match(captured.webpush.notification.body, /feeling better/i);
  assert.match(captured.webpush.notification.body, /fever is gone/);
});
