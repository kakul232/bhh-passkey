import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import {
  buildAutoTemplateComponents,
  clearMetaTemplateCache,
  detectAutoOptOutKeyword,
  formatClinicDate,
  formatClinicDateTime,
  formatClinicTime,
  getCachedMetaTemplateSchemaWithMeta,
  inspectTemplateSchema,
  normalizeWhatsAppPhone,
  resolveTemplateLogText,
  resolveTemplateTargets,
  sanitizeTemplateParam,
  sendTemplateMessageWithAutoParams,
  suggestTemplateParamMap,
  TEMPLATE_CACHE_COLLECTION,
  TEMPLATE_CACHE_TTL_MS,
  toOutboundLogDocId,
  upsertWhatsAppStatusLog,
  writeWhatsAppLog
} from '../api/whatsapp/_lib/metaClient.js';
import {
  buildFollowupBucketMeta,
  handleProcessFollowupReminders,
  normalizeFollowupReminderDays
} from '../api/whatsapp/_lib/followupRemindersHandler.js';
import { handleBookingConfirmation } from '../api/whatsapp/_lib/bookingConfirmationHandler.js';
import { handleFeedbackRequest } from '../api/whatsapp/_lib/feedbackRequestHandler.js';
import { handleProcessFeedbackQueue } from '../api/whatsapp/_lib/processFeedbackQueueHandler.js';
import { handleWebhook, isValidVerifyToken, verifyMetaWebhookSignature } from '../api/whatsapp/_lib/webhookHandler.js';
import { handleWhatsAppCron } from '../api/whatsapp/_lib/cronHandler.js';
import { handleSendWhatsApp } from '../api/whatsapp/_lib/sendHandler.js';

const TEST_WEBHOOK_SECRET = 'test-meta-app-secret-0123456789abcdef';

function signMetaPayload(body, secret = TEST_WEBHOOK_SECRET) {
  const rawBody = Buffer.isBuffer(body)
    ? body
    : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
  const signature = `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
  return { rawBody, signature };
}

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
    send(payload) {
      this.body = payload;
      return this;
    },
    end() {
      return this;
    }
  };
  return res;
}

function createMockDb(initial = {}) {
  const store = {
    clinic_config: { ...(initial.clinic_config || {}) },
    appointments: { ...(initial.appointments || {}) },
    shared_prescriptions: { ...(initial.shared_prescriptions || {}) },
    whatsapp_logs: []
  };

  return {
    store,
    collection(name) {
      if (name === 'whatsapp_logs') {
        return {
          async add(entry) {
            store.whatsapp_logs.push(entry);
            return { id: `log-${store.whatsapp_logs.length}` };
          }
        };
      }
      if (name === 'appointments') {
        return {
          doc(id) {
            return {
              async get() {
                const data = store[name][id];
                return { exists: Boolean(data), id, data: () => data };
              },
              async update(patch) {
                store[name][id] = { ...(store[name][id] || {}), ...patch };
              },
              async set(data) {
                store[name][id] = { ...(store[name][id] || {}), ...data };
              }
            };
          },
          where(field, op, value) {
            const filters = [{ field, op, value }];
            const queryObj = {
              where(f2, o2, v2) {
                filters.push({ field: f2, op: o2, value: v2 });
                return queryObj;
              },
              orderBy() {
                return queryObj;
              },
              limit() {
                return queryObj;
              },
              async get() {
                const docs = Object.entries(store.appointments)
                  .filter(([, apt]) => filters.every(({ field: f, op: o, value: v }) => {
                    if (o === '==') return apt[f] === v;
                    if (o === '<=') return typeof apt[f] === 'string' && apt[f] <= v;
                    if (o === '>=') return typeof apt[f] === 'string' && apt[f] >= v;
                    return false;
                  }))
                  .map(([id, apt]) => ({
                    id,
                    data: () => apt,
                    ref: {
                      async update(patch) {
                        const target = store.appointments[id];
                        for (const [k, v] of Object.entries(patch)) {
                          if (k.includes('.')) {
                            const [root, leaf] = k.split('.');
                            target[root] = { ...(target[root] || {}), [leaf]: v };
                          } else {
                            target[k] = v;
                          }
                        }
                      }
                    }
                  }));
                return { docs };
              }
            };
            return queryObj;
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
            async set(data) {
              store[name] = store[name] || {};
              store[name][id] = { ...(store[name][id] || {}), ...data };
            }
          };
        }
      };
    }
  };
}

test('normalizeWhatsAppPhone adds 91 prefix for 10-digit Indian numbers', () => {
  assert.equal(normalizeWhatsAppPhone('9876543210'), '919876543210');
  assert.equal(normalizeWhatsAppPhone('09876543210'), '919876543210');
  assert.equal(normalizeWhatsAppPhone('+91 69007 12477'), '916900712477');
});

test('booking-confirmation sends once, logs, and is idempotent on repeat', async () => {
  process.env.WHATSAPP_PHONE_NUMBER_ID = '123456';
  process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
  process.env.WHATSAPP_TEMPLATES = JSON.stringify([
    { type: 'booking', template: 'appointment_confirmation_1', lang: 'en_US' },
    { type: 'feedback', template: 'feedback_survey_1', lang: 'en_US' }
  ]);

  const db = createMockDb({
    clinic_config: { settings: { whatsappAutoBookingEnabled: true, whatsappDefaultLang: 'en' } },
    appointments: {
      'BHH-2026-00001': {
        id: 'BHH-2026-00001',
        patientName: 'Test Patient',
        patientPhone: '9876543210',
        date: '2026-12-16',
        timeSlot: '10:00 AM',
        status: 'Confirmed',
        whatsappOptIn: true
      }
    }
  });

  let fetchCalls = 0;
  const fetchImpl = async (url) => {
    if (String(url).endsWith('/messages')) fetchCalls += 1;
    return {
      ok: true,
      status: 200,
      async json() {
        return { messages: [{ id: 'wamid.booking.1' }] };
      }
    };
  };

  const res1 = createMockRes();
  await handleBookingConfirmation(
    { method: 'POST', headers: {}, body: { bookingId: 'BHH-2026-00001' } },
    res1,
    { db, fetchImpl }
  );
  assert.equal(res1.statusCode, 200);
  assert.equal(res1.body.ok, true);
  assert.equal(res1.body.messageId, 'wamid.booking.1');
  assert.equal(fetchCalls, 1);

  const res2 = createMockRes();
  await handleBookingConfirmation(
    { method: 'POST', headers: {}, body: { bookingId: 'BHH-2026-00001' } },
    res2,
    { db, fetchImpl }
  );
  assert.equal(res2.statusCode, 200);
  assert.equal(res2.body.skipped, true);
  assert.equal(res2.body.reason, 'already_sent');
  assert.equal(fetchCalls, 1);
});

test('booking-confirmation supports 4-parameter bhh_booking_confirmation_2 in en_US', async () => {
  const prevTemplates = process.env.WHATSAPP_TEMPLATES;
  process.env.WHATSAPP_PHONE_NUMBER_ID = '123456';
  process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
  process.env.WHATSAPP_TEMPLATES = JSON.stringify([
    { type: 'booking', template: 'bhh_booking_confirmation_2', lang: 'en_US' }
  ]);

  try {
    const db = createMockDb({
      clinic_config: { settings: { whatsappAutoBookingEnabled: true, whatsappDefaultLang: 'en' } },
      appointments: {
        'BHH-2026-00099': {
          id: 'BHH-2026-00099',
          patientName: 'Test Patient',
          patientPhone: '9871229599',
          date: '2026-12-20',
          timeSlot: '10:00 AM',
          type: 'In-Clinic',
          status: 'Confirmed'
        }
      }
    });

    let capturedBody = null;
    const fetchImpl = async (url, opts) => {
      if (String(url).endsWith('/messages')) capturedBody = JSON.parse(opts.body);
      return {
        ok: true,
        status: 200,
        async json() {
          return { messages: [{ id: 'wamid.booking.2' }] };
        }
      };
    };

    const res = createMockRes();
    await handleBookingConfirmation(
      { method: 'POST', headers: {}, body: { bookingId: 'BHH-2026-00099' } },
      res,
      { db, fetchImpl }
    );

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.ok, true);
    assert.equal(capturedBody.template.name, 'bhh_booking_confirmation_2');
    assert.equal(capturedBody.template.language.code, 'en_US');
    assert.equal(capturedBody.template.components[0].type, 'body');
    assert.deepEqual(
      capturedBody.template.components[0].parameters.map((p) => p.text),
      ['Test Patient', '20/12/2026 at 10:00 AM', 'In-Clinic', 'BHH-2026-00099']
    );
    assert.equal(capturedBody.template.components[1].parameters[0].text, 'BHH-2026-00099/9871229599');
  } finally {
    if (prevTemplates === undefined) delete process.env.WHATSAPP_TEMPLATES;
    else process.env.WHATSAPP_TEMPLATES = prevTemplates;
  }
});

test('process-followup-reminders triggers for +1, 0, -1, -7 days, skips rebooked/opt-out/duplicates', async () => {
  const prevTemplates = process.env.WHATSAPP_TEMPLATES;
  const prevSecret = process.env.WHATSAPP_CRON_SECRET;
  process.env.WHATSAPP_PHONE_NUMBER_ID = '123456';
  process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
  process.env.WHATSAPP_CRON_SECRET = 'cron-secret-test';
  process.env.WHATSAPP_TEMPLATES = JSON.stringify([
    { type: 'followup', template: 'bhh_followup_as', lang: 'en' }
  ]);

  const fixedNow = new Date('2026-12-22T04:30:00.000Z'); // 10:00 AM IST
  const appointments = {
    'BHH-FU-TOM': {
      id: 'BHH-FU-TOM',
      patientName: 'Tomorrow Patient',
      patientPhone: '9000000001',
      date: '2026-12-16',
      status: 'Completed',
      prescription: { followUp: { val: 7, unit: 'days', enabled: true } }
    },
    'BHH-FU-TOD': {
      id: 'BHH-FU-TOD',
      patientName: 'Today Patient',
      patientPhone: '9000000002',
      date: '2026-12-15',
      status: 'Completed',
      prescription: { followUp: { val: 1, unit: 'weeks', enabled: true } }
    },
    'BHH-FU-OV1': {
      id: 'BHH-FU-OV1',
      patientName: 'Overdue 1d Patient',
      patientPhone: '9000000003',
      date: '2026-12-14',
      status: 'Completed',
      prescription: { followUp: { val: 7, unit: 'days', enabled: true } }
    },
    'BHH-FU-OV7': {
      id: 'BHH-FU-OV7',
      patientName: 'Overdue 7d Patient',
      patientPhone: '9000000004',
      date: '2026-12-08',
      status: 'Completed',
      prescription: { followUp: { val: 7, unit: 'days', enabled: true } }
    },
    'BHH-FU-SKIP-DAY': {
      id: 'BHH-FU-SKIP-DAY',
      patientName: 'Later Patient',
      patientPhone: '9000000005',
      date: '2026-12-18',
      status: 'Completed',
      prescription: { followUp: { val: 7, unit: 'days', enabled: true } }
    },
    'BHH-FU-REBOOK-OLD': {
      id: 'BHH-FU-REBOOK-OLD',
      patientName: 'Rebooked Patient',
      patientPhone: '9000000006',
      date: '2026-12-15',
      status: 'Completed',
      prescription: { followUp: { val: 7, unit: 'days', enabled: true } }
    },
    'BHH-FU-REBOOK-NEW': {
      id: 'BHH-FU-REBOOK-NEW',
      patientName: 'Rebooked Patient',
      patientPhone: '9000000006',
      date: '2026-12-23',
      status: 'Confirmed'
    },
    'BHH-FU-OPTOUT': {
      id: 'BHH-FU-OPTOUT',
      patientName: 'Optout Patient',
      patientPhone: '9000000007',
      date: '2026-12-15',
      status: 'Completed',
      whatsappOptIn: false,
      prescription: { followUp: { val: 7, unit: 'days', enabled: true } }
    }
  };

  const baseDb = createMockDb({
    clinic_config: { settings: { whatsappAutoFollowupEnabled: true } },
    appointments
  });

  const origCollection = baseDb.collection.bind(baseDb);
  baseDb.collection = (name) => {
    const col = origCollection(name);
    if (name === 'appointments') {
      col.get = async () => ({
        docs: Object.entries(baseDb.store.appointments).map(([id, data]) => ({
          id,
          data: () => data,
          ref: {
            async update(patch) {
              const target = baseDb.store.appointments[id];
              for (const [k, v] of Object.entries(patch)) {
                if (k.startsWith('whatsappFollowupRemindersSent.')) {
                  const key = k.split('.')[1];
                  target.whatsappFollowupRemindersSent = {
                    ...(target.whatsappFollowupRemindersSent || {}),
                    [key]: v
                  };
                } else {
                  target[k] = v;
                }
              }
            }
          }
        }))
      });
    }
    return col;
  };

  const sentPayloads = [];
  const fetchImpl = async (url, opts) => {
    if (String(url).endsWith('/messages')) {
      sentPayloads.push(JSON.parse(opts.body));
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return { messages: [{ id: `wamid.fu.${sentPayloads.length}` }] };
      }
    };
  };

  try {
    const res1 = createMockRes();
    await handleProcessFeedbackQueue(
      {
        method: 'POST',
        headers: { authorization: 'Bearer cron-secret-test' },
        body: { job: 'followup' }
      },
      res1,
      { db: baseDb, fetchImpl, now: fixedNow }
    );

    assert.equal(res1.statusCode, 200);
    assert.equal(res1.body.ok, true);
    assert.equal(res1.body.job, 'followup');
    assert.equal(res1.body.sent, 4);
    assert.equal(sentPayloads.length, 4);
    for (const payload of sentPayloads) {
      assert.equal(payload.template.components[0].type, 'header');
      assert.equal(
        payload.template.components[0].parameters[0].image.link,
        'https://barmanhomoeohall.in/whatsapp/followup-reminder.jpg'
      );
      const btnParam = payload.template.components[2].parameters[0].text;
      assert.match(btnParam, /^followup\/BHH-FU-/);
      assert.equal(btnParam.includes('&t='), false);
    }

    const res2 = createMockRes();
    await handleProcessFeedbackQueue(
      {
        method: 'POST',
        headers: { authorization: 'Bearer cron-secret-test' },
        body: { job: 'followup' }
      },
      res2,
      { db: baseDb, fetchImpl, now: fixedNow }
    );
    assert.equal(res2.statusCode, 200);
    assert.equal(res2.body.sent, 0);
  } finally {
    if (prevTemplates === undefined) delete process.env.WHATSAPP_TEMPLATES;
    else process.env.WHATSAPP_TEMPLATES = prevTemplates;
    if (prevSecret === undefined) delete process.env.WHATSAPP_CRON_SECRET;
    else process.env.WHATSAPP_CRON_SECRET = prevSecret;
  }
});


test('booking-confirmation supports appointment_confirmation_1 in en_US', async () => {
  const prevTemplates = process.env.WHATSAPP_TEMPLATES;
  process.env.WHATSAPP_PHONE_NUMBER_ID = '123456';
  process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
  process.env.WHATSAPP_TEMPLATES = JSON.stringify([
    { type: 'booking', template: 'appointment_confirmation_1', lang: 'en_US' }
  ]);

  try {
    const db = createMockDb({
      clinic_config: { settings: { whatsappAutoBookingEnabled: true, whatsappDefaultLang: 'en' } },
      appointments: {
        'BHH-2026-00110': {
          id: 'BHH-2026-00110',
          patientName: 'Test Patient',
          patientPhone: '9871229599',
          date: '2026-12-22',
          timeSlot: '10:00 AM',
          type: 'In-Clinic',
          status: 'Confirmed'
        }
      }
    });

    let capturedBody = null;
    const fetchImpl = async (url, opts) => {
      if (String(url).endsWith('/messages')) capturedBody = JSON.parse(opts.body);
      return {
        ok: true,
        status: 200,
        async json() {
          return { messages: [{ id: 'wamid.booking.ac1' }] };
        }
      };
    };

    const res = createMockRes();
    await handleBookingConfirmation(
      { method: 'POST', headers: {}, body: { bookingId: 'BHH-2026-00110' } },
      res,
      { db, fetchImpl }
    );

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.ok, true);
    assert.equal(capturedBody.template.name, 'appointment_confirmation_1');
    assert.equal(capturedBody.template.language.code, 'en_US');
    assert.equal(capturedBody.template.components[0].type, 'header');
    assert.equal(capturedBody.template.components[0].parameters[0].type, 'image');
    assert.match(capturedBody.template.components[0].parameters[0].image.link, /^https:\/\//);
    assert.deepEqual(
      capturedBody.template.components[1].parameters.map((p) => p.text),
      ['Test Patient', '22/12/2026 at 10:00 AM', 'In-Clinic', 'BHH-2026-00110']
    );
    assert.equal(capturedBody.template.components[2].parameters[0].text, 'BHH-2026-00110/9871229599');
  } finally {
    if (prevTemplates === undefined) delete process.env.WHATSAPP_TEMPLATES;
    else process.env.WHATSAPP_TEMPLATES = prevTemplates;
  }
});



test('booking-confirmation respects whatsappOptIn: false', async () => {
  const db = createMockDb({
    clinic_config: { settings: { whatsappAutoBookingEnabled: true } },
    appointments: {
      'BHH-2026-00002': {
        id: 'BHH-2026-00002',
        patientName: 'Opted Out',
        patientPhone: '9876543210',
        whatsappOptIn: false
      }
    }
  });

  const res = createMockRes();
  await handleBookingConfirmation(
    { method: 'POST', headers: {}, body: { bookingId: 'BHH-2026-00002' } },
    res,
    { db }
  );
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.skipped, true);
  assert.equal(res.body.reason, 'opted_out');
});

test('feedback-request sends immediately even if legacy delayed flag exists', async () => {
  process.env.WHATSAPP_PHONE_NUMBER_ID = '123456';
  process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
  process.env.WHATSAPP_TEMPLATES = JSON.stringify([
    { type: 'feedback', template: 'feedback_survey_1', lang: 'en_US' }
  ]);

  const db = createMockDb({
    clinic_config: {
      settings: {
        whatsappAutoFeedbackEnabled: true
      }
    },
    appointments: {
      'BHH-2026-00003': {
        id: 'BHH-2026-00003',
        patientName: 'Feedback Patient',
        patientPhone: '9876543210',
        status: 'Completed',
        whatsappOptIn: true
      }
    }
  });

  const resSent = createMockRes();
  await handleFeedbackRequest(
    { method: 'POST', headers: {}, body: { bookingId: 'BHH-2026-00003' } },
    resSent,
    {
      db,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async json() {
          return { messages: [{ id: 'wamid.fb.1' }] };
        }
      })
    }
  );
  assert.equal(resSent.statusCode, 200);
  assert.equal(resSent.body.messageId, 'wamid.fb.1');
  assert.ok(db.store.appointments['BHH-2026-00003'].rxShareToken.length >= 12);
});

test('feedback-request supports 3-parameter bhh_visit_feedback_2 in en_US', async () => {
  const prevTemplates = process.env.WHATSAPP_TEMPLATES;
  process.env.WHATSAPP_PHONE_NUMBER_ID = '123456';
  process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
  process.env.WHATSAPP_TEMPLATES = JSON.stringify([
    { type: 'feedback', template: 'bhh_visit_feedback_2', lang: 'en_US' }
  ]);

  try {
    const db = createMockDb({
      clinic_config: { settings: { whatsappAutoFeedbackEnabled: true } },
      appointments: {
        'BHH-2026-00105': {
          id: 'BHH-2026-00105',
          patientName: 'Test Patient',
          patientPhone: '9871229599',
          date: '2026-12-20',
          timeSlot: '10:30 AM',
          type: 'In-Clinic',
          status: 'Completed',
          rxShareToken: 'AbCdEf123456'
        }
      }
    });

    let capturedBody = null;
    const fetchImpl = async (url, opts) => {
      if (String(url).endsWith('/messages')) capturedBody = JSON.parse(opts.body);
      return {
        ok: true,
        status: 200,
        async json() {
          return { messages: [{ id: 'wamid.fb.2' }] };
        }
      };
    };

    const res = createMockRes();
    await handleFeedbackRequest(
      { method: 'POST', headers: {}, body: { bookingId: 'BHH-2026-00105' } },
      res,
      { db, fetchImpl }
    );

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.ok, true);
    assert.equal(capturedBody.template.name, 'bhh_visit_feedback_2');
    assert.equal(capturedBody.template.language.code, 'en_US');
    assert.deepEqual(
      capturedBody.template.components[0].parameters.map((p) => p.text),
      ['Test Patient', 'BHH-2026-00105', '20/12/2026 at 10:30 AM']
    );
    assert.equal(capturedBody.template.components[1].parameters[0].text, 'BHH-2026-00105^AbCdEf123456');
  } finally {
    if (prevTemplates === undefined) delete process.env.WHATSAPP_TEMPLATES;
    else process.env.WHATSAPP_TEMPLATES = prevTemplates;
  }
});



test('feedback-request supports feedback_survey_1 in en_US', async () => {
  const prevTemplates = process.env.WHATSAPP_TEMPLATES;
  process.env.WHATSAPP_PHONE_NUMBER_ID = '123456';
  process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
  process.env.WHATSAPP_TEMPLATES = JSON.stringify([
    { type: 'feedback', template: 'feedback_survey_1', lang: 'en_US' }
  ]);

  try {
    const db = createMockDb({
      clinic_config: { settings: { whatsappAutoFeedbackEnabled: true } },
      appointments: {
        'BHH-2026-00111': {
          id: 'BHH-2026-00111',
          patientName: 'Test Patient',
          patientPhone: '9871229599',
          date: '2026-12-22',
          timeSlot: '10:30 AM',
          type: 'In-Clinic',
          status: 'Completed',
          rxShareToken: 'AbCdEf123456'
        }
      }
    });

    let capturedBody = null;
    const fetchImpl = async (url, opts) => {
      if (String(url).endsWith('/messages')) capturedBody = JSON.parse(opts.body);
      return {
        ok: true,
        status: 200,
        async json() {
          return { messages: [{ id: 'wamid.fb.fs1' }] };
        }
      };
    };

    const res = createMockRes();
    await handleFeedbackRequest(
      { method: 'POST', headers: {}, body: { bookingId: 'BHH-2026-00111' } },
      res,
      { db, fetchImpl }
    );

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.ok, true);
    assert.equal(capturedBody.template.name, 'feedback_survey_1');
    assert.equal(capturedBody.template.language.code, 'en_US');
    assert.equal(capturedBody.template.components[0].type, 'header');
    assert.equal(capturedBody.template.components[1].type, 'body');
    assert.deepEqual(
      capturedBody.template.components[1].parameters.map((p) => p.text),
      ['Test Patient', 'BHH-2026-00111', '22/12/2026 at 10:30 AM']
    );
    assert.equal(capturedBody.template.components[2].parameters[0].text, 'BHH-2026-00111^AbCdEf123456');
  } finally {
    if (prevTemplates === undefined) delete process.env.WHATSAPP_TEMPLATES;
    else process.env.WHATSAPP_TEMPLATES = prevTemplates;
  }
});



test('process-feedback-queue sends missed completed appointments immediately', async () => {
  process.env.WHATSAPP_PHONE_NUMBER_ID = '123456';
  process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
  process.env.WHATSAPP_TEMPLATES = JSON.stringify([
    { type: 'feedback', template: 'feedback_survey_1', lang: 'en_US' }
  ]);
  process.env.WHATSAPP_CRON_SECRET = 'cron-secret-123';

  const nowMs = Date.parse('2026-12-16T10:00:00.000Z');
  const db = createMockDb({
    clinic_config: {
      settings: {
        whatsappAutoFeedbackEnabled: true
      }
    },
    appointments: {
      'BHH-2026-OLD': {
        id: 'BHH-2026-OLD',
        patientName: 'Ready Patient',
        patientPhone: '9876543210',
        status: 'Completed',
        completedAt: '2026-12-16T08:00:00.000Z',
        whatsappOptIn: true
      },
      'BHH-2026-NEW': {
        id: 'BHH-2026-NEW',
        patientName: 'Also Ready',
        patientPhone: '9876543211',
        status: 'Completed',
        completedAt: '2026-12-16T09:30:00.000Z',
        whatsappOptIn: true
      }
    }
  });

  const res = createMockRes();
  await handleProcessFeedbackQueue(
    {
      method: 'POST',
      headers: { authorization: 'Bearer cron-secret-123' }
    },
    res,
    {
      db,
      nowMs,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async json() {
          return { messages: [{ id: 'wamid.queue.1' }] };
        }
      })
    }
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.sent, 2);
  assert.ok(db.store.appointments['BHH-2026-OLD'].whatsappFeedbackSentAt);
  assert.ok(db.store.appointments['BHH-2026-NEW'].whatsappFeedbackSentAt);
});

test('webhook verifies Meta hub challenge and logs delivery statuses', async () => {
  const prevVerifyToken = process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN;
  const prevAppSecret = process.env.META_APP_SECRET;
  process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN = 'verify-me';
  process.env.META_APP_SECRET = TEST_WEBHOOK_SECRET;
  try {
    const resGet = createMockRes();
    await handleWebhook(
      {
        method: 'GET',
        query: {
          'hub.mode': 'subscribe',
          'hub.verify_token': 'verify-me',
          'hub.challenge': 'challenge-ok'
        }
      },
      resGet
    );
    assert.equal(resGet.statusCode, 200);
    assert.equal(resGet.body, 'challenge-ok');

    const resBadGet = createMockRes();
    await handleWebhook(
      {
        method: 'GET',
        query: {
          'hub.mode': 'subscribe',
          'hub.verify_token': 'wrong-token',
          'hub.challenge': 'challenge-ok'
        }
      },
      resBadGet
    );
    assert.equal(resBadGet.statusCode, 403);
    assert.equal(isValidVerifyToken('', 'verify-me'), false);
    assert.equal(isValidVerifyToken('verify-me', ''), false);
    assert.equal(isValidVerifyToken('verify-m', 'verify-me'), false);

    const db = createMockDb();
    const body = {
      entry: [
        {
          changes: [
            {
              value: {
                statuses: [{ id: 'wamid.1', recipient_id: '919876543210', status: 'delivered', timestamp: '1700000000' }]
              }
            }
          ]
        }
      ]
    };
    const { rawBody, signature } = signMetaPayload(body);
    const resPost = createMockRes();
    await handleWebhook(
      {
        method: 'POST',
        headers: { 'x-hub-signature-256': signature },
        body
      },
      resPost,
      { db, rawBody }
    );
    assert.equal(resPost.statusCode, 200);
    assert.equal(db.store.whatsapp_logs.length, 1);
    assert.equal(db.store.whatsapp_logs[0].status, 'delivered');
  } finally {
    if (prevVerifyToken === undefined) delete process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN;
    else process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN = prevVerifyToken;
    if (prevAppSecret === undefined) delete process.env.META_APP_SECRET;
    else process.env.META_APP_SECRET = prevAppSecret;
  }
});

test('booking-confirmation honors nested clinicSettings.whatsappSelectedTemplates and sends only 1 template even when multiple share en/en_US', async () => {
  const prevTemplates = process.env.WHATSAPP_TEMPLATES;
  process.env.WHATSAPP_PHONE_NUMBER_ID = '123456';
  process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
  process.env.WHATSAPP_TEMPLATES = JSON.stringify([
    { type: 'booking', template: 'appointment_confirmation_1', lang: 'en_US' },
    { type: 'booking', template: 'bhh_confirmation_as', lang: 'en' }
  ]);

  try {
    const db = createMockDb({
      clinic_config: {
        settings: {
          clinicSettings: {
            whatsappAutoBookingEnabled: true,
            whatsappDefaultLang: 'en',
            whatsappSelectedTemplates: { booking: 'bhh_confirmation_as' }
          }
        }
      },
      appointments: {
        'BHH-2026-00999': {
          id: 'BHH-2026-00999',
          patientName: 'Single Send Test',
          patientPhone: '9871229599',
          date: '2026-12-22',
          timeSlot: '10:00 AM',
          status: 'Confirmed'
        }
      }
    });

    const sent = [];
    const res = createMockRes();
    await handleBookingConfirmation(
      { method: 'POST', headers: {}, body: { bookingId: 'BHH-2026-00999' } },
      res,
      {
        db,
        fetchImpl: async (url, opts) => {
          if (String(url).endsWith('/messages')) sent.push(JSON.parse(opts.body));
          return {
            ok: true,
            status: 200,
            async json() { return { messages: [{ id: 'wamid.single.1' }] }; }
          };
        }
      }
    );

    assert.equal(res.statusCode, 200);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].template.name, 'bhh_confirmation_as');
    assert.equal(sent[0].template.language.code, 'en');
  } finally {
    if (prevTemplates === undefined) delete process.env.WHATSAPP_TEMPLATES;
    else process.env.WHATSAPP_TEMPLATES = prevTemplates;
  }
});

test('resolveTemplateLogText fetches from Meta, caches 3 days in memory & Firestore, refreshes on expiry, and falls back gracefully', async () => {
  const prevToken = process.env.WHATSAPP_ACCESS_TOKEN;
  const prevWaba = process.env.WHATSAPP_BUSINESS_ACCOUNT_ID;
  process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
  delete process.env.WHATSAPP_BUSINESS_ACCOUNT_ID;
  clearMetaTemplateCache();

  const db = createMockDb();
  const baseNow = Date.parse('2026-12-26T00:00:00.000Z');
  let debugCalls = 0;
  let templateCalls = 0;
  let currentBody = 'Hello {{1}}, status {{2}}, date {{3}}, id {{4}}';
  let shouldFailMeta = false;

  const fetchImpl = async (url) => {
    const s = String(url);
    if (s.includes('/debug_token')) {
      debugCalls += 1;
      if (shouldFailMeta) return { ok: false, status: 401, async json() { return { error: { message: 'expired' } }; } };
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            data: {
              granular_scopes: [
                { scope: 'whatsapp_business_management', target_ids: ['2696464920859628'] }
              ]
            }
          };
        }
      };
    }
    if (s.includes('/message_templates')) {
      templateCalls += 1;
      if (shouldFailMeta) return { ok: false, status: 500, async json() { return { error: { message: 'meta down' } }; } };
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            data: [
              {
                name: 'follow_up_as',
                language: 'en',
                status: 'APPROVED',
                components: [{ type: 'BODY', text: currentBody }]
              }
            ]
          };
        }
      };
    }
    throw new Error(`Unexpected URL: ${s}`);
  };

  try {
    const apt = { id: 'BHH-1226-10001', patientName: 'Mukta' };

    // 1. Concurrent cold-start calls deduplicate to 1 Meta fetch
    const [t1, t2] = await Promise.all([
      resolveTemplateLogText({
        db, fetchImpl, kind: 'followup', apt, templateName: 'follow_up_as', languageCode: 'en',
        statusLabel: 'আজি', targetDateStr: '2026-12-26', nowMs: baseNow
      }),
      resolveTemplateLogText({
        db, fetchImpl, kind: 'followup', apt, templateName: 'follow_up_as', languageCode: 'en',
        statusLabel: 'আজি', targetDateStr: '2026-12-26', nowMs: baseNow
      })
    ]);
    assert.equal(t1, 'Hello Mukta, status আজি, date 26/12/2026, id BHH-1226-10001');
    assert.equal(t2, t1);
    assert.equal(debugCalls, 1);
    assert.equal(templateCalls, 1);
    assert.ok(db.store[TEMPLATE_CACHE_COLLECTION]['follow_up_as__en']);

    // 2. Cold start (memory cleared) within 3 days hits Firestore cache with zero Meta calls
    clearMetaTemplateCache();
    currentBody = 'UPDATED {{1}} {{2}} {{3}} {{4}}';
    const t3 = await resolveTemplateLogText({
      db, fetchImpl, kind: 'followup', apt, templateName: 'follow_up_as', languageCode: 'en',
      statusLabel: 'আজি', targetDateStr: '2026-12-26', nowMs: baseNow + TEMPLATE_CACHE_TTL_MS - 1000
    });
    assert.equal(t3, 'Hello Mukta, status আজি, date 26/12/2026, id BHH-1226-10001');
    assert.equal(templateCalls, 1);

    // 3. After 3 days, cache expires and fetches updated copy from Meta (using env WABA ID skips debug_token)
    clearMetaTemplateCache();
    process.env.WHATSAPP_BUSINESS_ACCOUNT_ID = '2696464920859628';
    const t4 = await resolveTemplateLogText({
      db, fetchImpl, kind: 'followup', apt, templateName: 'follow_up_as', languageCode: 'en',
      statusLabel: 'আজি', targetDateStr: '2026-12-29', nowMs: baseNow + TEMPLATE_CACHE_TTL_MS + 1000
    });
    assert.equal(t4, 'UPDATED Mukta আজি 29/12/2026 BHH-1226-10001');
    assert.equal(debugCalls, 1);
    assert.equal(templateCalls, 2);

    // 4. If Meta fails after expiry, falls back to stale Firestore cache rather than throwing
    clearMetaTemplateCache();
    shouldFailMeta = true;
    const t5 = await resolveTemplateLogText({
      db, fetchImpl, kind: 'followup', apt, templateName: 'follow_up_as', languageCode: 'en',
      statusLabel: 'আজি', targetDateStr: '2027-01-02', nowMs: baseNow + TEMPLATE_CACHE_TTL_MS * 3
    });
    assert.equal(t5, 'UPDATED Mukta আজি 02/01/2027 BHH-1226-10001');

    // 5. If both Meta and cache are empty, falls back to parameter summary pointing to WhatsApp Suite
    clearMetaTemplateCache();
    const emptyDb = createMockDb();
    const t6 = await resolveTemplateLogText({
      db: emptyDb, fetchImpl, kind: 'followup', apt, templateName: 'follow_up_as', languageCode: 'en',
      statusLabel: 'আজি', targetDateStr: '2027-01-02', nowMs: baseNow
    });
    assert.equal(
      t6,
      [
        'Unable to load "follow_up_as" from WhatsApp. Check actual message in WhatsApp Suite.',
        '',
        'Parameters:',
        '{{1}} = "Mukta"',
        '{{2}} = "আজি"',
        '{{3}} = "02/01/2027"',
        '{{4}} = "BHH-1226-10001"'
      ].join('\n')
    );
  } finally {
    clearMetaTemplateCache();
    if (prevToken === undefined) delete process.env.WHATSAPP_ACCESS_TOKEN;
    else process.env.WHATSAPP_ACCESS_TOKEN = prevToken;
    if (prevWaba === undefined) delete process.env.WHATSAPP_BUSINESS_ACCOUNT_ID;
    else process.env.WHATSAPP_BUSINESS_ACCOUNT_ID = prevWaba;
  }
});

test('process-followup-reminders honors custom whatsappFollowupReminderDays and skips empty array', async () => {
  const prevTemplates = process.env.WHATSAPP_TEMPLATES;
  const prevSecret = process.env.WHATSAPP_CRON_SECRET;
  process.env.WHATSAPP_PHONE_NUMBER_ID = '123456';
  process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
  process.env.WHATSAPP_CRON_SECRET = 'cron-secret-custom';
  process.env.WHATSAPP_TEMPLATES = JSON.stringify([
    { type: 'followup', template: 'follow_up_as', lang: 'en' }
  ]);

  assert.deepEqual(normalizeFollowupReminderDays(undefined), [1, 0, -1, -7]);
  assert.deepEqual(normalizeFollowupReminderDays([0, -3, 2, -3, 999, 'bad', -999, 1.5]), [2, 0, -3]);
  assert.deepEqual(normalizeFollowupReminderDays([]), []);
  assert.equal(buildFollowupBucketMeta(2).key, 'due_in_2d');
  assert.equal(buildFollowupBucketMeta(-3).key, 'overdue_3d');
  assert.equal(buildFollowupBucketMeta(-7).key, 'overdue_7d');

  const fixedNow = new Date('2026-12-22T04:30:00.000Z'); // 10:00 AM IST
  const appointments = {
    'BHH-C-PLUS2': {
      id: 'BHH-C-PLUS2',
      patientName: 'Plus 2 Patient',
      patientPhone: '9100000001',
      date: '2026-12-17', // +7 = 2026-12-24 (+2 days remaining)
      status: 'Completed',
      prescription: { followUp: { val: 7, unit: 'days', enabled: true } }
    },
    'BHH-C-ZERO': {
      id: 'BHH-C-ZERO',
      patientName: 'Today Patient',
      patientPhone: '9100000002',
      date: '2026-12-15', // +7 = 2026-12-22 (0 days remaining)
      status: 'Completed',
      prescription: { followUp: { val: 7, unit: 'days', enabled: true } }
    },
    'BHH-C-MIN3': {
      id: 'BHH-C-MIN3',
      patientName: 'Overdue 3d Patient',
      patientPhone: '9100000003',
      date: '2026-12-12', // +7 = 2026-12-19 (-3 days remaining)
      status: 'Completed',
      prescription: { followUp: { val: 7, unit: 'days', enabled: true } }
    },
    'BHH-C-PLUS1-SKIP': {
      id: 'BHH-C-PLUS1-SKIP',
      patientName: 'Default Plus 1 Skipped',
      patientPhone: '9100000004',
      date: '2026-12-16', // +7 = 2026-12-23 (+1 day remaining - NOT in [2, 0, -3])
      status: 'Completed',
      prescription: { followUp: { val: 7, unit: 'days', enabled: true } }
    }
  };

  const baseDb = createMockDb({
    clinic_config: {
      settings: {
        whatsappAutoFollowupEnabled: true,
        whatsappFollowupReminderDays: [2, 0, -3]
      }
    },
    appointments
  });

  const origCollection = baseDb.collection.bind(baseDb);
  baseDb.collection = (name) => {
    const col = origCollection(name);
    if (name === 'appointments') {
      col.get = async () => ({
        docs: Object.entries(baseDb.store.appointments).map(([id, data]) => ({
          id,
          data: () => data,
          ref: {
            async update(patch) {
              const target = baseDb.store.appointments[id];
              for (const [k, v] of Object.entries(patch)) {
                if (k.startsWith('whatsappFollowupRemindersSent.')) {
                  const key = k.split('.')[1];
                  target.whatsappFollowupRemindersSent = {
                    ...(target.whatsappFollowupRemindersSent || {}),
                    [key]: v
                  };
                } else {
                  target[k] = v;
                }
              }
            }
          }
        }))
      });
    }
    return col;
  };

  const fetchImpl = async (url) => {
    if (String(url).endsWith('/messages')) {
      return {
        ok: true,
        status: 200,
        async json() { return { messages: [{ id: `wamid.custom.${Math.random()}` }] }; }
      };
    }
    return { ok: false, status: 404, async json() { return {}; } };
  };

  try {
    const res = createMockRes();
    await handleProcessFeedbackQueue(
      {
        method: 'POST',
        headers: { authorization: 'Bearer cron-secret-custom' },
        body: { job: 'followup' }
      },
      res,
      { db: baseDb, fetchImpl, now: fixedNow }
    );

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body.configuredDays, [2, 0, -3]);
    assert.equal(res.body.sent, 3);
    assert.ok(baseDb.store.appointments['BHH-C-PLUS2'].whatsappFollowupRemindersSent.due_in_2d);
    assert.ok(baseDb.store.appointments['BHH-C-ZERO'].whatsappFollowupRemindersSent.due_today);
    assert.ok(baseDb.store.appointments['BHH-C-MIN3'].whatsappFollowupRemindersSent.overdue_3d);
    assert.equal(baseDb.store.appointments['BHH-C-PLUS1-SKIP'].whatsappFollowupRemindersSent, undefined);

    // Explicit empty schedule skips cleanly
    baseDb.store.clinic_config.settings.whatsappFollowupReminderDays = [];
    const resEmpty = createMockRes();
    await handleProcessFeedbackQueue(
      {
        method: 'POST',
        headers: { authorization: 'Bearer cron-secret-custom' },
        body: { job: 'followup' }
      },
      resEmpty,
      { db: baseDb, fetchImpl, now: fixedNow }
    );
    assert.equal(resEmpty.statusCode, 200);
    assert.equal(resEmpty.body.skipped, true);
    assert.equal(resEmpty.body.reason, 'no_reminder_days_configured');
  } finally {
    if (prevTemplates === undefined) delete process.env.WHATSAPP_TEMPLATES;
    else process.env.WHATSAPP_TEMPLATES = prevTemplates;
    if (prevSecret === undefined) delete process.env.WHATSAPP_CRON_SECRET;
    else process.env.WHATSAPP_CRON_SECRET = prevSecret;
  }
});

test('process-followup-reminders date-bounds appointments query via where(date >= cutoffIso)', async () => {
  const prevTemplates = process.env.WHATSAPP_TEMPLATES;
  const prevSecret = process.env.WHATSAPP_CRON_SECRET;
  process.env.WHATSAPP_PHONE_NUMBER_ID = '123456';
  process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
  process.env.WHATSAPP_CRON_SECRET = 'cron-secret-bound';
  process.env.WHATSAPP_TEMPLATES = JSON.stringify([
    { type: 'followup', template: 'follow_up_as', lang: 'en' }
  ]);

  const fixedNow = new Date('2026-12-26T04:30:00.000Z'); // 10:00 AM IST
  const db = createMockDb({
    clinic_config: {
      settings: {
        whatsappAutoFollowupEnabled: true,
        whatsappFollowupReminderDays: [0, -7]
      }
    },
    appointments: {
      'BHH-RECENT-DUE': {
        id: 'BHH-RECENT-DUE',
        patientName: 'Recent Patient',
        patientPhone: '9200000001',
        date: '2026-12-19', // +7 = 2026-12-26 (due today)
        status: 'Completed',
        prescription: { followUp: { val: 7, unit: 'days', enabled: true } }
      },
      'BHH-ANCIENT': {
        id: 'BHH-ANCIENT',
        patientName: 'Ancient Patient',
        patientPhone: '9200000002',
        date: '2024-01-01',
        status: 'Completed',
        prescription: { followUp: { val: 7, unit: 'days', enabled: true } }
      }
    }
  });

  const capturedFilters = [];
  const origCollection = db.collection.bind(db);
  db.collection = (name) => {
    const col = origCollection(name);
    if (name === 'appointments') {
      const origWhere = col.where.bind(col);
      col.where = (f, op, val) => {
        capturedFilters.push({ f, op, val });
        return origWhere(f, op, val);
      };
    }
    return col;
  };

  try {
    const res = createMockRes();
    await handleProcessFeedbackQueue(
      {
        method: 'POST',
        headers: { authorization: 'Bearer cron-secret-bound' },
        body: { job: 'followup', dryRun: true }
      },
      res,
      { db, now: fixedNow }
    );

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.lookbackDays, 187); // maxOverdue(7) + 180
    assert.equal(res.body.cutoffIso, '2026-06-22');
    assert.deepEqual(capturedFilters, [{ f: 'date', op: '>=', val: '2026-06-22' }]);
    assert.equal(res.body.matched, 1);
    assert.equal(res.body.preview[0].bookingId, 'BHH-RECENT-DUE');
  } finally {
    if (prevTemplates === undefined) delete process.env.WHATSAPP_TEMPLATES;
    else process.env.WHATSAPP_TEMPLATES = prevTemplates;
    if (prevSecret === undefined) delete process.env.WHATSAPP_CRON_SECRET;
    else process.env.WHATSAPP_CRON_SECRET = prevSecret;
  }
});

test('formatClinicDate and formatClinicTime honor all clinicSettings date/time formats', () => {
  assert.equal(formatClinicDate('2026-12-26', { dateFormat: 'DD/MM/YYYY' }), '26/12/2026');
  assert.equal(formatClinicDate('2026-12-26', { dateFormat: 'DD MMM YYYY' }), '26 Dec 2026');
  assert.equal(formatClinicDate('2026-12-26', { dateFormat: 'YYYY-MM-DD' }), '2026-12-26');
  assert.equal(formatClinicDate('2026-12-26', { dateFormat: 'MM/DD/YYYY' }), '12/26/2026');
  assert.equal(formatClinicDate('2026-12-26', { dateFormat: 'Weekday, DD MMM YYYY' }), 'Saturday, 26 Dec 2026');
  assert.equal(formatClinicTime('02:30 PM', { timeFormat: '12h' }), '02:30 PM');
  assert.equal(formatClinicTime('02:30 PM', { timeFormat: '24h' }), '14:30');
  assert.equal(formatClinicTime('14:30', { timeFormat: '12h' }), '02:30 PM');
    assert.equal(
      formatClinicDateTime('2026-12-26', '02:30 PM', { dateFormat: 'DD MMM YYYY', timeFormat: '24h' }),
      '26 Dec 2026 at 14:30'
    );
  });

test('process-followup-reminders sends English status label and single Follow-up Booking button for English template', async () => {
  const prevTemplates = process.env.WHATSAPP_TEMPLATES;
  const prevSecret = process.env.WHATSAPP_CRON_SECRET;
  const prevFbBtn = process.env.WHATSAPP_FOLLOWUP_HAS_FEEDBACK_BUTTON;
  process.env.WHATSAPP_PHONE_NUMBER_ID = '123456';
  process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
  process.env.WHATSAPP_CRON_SECRET = 'cron-secret-en';
  delete process.env.WHATSAPP_FOLLOWUP_HAS_FEEDBACK_BUTTON;
  process.env.WHATSAPP_TEMPLATES = JSON.stringify([
    { type: 'followup', template: 'followup_reminder_en', lang: 'en_US' }
  ]);

  const fixedNow = new Date('2026-12-22T04:30:00.000Z');
  const baseDb = createMockDb({
    clinic_config: {
      settings: {
        whatsappAutoFollowupEnabled: true,
        whatsappFollowupReminderDays: [-1]
      }
    },
    appointments: {
      'BHH-EN-1': {
        id: 'BHH-EN-1',
        patientName: 'KAKUL',
        patientPhone: '9200000001',
        date: '2026-12-14', // +7 = 2026-12-21 (-1 day overdue)
        status: 'Completed',
        prescription: { followUp: { val: 7, unit: 'days', enabled: true } }
      }
    }
  });

  const origCollection = baseDb.collection.bind(baseDb);
  baseDb.collection = (name) => {
    const col = origCollection(name);
    if (name === 'appointments') {
      col.get = async () => ({
        docs: Object.entries(baseDb.store.appointments).map(([id, data]) => ({
          id,
          data: () => data,
          ref: { async update() {} }
        }))
      });
    }
    return col;
  };

  let sentPayload = null;
  const fetchImpl = async (url, opts) => {
    if (String(url).endsWith('/messages')) {
      sentPayload = JSON.parse(opts.body);
      return { ok: true, status: 200, async json() { return { messages: [{ id: 'wamid.en.1' }] }; } };
    }
    return { ok: false, status: 404, async json() { return {}; } };
  };

  try {
    const res = createMockRes();
    await handleProcessFeedbackQueue(
      {
        method: 'POST',
        headers: { authorization: 'Bearer cron-secret-en' },
        body: { job: 'followup' }
      },
      res,
      { db: baseDb, fetchImpl, now: fixedNow }
    );

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.sent, 1);
    assert.equal(sentPayload.template.components[0].type, 'header');
    assert.deepEqual(
      sentPayload.template.components[1].parameters.map((p) => p.text),
      ['KAKUL', 'Overdue 1 Day', '21/12/2026', 'BHH-EN-1']
    );
    const buttons = sentPayload.template.components.filter((c) => c.type === 'button');
    assert.equal(buttons.length, 1);
    assert.equal(buttons[0].index, '0');
    assert.equal(buttons[0].parameters[0].text, 'followup/BHH-EN-1');
  } finally {
    if (prevTemplates === undefined) delete process.env.WHATSAPP_TEMPLATES;
    else process.env.WHATSAPP_TEMPLATES = prevTemplates;
    if (prevSecret === undefined) delete process.env.WHATSAPP_CRON_SECRET;
    else process.env.WHATSAPP_CRON_SECRET = prevSecret;
    if (prevFbBtn === undefined) delete process.env.WHATSAPP_FOLLOWUP_HAS_FEEDBACK_BUTTON;
    else process.env.WHATSAPP_FOLLOWUP_HAS_FEEDBACK_BUTTON = prevFbBtn;
  }
});

test('process-feedback-queue GET ?action=pricing-analytics enforces doctor auth and aggregates Meta costs', async () => {
  const prevToken = process.env.WHATSAPP_ACCESS_TOKEN;
  const prevWaba = process.env.WHATSAPP_BUSINESS_ACCOUNT_ID;
  const prevDr = process.env.DR_EMAIL_ID;
  process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
  process.env.WHATSAPP_BUSINESS_ACCOUNT_ID = '2696464920859628';
  process.env.DR_EMAIL_ID = "['dr.barmanhomeohall@gmail.com']";

  try {
    // Non-doctor denied
    const resDenied = createMockRes();
    await handleProcessFeedbackQueue(
      { method: 'GET', headers: {}, query: { action: 'pricing-analytics', days: '30' } },
      resDenied,
      { verifyBearerToken: async () => ({ email: 'someone@example.com' }) }
    );
    assert.equal(resDenied.statusCode, 403);

    // Doctor succeeds and aggregates categories & rates
    let capturedUrl = '';
    const fetchImpl = async (url) => {
      capturedUrl = String(url);
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            id: '2696464920859628',
            currency: 'INR',
            pricing_analytics: {
              data: [
                {
                  data_points: [
                    { start: 1798050600, end: 1798137000, country: 'IN', pricing_type: 'REGULAR', pricing_category: 'UTILITY', volume: 100, cost: 11.5 },
                    { start: 1798050600, end: 1798137000, country: 'IN', pricing_type: 'REGULAR', pricing_category: 'AUTHENTICATION', volume: 2, cost: 0.23 },
                    { start: 1798050600, end: 1798137000, country: 'IN', pricing_type: 'FREE_CUSTOMER_SERVICE', pricing_category: 'SERVICE', volume: 12, cost: 0 }
                  ]
                }
              ]
            }
          };
        }
      };
    };

    const resOk = createMockRes();
    await handleProcessFeedbackQueue(
      { method: 'GET', headers: {}, query: { action: 'pricing-analytics', days: '30' } },
      resOk,
      {
        verifyBearerToken: async () => ({ email: 'dr.barmanhomeohall@gmail.com' }),
        fetchImpl,
        nowMs: Date.parse('2026-12-26T00:00:00.000Z')
      }
    );

    assert.equal(resOk.statusCode, 200);
    assert.ok(capturedUrl.includes("metric_types(['VOLUME','COST'])"));
    assert.equal(resOk.body.currency, 'INR');
    assert.equal(resOk.body.totalVolume, 114);
    assert.equal(resOk.body.billableVolume, 102);
    assert.equal(resOk.body.freeVolume, 12);
    assert.equal(resOk.body.totalCost, 11.73);
    assert.equal(resOk.body.totalCostWithGst, Number((11.73 * 1.18).toFixed(4)));
    assert.equal(resOk.body.categories[0].category, 'UTILITY');
    assert.equal(resOk.body.categories[0].ratePerMsg, 0.115);
    assert.equal(resOk.body.categories[2].category, 'SERVICE');
    assert.equal(resOk.body.categories[2].ratePerMsg, 0);
  } finally {
    if (prevToken === undefined) delete process.env.WHATSAPP_ACCESS_TOKEN;
    else process.env.WHATSAPP_ACCESS_TOKEN = prevToken;
    if (prevWaba === undefined) delete process.env.WHATSAPP_BUSINESS_ACCOUNT_ID;
    else process.env.WHATSAPP_BUSINESS_ACCOUNT_ID = prevWaba;
    if (prevDr === undefined) delete process.env.DR_EMAIL_ID;
    else process.env.DR_EMAIL_ID = prevDr;
  }
});

test('process-feedback-queue pricing-analytics supports startAt with HALF_HOUR and falls back to DAILY on 400', async () => {
  const prevToken = process.env.WHATSAPP_ACCESS_TOKEN;
  const prevWaba = process.env.WHATSAPP_BUSINESS_ACCOUNT_ID;
  const prevDr = process.env.DR_EMAIL_ID;
  process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
  process.env.WHATSAPP_BUSINESS_ACCOUNT_ID = '2696464920859628';
  process.env.DR_EMAIL_ID = "['dr.barmanhomeohall@gmail.com']";

  try {
    const requestedUrls = [];
    const fetchImpl = async (url) => {
      const s = String(url);
      requestedUrls.push(s);
      if (s.includes('granularity(HALF_HOUR)')) {
        return {
          ok: false,
          status: 400,
          async json() { return { error: { message: 'HALF_HOUR not supported for range' } }; }
        };
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            currency: 'INR',
            pricing_analytics: {
              data: [
                {
                  data_points: [
                    { start: 1798050600, end: 1798137000, country: 'IN', pricing_type: 'REGULAR', pricing_category: 'MARKETING', volume: 7, cost: 6.0417 },
                    { start: 1798050600, end: 1798137000, country: 'IN', pricing_type: 'REGULAR', pricing_category: 'UTILITY', volume: 10, cost: 1.15 }
                  ]
                }
              ]
            }
          };
        }
      };
    };

    const startAtIso = '2026-12-23T05:46:39.000Z';
    const expectedStartUnix = Math.floor(Date.parse(startAtIso) / 1000);
    const res = createMockRes();
    await handleProcessFeedbackQueue(
      { method: 'GET', headers: {}, query: { action: 'pricing-analytics', days: '30', startAt: startAtIso } },
      res,
      {
        verifyBearerToken: async () => ({ email: 'dr.barmanhomeohall@gmail.com' }),
        fetchImpl,
        nowMs: Date.parse('2026-12-26T16:40:00.000Z')
      }
    );

    assert.equal(res.statusCode, 200);
    assert.equal(requestedUrls.length, 2);
    assert.ok(requestedUrls[0].includes(`start(${expectedStartUnix})`));
    assert.ok(requestedUrls[0].includes('granularity(HALF_HOUR)'));
    assert.ok(requestedUrls[1].includes('granularity(DAILY)'));
    assert.equal(res.body.granularity, 'DAILY');
    assert.equal(res.body.totalCost, 7.1917);
    assert.equal(res.body.totalCostWithGst, Number((7.1917 * 1.18).toFixed(4)));
  } finally {
    if (prevToken === undefined) delete process.env.WHATSAPP_ACCESS_TOKEN;
    else process.env.WHATSAPP_ACCESS_TOKEN = prevToken;
    if (prevWaba === undefined) delete process.env.WHATSAPP_BUSINESS_ACCOUNT_ID;
    else process.env.WHATSAPP_BUSINESS_ACCOUNT_ID = prevWaba;
    if (prevDr === undefined) delete process.env.DR_EMAIL_ID;
    else process.env.DR_EMAIL_ID = prevDr;
  }
});

test('process-feedback-queue pricing-analytics handles Vercel [action] query collision via req.url', async () => {
  const prevToken = process.env.WHATSAPP_ACCESS_TOKEN;
  const prevWaba = process.env.WHATSAPP_BUSINESS_ACCOUNT_ID;
  const prevDr = process.env.DR_EMAIL_ID;
  process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
  process.env.WHATSAPP_BUSINESS_ACCOUNT_ID = '2696464920859628';
  process.env.DR_EMAIL_ID = "['dr.barmanhomeohall@gmail.com']";

  try {
    const fetchImpl = async () => ({
      ok: true,
      status: 200,
      async json() {
        return { currency: 'INR', pricing_analytics: { data: [] } };
      }
    });

    const res = createMockRes();
    await handleProcessFeedbackQueue(
      {
        method: 'GET',
        url: '/api/whatsapp/process-feedback-queue?action=pricing-analytics&days=30&startAt=2026-12-26T17%3A42%3A19.683Z',
        headers: {},
        // Simulates Vercel overwriting req.query.action with the dynamic route segment
        query: { action: 'process-feedback-queue', days: '30', startAt: '2026-12-26T17:42:19.683Z' }
      },
      res,
      {
        verifyBearerToken: async () => ({ email: 'dr.barmanhomeohall@gmail.com' }),
        fetchImpl,
        nowMs: Date.parse('2026-12-27T16:00:00.000Z')
      }
    );

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.currency, 'INR');
  } finally {
    if (prevToken === undefined) delete process.env.WHATSAPP_ACCESS_TOKEN;
    else process.env.WHATSAPP_ACCESS_TOKEN = prevToken;
    if (prevWaba === undefined) delete process.env.WHATSAPP_BUSINESS_ACCOUNT_ID;
    else process.env.WHATSAPP_BUSINESS_ACCOUNT_ID = prevWaba;
    if (prevDr === undefined) delete process.env.DR_EMAIL_ID;
    else process.env.DR_EMAIL_ID = prevDr;
  }
});

test('handleWhatsAppCron enforces cron secret, validates job, and runs feedback/both', async () => {
  const prevSecret = process.env.WHATSAPP_CRON_SECRET;
  process.env.WHATSAPP_CRON_SECRET = 'test-cron-secret-123';

  try {
    // 1. Unauthorized without valid bearer secret
    const unauthRes = createMockRes();
    await handleWhatsAppCron({ method: 'POST', headers: {}, body: { job: 'feedback' }, query: {} }, unauthRes, {});
    assert.equal(unauthRes.statusCode, 401);

    // 2. Rejects invalid job name
    const badRes = createMockRes();
    await handleWhatsAppCron(
      { method: 'POST', headers: { authorization: 'Bearer test-cron-secret-123' }, body: { job: 'unknown' }, query: {} },
      badRes,
      {}
    );
    assert.equal(badRes.statusCode, 400);

    // 3. Runs job=feedback
    const db = createMockDb({
      clinic_config: {
        settings: { whatsappAutoFeedbackEnabled: false, whatsappAutoFollowupEnabled: false }
      }
    });
    const feedbackRes = createMockRes();
    await handleWhatsAppCron(
      { method: 'POST', headers: { authorization: 'Bearer test-cron-secret-123' }, body: { job: 'feedback' }, query: {} },
      feedbackRes,
      { db }
    );
    assert.equal(feedbackRes.statusCode, 200);
    assert.equal(feedbackRes.body.ok, true);
    assert.equal(feedbackRes.body.skipped, true);

    // 4. Runs job=both and returns combined feedback + followup summaries
    const bothRes = createMockRes();
    await handleWhatsAppCron(
      { method: 'POST', headers: { authorization: 'Bearer test-cron-secret-123' }, body: { job: 'both' }, query: {} },
      bothRes,
      { db }
    );
    assert.equal(bothRes.statusCode, 200);
    assert.equal(bothRes.body.ok, true);
    assert.equal(bothRes.body.job, 'both');
    assert.equal(bothRes.body.feedback.status, 200);
    assert.equal(bothRes.body.followup.status, 200);
  } finally {
    if (prevSecret === undefined) delete process.env.WHATSAPP_CRON_SECRET;
    else process.env.WHATSAPP_CRON_SECRET = prevSecret;
  }
});

test('webhook deduplicates repeated inbound msg.id, prevents duplicate push/forward, and still ACKs 200 on forward failure', async () => {
  const prevPhoneId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const prevToken = process.env.WHATSAPP_ACCESS_TOKEN;
  const prevAppSecret = process.env.META_APP_SECRET;
  process.env.WHATSAPP_PHONE_NUMBER_ID = '123456';
  process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
  process.env.META_APP_SECRET = TEST_WEBHOOK_SECRET;

  try {
    const logsById = new Map();
    const logs = [];
    let pushCalls = 0;
    let forwardCalls = 0;
    let throwForward = false;

    const db = {
      collection(name) {
        if (name === 'whatsapp_logs') {
          return {
            async add(entry) {
              const id = `auto-${logs.length + 1}`;
              logsById.set(id, entry);
              logs.push({ id, ...entry });
              return { id };
            },
            doc(id) {
              return {
                async create(entry) {
                  if (logsById.has(id)) {
                    const err = new Error(`Document already exists: ${id}`);
                    err.code = 6;
                    throw err;
                  }
                  logsById.set(id, entry);
                  logs.push({ id, ...entry });
                }
              };
            }
          };
        }
        if (name === 'staff_push_subscriptions') {
          return {
            where() { return this; },
            limit() { return this; },
            async get() {
              return {
                docs: [{ data: () => ({ fcmToken: 'tok-1' }), ref: { async delete() {} } }]
              };
            }
          };
        }
        if (name === 'clinic_config') {
          return {
            doc() {
              return {
                async get() {
                  return {
                    exists: true,
                    data: () => ({ whatsappForwardToPhone: '916900712477' })
                  };
                }
              };
            }
          };
        }
        throw new Error(`Unexpected collection: ${name}`);
      }
    };

    const messaging = {
      async send() {
        pushCalls += 1;
        return 'fcm-1';
      }
    };

    const fetchImpl = async () => {
      forwardCalls += 1;
      if (throwForward) throw new Error('Meta network blip');
      return {
        ok: true,
        status: 200,
        async json() { return { messages: [{ id: 'wamid.fwd.1' }] }; }
      };
    };

    const payloadFor = (msgId) => {
      const body = {
        object: 'whatsapp_business_account',
        entry: [{
          changes: [{
            value: {
              messages: [{
                id: msgId,
                from: '919876543210',
                type: 'text',
                text: { body: 'Hi' },
                timestamp: '1798311799'
              }]
            }
          }]
        }]
      };
      const { rawBody, signature } = signMetaPayload(body);
      return {
        req: { method: 'POST', headers: { 'x-hub-signature-256': signature }, body },
        rawBody
      };
    };

    // Deliver the exact same wamid 5 times (sequentially + concurrently)
    const callWebhook = async (msgId) => {
      const { req, rawBody } = payloadFor(msgId);
      const r = createMockRes();
      await handleWebhook(req, r, { db, messaging, fetchImpl, rawBody });
      return r;
    };
    const results = await Promise.all([
      callWebhook('wamid.dup.1'),
      callWebhook('wamid.dup.1'),
      callWebhook('wamid.dup.1')
    ]);
    for (const r of results) assert.equal(r.statusCode, 200);

    const r4 = await callWebhook('wamid.dup.1');
    assert.equal(r4.statusCode, 200);

    const inboundAfterDup = logs.filter((l) => l.type === 'webhook_inbound');
    assert.equal(inboundAfterDup.length, 1);
    assert.equal(pushCalls, 1);
    assert.equal(forwardCalls, 1);

    // Distinct wamid with identical text "Hi" IS logged, and throwing forward still ACKs 200
    throwForward = true;
    const r5 = await callWebhook('wamid.new.2');
    assert.equal(r5.statusCode, 200);
    assert.equal(logs.filter((l) => l.type === 'webhook_inbound').length, 2);
    assert.equal(pushCalls, 2);
    assert.equal(forwardCalls, 2);
  } finally {
    if (prevPhoneId === undefined) delete process.env.WHATSAPP_PHONE_NUMBER_ID;
    else process.env.WHATSAPP_PHONE_NUMBER_ID = prevPhoneId;
    if (prevToken === undefined) delete process.env.WHATSAPP_ACCESS_TOKEN;
    else process.env.WHATSAPP_ACCESS_TOKEN = prevToken;
    if (prevAppSecret === undefined) delete process.env.META_APP_SECRET;
    else process.env.META_APP_SECRET = prevAppSecret;
  }
});

test('process-feedback-queue ignores completed appointments older than lookback window', async () => {
  process.env.WHATSAPP_PHONE_NUMBER_ID = '123456';
  process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
  process.env.WHATSAPP_TEMPLATES = JSON.stringify([
    { type: 'feedback', template: 'feedback_survey_1', lang: 'en_US' }
  ]);
  process.env.WHATSAPP_CRON_SECRET = 'cron-secret-123';

  const nowMs = Date.parse('2026-12-27T12:00:00.000Z');
  const db = createMockDb({
    clinic_config: {
      settings: { whatsappAutoFeedbackEnabled: true }
    },
    appointments: {
      'BHH-2026-STALE': {
        id: 'BHH-2026-STALE',
        patientName: 'Old Visit',
        patientPhone: '9876543210',
        status: 'Completed',
        completedAt: '2026-12-20T12:00:00.000Z',
        whatsappOptIn: true
      },
      'BHH-2026-RECENT': {
        id: 'BHH-2026-RECENT',
        patientName: 'Recent Visit',
        patientPhone: '9876543211',
        status: 'Completed',
        completedAt: '2026-12-27T08:00:00.000Z',
        whatsappOptIn: true
      }
    }
  });

  const res = createMockRes();
  await handleProcessFeedbackQueue(
    {
      method: 'POST',
      headers: { authorization: 'Bearer cron-secret-123' }
    },
    res,
    {
      db,
      nowMs,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async json() {
          return { messages: [{ id: 'wamid.recent.1' }] };
        }
      })
    }
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.lookbackHours, 72);
  assert.equal(res.body.processed, 1);
  assert.equal(res.body.sent, 1);
  assert.equal(db.store.appointments['BHH-2026-STALE'].whatsappFeedbackSentAt, undefined);
  assert.ok(db.store.appointments['BHH-2026-RECENT'].whatsappFeedbackSentAt);
});

test('followupRemindersHandler skips duplicate runs on the same IST day unless forced or dryRun', async () => {
  process.env.WHATSAPP_PHONE_NUMBER_ID = '123456';
  process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
  process.env.WHATSAPP_TEMPLATES = JSON.stringify([
    { type: 'followup', template: 'follow_up_as', lang: 'en' }
  ]);

  let appointmentScans = 0;
  const baseDb = createMockDb({
    clinic_config: {
      settings: { whatsappAutoFollowupEnabled: true, whatsappFollowupReminderDays: [0] }
    },
    appointments: {}
  });
  const origCollection = baseDb.collection.bind(baseDb);
  baseDb.collection = (name) => {
    if (name === 'appointments') {
      const col = origCollection(name);
      return {
        ...col,
        where(...args) {
          const q = col.where(...args);
          const origGet = q.get.bind(q);
          q.get = async () => {
            appointmentScans += 1;
            return origGet();
          };
          return q;
        }
      };
    }
    return origCollection(name);
  };

  const now = new Date('2026-12-27T05:00:00.000Z'); // 10:30 AM IST

  // 1st run scans appointments and records lastRunDateIst
  const r1 = createMockRes();
  await handleProcessFollowupReminders({ method: 'POST', body: {} }, r1, { db: baseDb, now });
  assert.equal(r1.statusCode, 200);
  assert.equal(appointmentScans, 1);
  assert.equal(baseDb.store.clinic_private.whatsapp_followup_state.lastRunDateIst, '2026-12-27');

  // 2nd run same IST day skips immediately without scanning appointments
  const r2 = createMockRes();
  await handleProcessFollowupReminders({ method: 'POST', body: {} }, r2, { db: baseDb, now });
  assert.equal(r2.statusCode, 200);
  assert.equal(r2.body.skipped, true);
  assert.equal(r2.body.reason, 'already_ran_today');
  assert.equal(appointmentScans, 1);

  // dryRun bypasses daily guard
  const r3 = createMockRes();
  await handleProcessFollowupReminders({ method: 'POST', body: { dryRun: true } }, r3, { db: baseDb, now });
  assert.equal(r3.statusCode, 200);
  assert.equal(appointmentScans, 2);

  // force=true bypasses daily guard
  const r4 = createMockRes();
  await handleProcessFollowupReminders({ method: 'POST', body: { force: true } }, r4, { db: baseDb, now });
  assert.equal(r4.statusCode, 200);
  assert.equal(appointmentScans, 3);
});

function createDocStoreMockDb(initialDocs = {}) {
  const docs = new Map(Object.entries(initialDocs));
  const makeRef = (id) => ({
    id,
    async get() {
      const data = docs.get(id);
      return { exists: Boolean(data), id, data: () => data, ref: makeRef(id) };
    },
    async set(patch, opts) {
      const prev = opts?.merge ? (docs.get(id) || {}) : {};
      docs.set(id, { ...prev, ...patch });
    }
  });
  return {
    docs,
    collection(name) {
      if (name !== 'whatsapp_logs') throw new Error(`unexpected collection ${name}`);
      return {
        doc: makeRef,
        async add(entry) {
          const id = `rand_${docs.size + 1}`;
          docs.set(id, entry);
          return makeRef(id);
        },
        where(field, op, value) {
          return {
            limit() {
              return {
                async get() {
                  const matched = [];
                  for (const [id, data] of docs.entries()) {
                    if (op === '==' && data[field] === value) {
                      matched.push({ id, data: () => data, ref: makeRef(id) });
                    }
                  }
                  return { docs: matched };
                }
              };
            }
          };
        }
      };
    }
  };
}

test('writeWhatsAppLog and upsertWhatsAppStatusLog merge lifecycle events into one doc keeping bookingId', async () => {
  const wamid = 'wamid.HBgMOTE5Mzk0MTU0MDkwFQIAERgSMTI0NDRDRjlCRUY4NDlGRDdGAA==';
  const db = createDocStoreMockDb();

  // Case 1: Normal flow (sent -> delivered -> read) merges into single deterministic doc
  await writeWhatsAppLog(db, {
    type: 'booking_confirmation',
    bookingId: 'BHH-1226-07088',
    to: '919394154090',
    templateName: 'bhh_confirmation_as',
    languageCode: 'en',
    status: 'sent',
    messageId: wamid
  });

  await upsertWhatsAppStatusLog(db, {
    type: 'webhook_status',
    messageId: wamid,
    recipientId: '919394154090',
    status: 'delivered',
    timestamp: '1798370000'
  });

  await upsertWhatsAppStatusLog(db, {
    type: 'webhook_status',
    messageId: wamid,
    recipientId: '919394154090',
    status: 'read',
    timestamp: '1798370120'
  });

  // Out-of-order late `sent` webhook must not downgrade `read`
  await upsertWhatsAppStatusLog(db, {
    type: 'webhook_status',
    messageId: wamid,
    recipientId: '919394154090',
    status: 'sent',
    timestamp: '1798369990'
  });

  assert.equal(db.docs.size, 1);
  const saved = db.docs.get(toOutboundLogDocId(wamid));
  assert.equal(saved.type, 'booking_confirmation');
  assert.equal(saved.bookingId, 'BHH-1226-07088');
  assert.equal(saved.templateName, 'bhh_confirmation_as');
  assert.equal(saved.status, 'read');
  assert.equal(saved.sentAt, new Date(1798369990 * 1000).toISOString());
  assert.equal(saved.deliveredAt, new Date(1798370000 * 1000).toISOString());
  assert.equal(saved.readAt, new Date(1798370120 * 1000).toISOString());

  // Case 2: Legacy random-ID doc is updated in-place instead of spawning an orphaned webhook_status doc
  const legacyWamid = 'wamid.legacy_001';
  const legacyDb = createDocStoreMockDb({
    legacyDocId1: {
      type: 'booking_confirmation',
      bookingId: 'BHH-1226-07089',
      templateName: 'bhh_confirmation_as',
      status: 'sent',
      messageId: legacyWamid,
      createdAt: '2026-12-27T08:00:00.000Z'
    }
  });
  await upsertWhatsAppStatusLog(legacyDb, {
    type: 'webhook_status',
    messageId: legacyWamid,
    status: 'failed',
    timestamp: '1798370200',
    error: '131026: Message undeliverable'
  });
  assert.equal(legacyDb.docs.size, 1);
  const legacyUpdated = legacyDb.docs.get('legacyDocId1');
  assert.equal(legacyUpdated.bookingId, 'BHH-1226-07089');
  assert.equal(legacyUpdated.status, 'failed');
  assert.equal(legacyUpdated.failedAt, new Date(1798370200 * 1000).toISOString());
  assert.equal(legacyUpdated.error, '131026: Message undeliverable');

  // Case 3: Webhook beats send handler (race condition)
  const raceWamid = 'wamid.race_001';
  const raceDb = createDocStoreMockDb();
  await upsertWhatsAppStatusLog(raceDb, {
    type: 'webhook_status',
    messageId: raceWamid,
    status: 'delivered',
    timestamp: '1798370300'
  });
  await writeWhatsAppLog(raceDb, {
    type: 'feedback_request',
    bookingId: 'BHH-1226-07090',
    templateName: 'bhh_feedback_as',
    status: 'sent',
    messageId: raceWamid
  });
  assert.equal(raceDb.docs.size, 1);
  const raceSaved = raceDb.docs.get(toOutboundLogDocId(raceWamid));
  assert.equal(raceSaved.type, 'feedback_request');
  assert.equal(raceSaved.bookingId, 'BHH-1226-07090');
  assert.equal(raceSaved.status, 'delivered');
  assert.equal(raceSaved.deliveredAt, new Date(1798370300 * 1000).toISOString());
  assert.ok(raceSaved.sentAt);
});

test('process-followup-reminders uses Assamese status label when clinicSettings.whatsappDefaultLang is as', async () => {
  const prevTemplates = process.env.WHATSAPP_TEMPLATES;
  const prevPhone = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const prevToken = process.env.WHATSAPP_ACCESS_TOKEN;
  process.env.WHATSAPP_PHONE_NUMBER_ID = '123456';
  process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
  process.env.WHATSAPP_TEMPLATES = JSON.stringify([
    { type: 'followup', template: 'bhh_appointment_reminder', lang: 'en' }
  ]);

  const fixedNow = new Date('2026-12-22T04:30:00.000Z');
  const baseDb = createMockDb({
    clinic_config: {
      settings: {
        whatsappAutoFollowupEnabled: true,
        whatsappDefaultLang: 'as',
        whatsappFollowupReminderDays: [-1],
        whatsappSelectedTemplates: { followup: 'bhh_appointment_reminder' }
      }
    },
    appointments: {
      'BHH-AS-1': {
        id: 'BHH-AS-1',
        patientName: 'KAKUL',
        patientPhone: '9200000001',
        date: '2026-12-14', // +7 = 2026-12-21 (-1 day overdue)
        status: 'Completed',
        prescription: { followUp: { val: 7, unit: 'days', enabled: true } }
      }
    }
  });

  const origCollection = baseDb.collection.bind(baseDb);
  baseDb.collection = (name) => {
    const col = origCollection(name);
    if (name === 'appointments') {
      col.get = async () => ({
        docs: Object.entries(baseDb.store.appointments).map(([id, data]) => ({
          id,
          data: () => data,
          ref: { async update() {} }
        }))
      });
    }
    return col;
  };

  let sentPayload = null;
  const fetchImpl = async (url, opts) => {
    if (String(url).endsWith('/messages')) {
      sentPayload = JSON.parse(opts.body);
      return { ok: true, status: 200, async json() { return { messages: [{ id: 'wamid.as.1' }] }; } };
    }
    return { ok: false, status: 404, async json() { return {}; } };
  };

  try {
    const res = createMockRes();
    await handleProcessFollowupReminders(
      { method: 'POST', body: { force: true } },
      res,
      { db: baseDb, fetchImpl, now: fixedNow }
    );

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.sent, 1);
    assert.equal(sentPayload.template.name, 'bhh_appointment_reminder');
    assert.equal(sentPayload.template.language.code, 'en');
    assert.equal(sentPayload.template.components[0].type, 'header');
    assert.equal(sentPayload.template.components[1].parameters[1].text, "১ দিন উকলি গ'ল");
  } finally {
    if (prevTemplates === undefined) delete process.env.WHATSAPP_TEMPLATES;
    else process.env.WHATSAPP_TEMPLATES = prevTemplates;
    if (prevPhone === undefined) delete process.env.WHATSAPP_PHONE_NUMBER_ID;
    else process.env.WHATSAPP_PHONE_NUMBER_ID = prevPhone;
    if (prevToken === undefined) delete process.env.WHATSAPP_ACCESS_TOKEN;
    else process.env.WHATSAPP_ACCESS_TOKEN = prevToken;
  }
});

test('resolveTemplateTargets uses clinicSettings template name and language directly even without WHATSAPP_TEMPLATES', () => {
  const prevTemplates = process.env.WHATSAPP_TEMPLATES;
  delete process.env.WHATSAPP_TEMPLATES;

  try {
    const targets = resolveTemplateTargets('followup', {
      whatsappSelectedTemplates: { followup: 'bhh_appointment_reminder' },
      whatsappSelectedTemplateLangs: { followup: 'en_US' }
    });
    assert.deepEqual(targets, [
      { templateName: 'bhh_appointment_reminder', languageCode: 'en_US' }
    ]);

    process.env.WHATSAPP_TEMPLATES = JSON.stringify([
      { type: 'followup', template: 'wrong_env_name', lang: 'en' }
    ]);
    assert.throws(
      () => resolveTemplateTargets('followup', {
        whatsappSelectedTemplates: { followup: 'custom_without_lang' }
      }),
      /requires a Meta language code in Clinic Settings/
    );
  } finally {
    if (prevTemplates === undefined) delete process.env.WHATSAPP_TEMPLATES;
    else process.env.WHATSAPP_TEMPLATES = prevTemplates;
  }
});

test('detectAutoOptOutKeyword matches exact STOP and UNSUBSCRIBE commands only', () => {
  assert.equal(detectAutoOptOutKeyword('STOP'), true);
  assert.equal(detectAutoOptOutKeyword('  stop. '), true);
  assert.equal(detectAutoOptOutKeyword('UNSUBSCRIBE!'), true);
  assert.equal(detectAutoOptOutKeyword('Please do not stop my medicine'), false);
  assert.equal(detectAutoOptOutKeyword('Hello doctor'), false);
});

test('outbound WhatsApp handlers skip and log skipped_opted_out when phone is in clinic_private/whatsapp_opt_outs', async () => {
  const db = createMockDb({
    clinic_config: {
      settings: {
        whatsappAutoBookingEnabled: true,
        whatsappAutoFeedbackEnabled: true,
        whatsappAutoFollowupEnabled: true,
        whatsappFollowupReminderDays: [-1]
      }
    },
    appointments: {
      'BHH-35382': {
        id: 'BHH-35382',
        patientName: 'Kabita Das',
        patientPhone: '9876543210',
        date: '2026-12-20',
        timeSlot: '11:00 AM',
        status: 'Completed',
        prescription: { followUp: { enabled: true, val: 7, unit: 'days' } }
      }
    }
  });
  db.store.clinic_private = {
    whatsapp_opt_outs: {
      optOuts: {
        9876543210: { reason: 'wrong_number', updatedAt: '2026-12-28T08:00:00.000Z' }
      }
    }
  };

  let fetchCalls = 0;
  const fetchImpl = async () => {
    fetchCalls += 1;
    throw new Error('Meta API should not be called for opted-out phones');
  };

  // 1. Booking confirmation
  const res1 = createMockRes();
  await handleBookingConfirmation(
    { method: 'POST', headers: {}, body: { bookingId: 'BHH-35382' } },
    res1,
    { db, fetchImpl }
  );
  assert.equal(res1.statusCode, 200);
  assert.equal(res1.body.skipped, true);
  assert.equal(res1.body.reason, 'skipped_opted_out');

  // 2. Feedback request
  const res2 = createMockRes();
  await handleFeedbackRequest(
    { method: 'POST', headers: {}, body: { bookingId: 'BHH-35382' } },
    res2,
    { db, fetchImpl }
  );
  assert.equal(res2.statusCode, 200);
  assert.equal(res2.body.skipped, true);
  assert.equal(res2.body.reason, 'skipped_opted_out');

  // 3. Follow-up reminder cron
  const res3 = createMockRes();
  await handleProcessFollowupReminders(
    { method: 'POST', headers: {}, body: { force: true } },
    res3,
    { db, fetchImpl, now: new Date('2026-12-28T04:30:00.000Z') }
  );
  assert.equal(res3.statusCode, 200);
  assert.equal(res3.body.sent, 0);
  assert.equal(res3.body.skipped, 1);

  assert.equal(fetchCalls, 0);
  assert.equal(db.store.whatsapp_logs.length, 3);
  assert.ok(db.store.whatsapp_logs.every((l) => l.status === 'skipped_opted_out'));
});

test('webhookHandler auto-records STOP replies into clinic_private/whatsapp_opt_outs', async () => {
  const prevAppSecret = process.env.META_APP_SECRET;
  process.env.META_APP_SECRET = TEST_WEBHOOK_SECRET;
  try {
    const db = createMockDb({
      clinic_config: { settings: {} }
    });
    const body = {
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              value: {
                messages: [
                  {
                    id: 'wamid.stop123',
                    from: '919988776655',
                    type: 'text',
                    text: { body: 'STOP' },
                    timestamp: '1766900000'
                  }
                ]
              }
            }
          ]
        }
      ]
    };
    const { rawBody, signature } = signMetaPayload(body);
    const res = createMockRes();
    await handleWebhook(
      {
        method: 'POST',
        headers: { 'x-hub-signature-256': signature },
        body
      },
      res,
      {
        db,
        rawBody,
        fetchImpl: async () => ({ ok: true, json: async () => ({}) })
      }
    );

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.received, true);
    const optOuts = db.store.clinic_private?.whatsapp_opt_outs?.optOuts;
    assert.ok(optOuts?.['9988776655']);
    assert.equal(optOuts['9988776655'].reason, 'opted_out');
    assert.equal(optOuts['9988776655'].autoDetected, true);
  } finally {
    if (prevAppSecret === undefined) delete process.env.META_APP_SECRET;
    else process.env.META_APP_SECRET = prevAppSecret;
  }
});

test('webhook rejects unsigned, tampered, malformed, and unconfigured POST payloads', async () => {
  const prevAppSecret = process.env.META_APP_SECRET;
  try {
    const db = createMockDb();
    const body = { object: 'whatsapp_business_account', entry: [] };
    const { rawBody, signature } = signMetaPayload(body);

    // Unconfigured secret -> 503
    delete process.env.META_APP_SECRET;
    const res503 = createMockRes();
    await handleWebhook({ method: 'POST', headers: { 'x-hub-signature-256': signature }, body }, res503, { db, rawBody });
    assert.equal(res503.statusCode, 503);

    // Missing signature -> 401
    process.env.META_APP_SECRET = TEST_WEBHOOK_SECRET;
    const resNoSig = createMockRes();
    await handleWebhook({ method: 'POST', headers: {}, body }, resNoSig, { db, rawBody });
    assert.equal(resNoSig.statusCode, 401);

    // Malformed signature -> 401
    const resBadFmt = createMockRes();
    await handleWebhook({ method: 'POST', headers: { 'x-hub-signature-256': 'sha256=not-hex' }, body }, resBadFmt, { db, rawBody });
    assert.equal(resBadFmt.statusCode, 401);

    // Wrong secret -> 401
    const wrongSig = signMetaPayload(body, 'different-secret-0123456789abcdef').signature;
    const resWrong = createMockRes();
    await handleWebhook({ method: 'POST', headers: { 'x-hub-signature-256': wrongSig }, body }, resWrong, { db, rawBody });
    assert.equal(resWrong.statusCode, 401);

    // Tampered body -> 401
    const tamperedRaw = Buffer.from(JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: '1' }] }), 'utf8');
    const resTampered = createMockRes();
    await handleWebhook({ method: 'POST', headers: { 'x-hub-signature-256': signature }, body }, resTampered, { db, rawBody: tamperedRaw });
    assert.equal(resTampered.statusCode, 401);

    // Missing rawBody -> 401 (does not re-serialize parsed object)
    const resNoRaw = createMockRes();
    await handleWebhook({ method: 'POST', headers: { 'x-hub-signature-256': signature }, body }, resNoRaw, { db });
    assert.equal(resNoRaw.statusCode, 401);

    // Valid raw bytes with extra whitespace still pass (proves HMAC uses exact raw bytes)
    const spacedRaw = Buffer.from('{ "object": "whatsapp_business_account", "entry": [] }\n', 'utf8');
    const spacedSig = signMetaPayload(spacedRaw).signature;
    const resSpaced = createMockRes();
    await handleWebhook({ method: 'POST', headers: { 'x-hub-signature-256': spacedSig } }, resSpaced, { db, rawBody: spacedRaw });
    assert.equal(resSpaced.statusCode, 200);
    assert.equal(verifyMetaWebhookSignature({ rawBody: spacedRaw, signatureHeader: spacedSig, appSecret: TEST_WEBHOOK_SECRET }).ok, true);

    // Signed invalid JSON -> 400 (unsigned invalid JSON -> 401)
    const badJsonRaw = Buffer.from('{not-json', 'utf8');
    const resUnsignedBadJson = createMockRes();
    await handleWebhook({ method: 'POST', headers: {} }, resUnsignedBadJson, { db, rawBody: badJsonRaw });
    assert.equal(resUnsignedBadJson.statusCode, 401);

    const badJsonSig = signMetaPayload(badJsonRaw).signature;
    const resSignedBadJson = createMockRes();
    await handleWebhook({ method: 'POST', headers: { 'x-hub-signature-256': badJsonSig } }, resSignedBadJson, { db, rawBody: badJsonRaw });
    assert.equal(resSignedBadJson.statusCode, 400);
  } finally {
    if (prevAppSecret === undefined) delete process.env.META_APP_SECRET;
    else process.env.META_APP_SECRET = prevAppSecret;
  }
});

test('buildAutoTemplateComponents matches live Meta schema, honors saved paramMap, sanitizes text, and fails strictly on unmapped placeholders', () => {
  // 1. Follow-up template with NO header, 4 body params, 1 dynamic URL button (fixes #132018!)
  const noHeaderSchema = {
    templateName: 'bhh_appointment_reminder_as',
    languageCode: 'en',
    status: 'APPROVED',
    parameterFormat: 'POSITIONAL',
    components: [
      { type: 'BODY', text: 'নমস্কাৰ {{1}}, আপোনাৰ পৰৱৰ্তী ভিজিট {{2}} ({{3}})। ID: {{4}}' },
      {
        type: 'BUTTONS',
        buttons: [
          { type: 'URL', text: 'Rebook', url: 'https://barmanhomoeohall.in/booking/{{1}}' },
          { type: 'PHONE_NUMBER', text: 'Call Clinic', phone_number: '+916900712477' }
        ]
      }
    ]
  };
  const inspected = inspectTemplateSchema(noHeaderSchema);
  assert.equal(inspected.header.format, 'NONE');
  assert.deepEqual(inspected.body.placeholders, ['1', '2', '3', '4']);
  assert.equal(inspected.buttons.length, 2);
  assert.equal(inspected.buttons[0].isDynamic, true);
  assert.equal(inspected.buttons[1].isDynamic, false);

  const suggested = suggestTemplateParamMap(inspected, 'followup');
  assert.deepEqual(suggested, {
    header: [],
    body: ['patientName', 'statusLabel', 'targetDate', 'bookingId'],
    buttons: { '0': 'followupUrlSuffix' }
  });

  // Saved custom order + static custom text + newline sanitization
  const built = buildAutoTemplateComponents({
    schema: noHeaderSchema,
    kind: 'followup',
    paramMap: {
      header: [],
      body: ['patientName', 'custom:Barman\nHomoeo     Hall', 'targetDate', 'bookingId'],
      buttons: { '0': 'followupUrlSuffix' }
    },
    context: {
      apt: { id: 'BHH-65830', patientName: 'Latika\tDas', patientPhone: '918011912300' },
      statusLabel: 'Due Today',
      targetDateStr: '2026-12-29',
      clinicSettings: { dateFormat: 'DD/MM/YYYY' }
    }
  });
  assert.equal(built.components.some((c) => c.type === 'header'), false);
  assert.equal(built.components.length, 2);
  assert.deepEqual(
    built.components[0].parameters.map((p) => p.text),
    ['Latika Das', 'Barman Homoeo Hall', '29/12/2026', 'BHH-65830']
  );
  assert.equal(built.components[1].type, 'button');
  assert.equal(built.components[1].parameters[0].text, 'followup/BHH-65830');

  // 2. NAMED parameter template support
  const namedSchema = {
    templateName: 'bhh_followup_named',
    languageCode: 'en',
    status: 'APPROVED',
    parameterFormat: 'NAMED',
    components: [
      { type: 'HEADER', format: 'TEXT', text: 'Hello {{patient_name}}' },
      { type: 'BODY', text: 'Your follow-up is due on {{due_date}} for {{booking_id}}.' }
    ]
  };
  const namedInspected = inspectTemplateSchema(namedSchema);
  assert.equal(namedInspected.parameterFormat, 'NAMED');
  const namedSuggested = suggestTemplateParamMap(namedInspected, 'followup');
  assert.deepEqual(namedSuggested.body, { due_date: 'targetDate', booking_id: 'bookingId' });
  const namedBuilt = buildAutoTemplateComponents({
    schema: namedSchema,
    kind: 'followup',
    paramMap: namedSuggested,
    context: {
      apt: { id: 'BHH-100', patientName: 'Bipul Kalita' },
      targetDateStr: '2026-12-30',
      clinicSettings: { dateFormat: 'DD/MM/YYYY' }
    }
  });
  assert.deepEqual(namedBuilt.components[0].parameters, [
    { type: 'text', parameter_name: 'patient_name', text: 'Bipul Kalita' }
  ]);
  assert.deepEqual(namedBuilt.components[1].parameters, [
    { type: 'text', parameter_name: 'due_date', text: '30/12/2026' },
    { type: 'text', parameter_name: 'booking_id', text: 'BHH-100' }
  ]);

  // 3. OTP template with COPY_CODE button
  const otpSchema = {
    templateName: 'bhh_otp',
    languageCode: 'en_US',
    status: 'APPROVED',
    components: [
      { type: 'BODY', text: 'Your OTP is {{1}} for {{2}}.' },
      { type: 'BUTTONS', buttons: [{ type: 'COPY_CODE', text: 'Copy Code' }] }
    ]
  };
  const otpBuilt = buildAutoTemplateComponents({
    schema: otpSchema,
    kind: 'otp',
    context: { otp: '482910', purpose: 'Login' }
  });
  assert.equal(otpBuilt.components[1].sub_type, 'copy_code');
  assert.deepEqual(otpBuilt.components[1].parameters, [
    { type: 'coupon_code', coupon_code: '482910' }
  ]);

  // 3b. 4-param delayed feedback template (e.g. bhh_feedbak_nth_days_as) auto-maps afterDays to {{4}}
  const nthDaySchema = {
    templateName: 'bhh_feedbak_nth_days_as',
    languageCode: 'en',
    status: 'APPROVED',
    components: [
      { type: 'BODY', text: 'নমস্কাৰ {{1}}, ID: {{2}}, তাৰিখ: {{3}} ({{4}} দিন হ\'ল)' },
      { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Share', url: 'https://barmanhomoeohall.in/feedback/{{1}}' }] }
    ]
  };
  const nthDayBuilt = buildAutoTemplateComponents({
    schema: nthDaySchema,
    kind: 'feedback',
    context: {
      apt: { id: 'BHH-20', patientName: 'Latika Das', date: '2026-12-11', timeSlot: '10:30 AM' },
      rxShareToken: 'AbCdEf123456',
      afterDays: 20,
      clinicSettings: { dateFormat: 'DD/MM/YYYY' }
    }
  });
  assert.deepEqual(
    nthDayBuilt.components[0].parameters.map((p) => p.text),
    ['Latika Das', 'BHH-20', '11/12/2026 at 10:30 AM', '20']
  );

  // 4. Strict failure on unmapped 5th body placeholder (never sends '-')
  const fiveParamSchema = {
    templateName: 'bhh_5_params',
    languageCode: 'en',
    components: [{ type: 'BODY', text: '{{1}} {{2}} {{3}} {{4}} {{5}}' }]
  };
  assert.throws(
    () => buildAutoTemplateComponents({
      schema: fiveParamSchema,
      kind: 'followup',
      context: {
        apt: { id: 'BHH-1', patientName: 'Test' },
        statusLabel: 'Due Today',
        targetDateStr: '2026-12-29'
      }
    }),
    /body \{\{5\}\}, which has no mapped parameter/
  );

  // 5. Strict failure on unsupported header format (VIDEO)
  assert.throws(
    () => buildAutoTemplateComponents({
      schema: {
        templateName: 'bad_video_tpl',
        languageCode: 'en',
        components: [
          { type: 'HEADER', format: 'VIDEO' },
          { type: 'BODY', text: 'Hi {{1}}' }
        ]
      },
      kind: 'booking',
      context: { apt: { id: 'BHH-1', patientName: 'Test' } }
    }),
    /unsupported header format "VIDEO"/
  );

  // 6. Sanitizer helper
  assert.equal(sanitizeTemplateParam('  Hello\r\nworld\t\tfoo     bar  '), 'Hello world foo bar');
});

test('getCachedMetaTemplateSchemaWithMeta refreshes legacy body-only cache docs and sendTemplateMessageWithAutoParams retries once on #132018', async () => {
  clearMetaTemplateCache();
  const prevTemplates = process.env.WHATSAPP_TEMPLATES;
  const prevWaba = process.env.WHATSAPP_BUSINESS_ACCOUNT_ID;
  const prevPhone = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const prevToken = process.env.WHATSAPP_ACCESS_TOKEN;
  delete process.env.WHATSAPP_TEMPLATES;
  process.env.WHATSAPP_BUSINESS_ACCOUNT_ID = 'waba-123';
  process.env.WHATSAPP_PHONE_NUMBER_ID = 'phone-123';
  process.env.WHATSAPP_ACCESS_TOKEN = 'token-123';

  try {
    const db = createMockDb({
      [TEMPLATE_CACHE_COLLECTION]: {
        'bhh_appointment_reminder_as__en': {
          templateName: 'bhh_appointment_reminder_as',
          languageCode: 'en',
          bodyText: 'Old body {{1}}',
          fetchedAtMs: Date.now()
          // intentionally no `components` field (legacy cache doc!)
        }
      }
    });

    let schemaFetches = 0;
    let sendCalls = 0;
    const sentPayloads = [];
    const fetchImpl = async (url, opts) => {
      const u = String(url);
      if (u.includes('/message_templates')) {
        schemaFetches += 1;
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              data: [
                {
                  name: 'bhh_appointment_reminder_as',
                  language: 'en',
                  status: 'APPROVED',
                  parameter_format: 'POSITIONAL',
                  components: schemaFetches === 1
                    ? [{ type: 'BODY', text: 'Hi {{1}}, {{2}} on {{3}} ({{4}})' }]
                    : [{ type: 'BODY', text: 'Hi {{1}}, {{2}}' }]
                }
              ]
            };
          }
        };
      }
      if (u.endsWith('/messages')) {
        sendCalls += 1;
        sentPayloads.push(JSON.parse(opts.body));
        if (sendCalls === 1) {
          return {
            ok: false,
            status: 400,
            async json() {
              return { error: { code: 132018, message: 'Parameter mismatch' } };
            }
          };
        }
        return {
          ok: true,
          status: 200,
          async json() {
            return { messages: [{ id: 'wamid.retry.ok' }] };
          }
        };
      }
      return { ok: false, status: 404, async json() { return {}; } };
    };

    // Legacy body-only cache doc must trigger a fresh Meta fetch
    const firstLookup = await getCachedMetaTemplateSchemaWithMeta({
      db,
      templateName: 'bhh_appointment_reminder_as',
      languageCode: 'en',
      fetchImpl
    });
    assert.equal(schemaFetches, 1);
    assert.equal(firstLookup.fromCache, false);
    assert.equal(Array.isArray(firstLookup.schema?.components), true);

    // Next send uses cached schema, gets #132018, refreshes once, and succeeds with 2 params
    const { result, resolved } = await sendTemplateMessageWithAutoParams({
      to: '918011912300',
      templateName: 'bhh_appointment_reminder_as',
      languageCode: 'en',
      kind: 'followup',
      db,
      fetchImpl,
      clinicSettings: { dateFormat: 'DD/MM/YYYY' },
      apt: { id: 'BHH-65830', patientName: 'Latika Das' },
      statusLabel: 'Due Today',
      targetDateStr: '2026-12-29'
    });
    assert.equal(schemaFetches, 2);
    assert.equal(sendCalls, 2);
    assert.equal(result.ok, true);
    assert.equal(sentPayloads[0].template.components[0].parameters.length, 4);
    assert.equal(sentPayloads[1].template.components[0].parameters.length, 2);
    assert.equal(resolved.mode, 'auto');
  } finally {
    clearMetaTemplateCache();
    if (prevTemplates === undefined) delete process.env.WHATSAPP_TEMPLATES;
    else process.env.WHATSAPP_TEMPLATES = prevTemplates;
    if (prevWaba === undefined) delete process.env.WHATSAPP_BUSINESS_ACCOUNT_ID;
    else process.env.WHATSAPP_BUSINESS_ACCOUNT_ID = prevWaba;
    if (prevPhone === undefined) delete process.env.WHATSAPP_PHONE_NUMBER_ID;
    else process.env.WHATSAPP_PHONE_NUMBER_ID = prevPhone;
    if (prevToken === undefined) delete process.env.WHATSAPP_ACCESS_TOKEN;
    else process.env.WHATSAPP_ACCESS_TOKEN = prevToken;
  }
});

test('GET /api/whatsapp/booking-confirmation works without WHATSAPP_TEMPLATES and ?view=template-schema enforces doctor auth', async () => {
  clearMetaTemplateCache();
  const prevTemplates = process.env.WHATSAPP_TEMPLATES;
  const prevWaba = process.env.WHATSAPP_BUSINESS_ACCOUNT_ID;
  const prevToken = process.env.WHATSAPP_ACCESS_TOKEN;
  const prevDr = process.env.DR_EMAIL_ID;
  delete process.env.WHATSAPP_TEMPLATES;
  process.env.WHATSAPP_BUSINESS_ACCOUNT_ID = 'waba-123';
  process.env.WHATSAPP_ACCESS_TOKEN = 'token-123';
  process.env.DR_EMAIL_ID = "['dr.barmanhomeohall@gmail.com']";

  try {
    // Plain GET returns 200 with [] when WHATSAPP_TEMPLATES is unset
    const plainRes = createMockRes();
    await handleBookingConfirmation({ method: 'GET', headers: {}, query: {} }, plainRes, {});
    assert.equal(plainRes.statusCode, 200);
    assert.equal(plainRes.body.ok, true);
    assert.deepEqual(plainRes.body.templates, []);

    // Non-doctor caller rejected with 403
    const forbiddenRes = createMockRes();
    await handleBookingConfirmation(
      {
        method: 'GET',
        headers: {},
        query: { view: 'template-schema', name: 'bhh_appointment_reminder_as', lang: 'en', kind: 'followup' }
      },
      forbiddenRes,
      { verifyBearerToken: async () => ({ email: 'patient@example.com' }) }
    );
    assert.equal(forbiddenRes.statusCode, 403);

    // Authorized doctor gets inspected schema + suggestedMap + paramOptions
    const okRes = createMockRes();
    const db = createMockDb();
    await handleBookingConfirmation(
      {
        method: 'GET',
        headers: {},
        query: { view: 'template-schema', name: 'bhh_appointment_reminder_as', lang: 'en', kind: 'followup' }
      },
      okRes,
      {
        db,
        verifyBearerToken: async () => ({ email: 'dr.barmanhomeohall@gmail.com' }),
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          async json() {
            return {
              data: [
                {
                  name: 'bhh_appointment_reminder_as',
                  language: 'en',
                  status: 'APPROVED',
                  components: [
                    { type: 'BODY', text: 'Hi {{1}}, status {{2}}, date {{3}}, id {{4}}' }
                  ]
                }
              ]
            };
          }
        })
      }
    );
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.body.ok, true);
    assert.equal(okRes.body.schema.status, 'APPROVED');
    assert.deepEqual(okRes.body.suggestedMap.body, ['patientName', 'statusLabel', 'targetDate', 'bookingId']);
    assert.ok(Array.isArray(okRes.body.paramOptions) && okRes.body.paramOptions.length > 0);
  } finally {
    clearMetaTemplateCache();
    if (prevTemplates === undefined) delete process.env.WHATSAPP_TEMPLATES;
    else process.env.WHATSAPP_TEMPLATES = prevTemplates;
    if (prevWaba === undefined) delete process.env.WHATSAPP_BUSINESS_ACCOUNT_ID;
    else process.env.WHATSAPP_BUSINESS_ACCOUNT_ID = prevWaba;
    if (prevToken === undefined) delete process.env.WHATSAPP_ACCESS_TOKEN;
    else process.env.WHATSAPP_ACCESS_TOKEN = prevToken;
    if (prevDr === undefined) delete process.env.DR_EMAIL_ID;
    else process.env.DR_EMAIL_ID = prevDr;
  }
});

test('GET /api/whatsapp/booking-confirmation?view=templates lists APPROVED and PENDING templates with refresh bypass', async () => {
  const prevWaba = process.env.WHATSAPP_BUSINESS_ACCOUNT_ID;
  const prevToken = process.env.WHATSAPP_ACCESS_TOKEN;
  const prevDr = process.env.DR_EMAIL_ID;

  process.env.WHATSAPP_BUSINESS_ACCOUNT_ID = 'waba_test_list';
  process.env.WHATSAPP_ACCESS_TOKEN = 'test_token';
  process.env.DR_EMAIL_ID = JSON.stringify(['dr.barmanhomeohall@gmail.com']);
  clearMetaTemplateCache();

  let fetchCalls = 0;
  const fetchImpl = async () => {
    fetchCalls += 1;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        data: [
          {
            name: 'bhh_new_pending',
            language: 'en',
            status: 'PENDING',
            category: 'UTILITY',
            components: [{ type: 'BODY', text: 'Pending {{1}}' }]
          },
          {
            name: 'bhh_confirmation_as',
            language: 'en',
            status: 'APPROVED',
            category: 'UTILITY',
            components: [{ type: 'BODY', text: 'Hi {{1}} {{2}}' }]
          }
        ]
      })
    };
  };

  try {
    const deniedRes = createMockRes();
    await handleBookingConfirmation(
      { method: 'GET', query: { view: 'templates' }, headers: {} },
      deniedRes,
      { verifyBearerToken: async () => ({ email: 'patient@example.com' }), fetchImpl }
    );
    assert.equal(deniedRes.statusCode, 403);

    const okRes = createMockRes();
    await handleBookingConfirmation(
      { method: 'GET', query: { view: 'templates' }, headers: {} },
      okRes,
      { verifyBearerToken: async () => ({ email: 'dr.barmanhomeohall@gmail.com' }), fetchImpl }
    );
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.body.ok, true);
    assert.equal(okRes.body.count, 2);
    assert.equal(okRes.body.templates[0].name, 'bhh_confirmation_as');
    assert.equal(okRes.body.templates[0].status, 'APPROVED');
    assert.equal(okRes.body.templates[1].name, 'bhh_new_pending');
    assert.equal(okRes.body.templates[1].status, 'PENDING');
    assert.equal(fetchCalls, 1);

    const cachedRes = createMockRes();
    await handleBookingConfirmation(
      { method: 'GET', query: { view: 'templates' }, headers: {} },
      cachedRes,
      { verifyBearerToken: async () => ({ email: 'dr.barmanhomeohall@gmail.com' }), fetchImpl }
    );
    assert.equal(cachedRes.body.fromCache, true);
    assert.equal(fetchCalls, 1);

    const freshRes = createMockRes();
    await handleBookingConfirmation(
      { method: 'GET', query: { view: 'templates', refresh: '1' }, headers: {} },
      freshRes,
      { verifyBearerToken: async () => ({ email: 'dr.barmanhomeohall@gmail.com' }), fetchImpl }
    );
    assert.equal(freshRes.body.fromCache, false);
    assert.equal(fetchCalls, 2);
  } finally {
    clearMetaTemplateCache();
    if (prevWaba === undefined) delete process.env.WHATSAPP_BUSINESS_ACCOUNT_ID;
    else process.env.WHATSAPP_BUSINESS_ACCOUNT_ID = prevWaba;
    if (prevToken === undefined) delete process.env.WHATSAPP_ACCESS_TOKEN;
    else process.env.WHATSAPP_ACCESS_TOKEN = prevToken;
    if (prevDr === undefined) delete process.env.DR_EMAIL_ID;
    else process.env.DR_EMAIL_ID = prevDr;
  }
});

test('POST /api/whatsapp/send enforces auth and routes custom followup days/template with separate daily guard', async () => {
  const prevSecret = process.env.WHATSAPP_CRON_SECRET;
  const prevWaba = process.env.WHATSAPP_BUSINESS_ACCOUNT_ID;
  const prevToken = process.env.WHATSAPP_ACCESS_TOKEN;
  const prevPhone = process.env.WHATSAPP_PHONE_NUMBER_ID;

  process.env.WHATSAPP_CRON_SECRET = 'cron_secret_123';
  process.env.WHATSAPP_BUSINESS_ACCOUNT_ID = 'waba_test_send';
  process.env.WHATSAPP_ACCESS_TOKEN = 'test_token';
  process.env.WHATSAPP_PHONE_NUMBER_ID = '12345';
  clearMetaTemplateCache();

  try {
    const unauthRes = createMockRes();
    await handleSendWhatsApp(
      { method: 'POST', headers: {}, body: { process: 'followup', days: [0] } },
      unauthRes,
      { verifyBearerToken: async () => { throw Object.assign(new Error('Missing token'), { statusCode: 401 }); } }
    );
    assert.equal(unauthRes.statusCode, 401);

    const todayIst = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date());

    const savedState = { lastRunDateIst: todayIst };
    const db = {
      collection(name) {
        if (name === 'clinic_config') {
          return {
            doc() {
              return {
                get: async () => ({
                  exists: true,
                  data: () => ({
                    clinicSettings: {
                      whatsappAutoFollowupEnabled: true,
                      whatsappFollowupReminderDays: [0, -3, -7]
                    }
                  })
                })
              };
            }
          };
        }
        if (name === 'clinic_private') {
          return {
            doc(docId) {
              if (docId === 'whatsapp_followup_state') {
                return {
                  get: async () => ({ exists: true, data: () => savedState }),
                  set: async (data) => { Object.assign(savedState, data); },
                  update: async (data) => { Object.assign(savedState, data); }
                };
              }
              return { get: async () => ({ exists: false, data: () => ({}) }) };
            }
          };
        }
        if (name === 'appointments') {
          return {
            where() { return this; },
            orderBy() { return this; },
            limit() { return this; },
            get: async () => ({ docs: [] })
          };
        }
        return {
          doc: () => ({ get: async () => ({ exists: false }), set: async () => {} }),
          add: async () => ({})
        };
      }
    };

    const cronRes = createMockRes();
    await handleSendWhatsApp(
      {
        method: 'POST',
        headers: { authorization: 'Bearer cron_secret_123' },
        body: {
          template: 'bhh_followup_0days',
          lang: 'en',
          process: 'followup',
          to: 'all',
          days: [0],
          dryRun: false
        }
      },
      cronRes,
      { db, fetchImpl: async () => ({ ok: true, json: async () => ({}) }) }
    );
    assert.equal(cronRes.statusCode, 200);
    assert.equal(cronRes.body.ok, true);
    assert.equal(cronRes.body.skipped, 0);
    assert.deepEqual(cronRes.body.configuredDays, [0]);
  } finally {
    clearMetaTemplateCache();
    if (prevSecret === undefined) delete process.env.WHATSAPP_CRON_SECRET;
    else process.env.WHATSAPP_CRON_SECRET = prevSecret;
    if (prevWaba === undefined) delete process.env.WHATSAPP_BUSINESS_ACCOUNT_ID;
    else process.env.WHATSAPP_BUSINESS_ACCOUNT_ID = prevWaba;
    if (prevToken === undefined) delete process.env.WHATSAPP_ACCESS_TOKEN;
    else process.env.WHATSAPP_ACCESS_TOKEN = prevToken;
    if (prevPhone === undefined) delete process.env.WHATSAPP_PHONE_NUMBER_ID;
    else process.env.WHATSAPP_PHONE_NUMBER_ID = prevPhone;
  }
});

test('delayed feedback mode (?job=feedback&afterDays=20&template=bhh_feedback_20d_as&lang=en) targets exact visit date, sends override template, and dedupes separately from immediate feedback', async () => {
  clearMetaTemplateCache();
  const prevSecret = process.env.WHATSAPP_CRON_SECRET;
  const prevWaba = process.env.WHATSAPP_BUSINESS_ACCOUNT_ID;
  const prevToken = process.env.WHATSAPP_ACCESS_TOKEN;
  const prevPhone = process.env.WHATSAPP_PHONE_NUMBER_ID;
  process.env.WHATSAPP_CRON_SECRET = 'cron-20d-secret';
  process.env.WHATSAPP_BUSINESS_ACCOUNT_ID = 'waba-20d';
  process.env.WHATSAPP_ACCESS_TOKEN = 'token-20d';
  process.env.WHATSAPP_PHONE_NUMBER_ID = 'phone-20d';

  // 2026-12-31 10:00 AM IST -> 20 days ago = 2026-12-11
  const nowMs = Date.parse('2026-12-31T04:30:00.000Z');
  const appointments = {
    'BHH-20D-OK': {
      id: 'BHH-20D-OK',
      patientName: 'Latika Das',
      patientPhone: '918011912300',
      date: '2026-12-11',
      timeSlot: '10:30 AM',
      status: 'Completed',
      whatsappFeedbackSentAt: '2026-12-11T06:00:00.000Z', // already got immediate feedback -> must STILL send 20d!
      rxShareToken: 'AbCdEf123456'
    },
    'BHH-20D-REVIEWED': {
      id: 'BHH-20D-REVIEWED',
      patientName: 'Already Reviewed',
      patientPhone: '918011912301',
      date: '2026-12-11',
      timeSlot: '11:00 AM',
      status: 'Completed',
      hasFeedback: true
    },
    'BHH-20D-DUP': {
      id: 'BHH-20D-DUP',
      patientName: 'Already Sent 20d',
      patientPhone: '918011912302',
      date: '2026-12-11',
      timeSlot: '11:30 AM',
      status: 'Completed',
      whatsappFeedbackDelayedSent: { '20d': '2026-12-31T04:00:00.000Z' }
    },
    'BHH-19D-SKIP': {
      id: 'BHH-19D-SKIP',
      patientName: 'Wrong Day',
      patientPhone: '918011912303',
      date: '2026-12-12',
      timeSlot: '10:30 AM',
      status: 'Completed'
    }
  };

  const db = createMockDb({
    clinic_config: { settings: { whatsappAutoFeedbackEnabled: true } },
    appointments
  });

  // Override mock update to support dot-notation keys cleanly
  const origCollection = db.collection.bind(db);
  db.collection = (name) => {
    const col = origCollection(name);
    if (name === 'appointments') {
      const origWhere = col.where.bind(col);
      col.where = (f, o, v) => {
        const q = origWhere(f, o, v);
        const origGet = q.get.bind(q);
        q.get = async () => {
          const snap = await origGet();
          return {
            docs: snap.docs.map((d) => ({
              ...d,
              ref: {
                async update(patch) {
                  const target = db.store.appointments[d.id];
                  for (const [k, val] of Object.entries(patch)) {
                    if (k.includes('.')) {
                      const [root, leaf] = k.split('.');
                      target[root] = { ...(target[root] || {}), [leaf]: val };
                    } else {
                      target[k] = val;
                    }
                  }
                }
              }
            }))
          };
        };
        return q;
      };
    }
    return col;
  };

  const sentPayloads = [];
  const fetchImpl = async (url, opts) => {
    const u = String(url);
    if (u.includes('/message_templates')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            data: [
              {
                name: 'bhh_feedback_20d_as',
                language: 'en',
                status: 'APPROVED',
                components: [
                  { type: 'BODY', text: 'নমস্কাৰ {{1}}, ID: {{2}}, তাৰিখ: {{3}}' },
                  {
                    type: 'BUTTONS',
                    buttons: [
                      { type: 'URL', text: 'অভিজ্ঞতা শ্বেয়াৰ কৰক', url: 'https://barmanhomoeohall.in/feedback/{{1}}' },
                      { type: 'URL', text: 'নতুন এপইণ্টমেণ্ট লওক', url: 'https://barmanhomoeohall.in/booking' }
                    ]
                  }
                ]
              }
            ]
          };
        }
      };
    }
    if (u.endsWith('/messages')) {
      sentPayloads.push(JSON.parse(opts.body));
      return { ok: true, status: 200, async json() { return { messages: [{ id: 'wamid.20d.1' }] }; } };
    }
    return { ok: false, status: 404, async json() { return {}; } };
  };

  try {
    // 1. Dry run previews only BHH-20D-OK
    const dryRes = createMockRes();
    await handleWhatsAppCron(
      {
        method: 'POST',
        headers: { authorization: 'Bearer cron-20d-secret' },
        query: { job: 'feedback', afterDays: '20', template: 'bhh_feedback_20d_as', lang: 'en', dryRun: 'true' },
        body: {}
      },
      dryRes,
      { db, fetchImpl, nowMs }
    );
    assert.equal(dryRes.statusCode, 200);
    assert.equal(dryRes.body.mode, 'delayed');
    assert.equal(dryRes.body.targetDateIso, '2026-12-11');
    assert.equal(dryRes.body.matched, 1);
    assert.equal(dryRes.body.preview[0].bookingId, 'BHH-20D-OK');
    assert.equal(sentPayloads.length, 0);

    // 2. Live run sends bhh_feedback_20d_as with dynamic button 0 only (static button 1 omitted)
    const liveRes = createMockRes();
    await handleWhatsAppCron(
      {
        method: 'POST',
        headers: { authorization: 'Bearer cron-20d-secret' },
        query: { job: 'feedback', afterDays: '20', template: 'bhh_feedback_20d_as', lang: 'en' },
        body: {}
      },
      liveRes,
      { db, fetchImpl, nowMs }
    );
    assert.equal(liveRes.statusCode, 200);
    assert.equal(liveRes.body.sent, 1);
    assert.equal(sentPayloads.length, 1);
    assert.equal(sentPayloads[0].template.name, 'bhh_feedback_20d_as');
    assert.equal(sentPayloads[0].template.language.code, 'en');
    assert.deepEqual(
      sentPayloads[0].template.components[0].parameters.map((p) => p.text),
      ['Latika Das', 'BHH-20D-OK', '11/12/2026 at 10:30 AM']
    );
    assert.equal(sentPayloads[0].template.components[1].type, 'button');
    assert.equal(sentPayloads[0].template.components[1].parameters[0].text, 'BHH-20D-OK^AbCdEf123456');
    assert.ok(db.store.appointments['BHH-20D-OK'].whatsappFeedbackDelayedSent['20d']);

    // 3. Repeat run same IST day is blocked by daily idempotency guard
    const dupRes = createMockRes();
    await handleWhatsAppCron(
      {
        method: 'POST',
        headers: { authorization: 'Bearer cron-20d-secret' },
        query: { job: 'feedback', afterDays: '20', template: 'bhh_feedback_20d_as', lang: 'en' },
        body: {}
      },
      dupRes,
      { db, fetchImpl, nowMs }
    );
    assert.equal(dupRes.statusCode, 200);
    assert.equal(dupRes.body.skipped, true);
    assert.equal(dupRes.body.reason, 'already_ran_today');

    // 4. Targeted ph filter skips daily guard, filters by last 10 digits, and re-sends when force=true
    const phRes = createMockRes();
    await handleWhatsAppCron(
      {
        method: 'POST',
        headers: { authorization: 'Bearer cron-20d-secret' },
        query: {},
        body: {
          job: 'feedback',
          afterDays: 20,
          template: 'bhh_feedback_20d_as',
          lang: 'en',
          ph: ['9999999999'],
          dryRun: true
        }
      },
      phRes,
      { db, fetchImpl, nowMs }
    );
    assert.equal(phRes.statusCode, 200);
    assert.equal(phRes.body.matched, 0);

    const phHitRes = createMockRes();
    await handleWhatsAppCron(
      {
        method: 'POST',
        headers: { authorization: 'Bearer cron-20d-secret' },
        query: {},
        body: {
          job: 'feedback',
          afterDays: 20,
          template: 'bhh_feedback_20d_as',
          lang: 'en',
          ph: ['8011912300'],
          force: true,
          dryRun: true
        }
      },
      phHitRes,
      { db, fetchImpl, nowMs }
    );
    assert.equal(phHitRes.statusCode, 200);
    assert.equal(phHitRes.body.matched, 1);
  } finally {
    clearMetaTemplateCache();
    if (prevSecret === undefined) delete process.env.WHATSAPP_CRON_SECRET;
    else process.env.WHATSAPP_CRON_SECRET = prevSecret;
    if (prevWaba === undefined) delete process.env.WHATSAPP_BUSINESS_ACCOUNT_ID;
    else process.env.WHATSAPP_BUSINESS_ACCOUNT_ID = prevWaba;
    if (prevToken === undefined) delete process.env.WHATSAPP_ACCESS_TOKEN;
    else process.env.WHATSAPP_ACCESS_TOKEN = prevToken;
    if (prevPhone === undefined) delete process.env.WHATSAPP_PHONE_NUMBER_ID;
    else process.env.WHATSAPP_PHONE_NUMBER_ID = prevPhone;
  }
});



