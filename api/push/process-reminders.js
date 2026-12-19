import { getAdminDb, getAdminMessaging, sendError } from '../_lib/passkeyServer.js';
import {
  buildPatientPushPayload,
  getTodayIstDate,
  parseSlotIstMs,
  sendFcmPatientPush
} from './_lib/fcmClient.js';

const TWO_HOURS_MS = 2 * 60 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;
const WINDOW_MARGIN_MS = 15 * 60 * 1000;

function isAuthorizedCron(req) {
  const expected = (process.env.PUSH_CRON_SECRET || process.env.WHATSAPP_CRON_SECRET || '').trim();
  if (!expected) return false;
  const authHeader = String(req.headers?.authorization || '');
  return authHeader === `Bearer ${expected}`;
}

/**
 * Cron worker that dispatches 2-hour and 1-hour FCM reminders for today's appointments.
 * POST /api/push/process-reminders (Authorization: Bearer <PUSH_CRON_SECRET|WHATSAPP_CRON_SECRET>)
 */
export async function handleProcessReminders(req, res, deps = {}) {
  if (req.method !== 'POST' && req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!isAuthorizedCron(req)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const db = deps.db || getAdminDb();
    const messaging = deps.messaging || getAdminMessaging();
    const nowMs = deps.nowMs || Date.now();
    const todayIst = getTodayIstDate(nowMs);

    const snap = await db
      .collection('patient_push_subscriptions')
      .where('date', '==', todayIst)
      .limit(100)
      .get();

    let sent = 0;
    let skipped = 0;
    let failed = 0;

    for (const docSnap of snap.docs) {
      const sub = docSnap.data() || {};
      const bookingId = String(sub.appointmentId || docSnap.id).trim();
      const fcmToken = String(sub.fcmToken || '').trim();

      if (!bookingId || !fcmToken) {
        skipped += 1;
        continue;
      }

      const slotMs = parseSlotIstMs(sub.date, sub.timeSlot);
      if (!slotMs || slotMs <= nowMs) {
        skipped += 1;
        continue;
      }

      const diffMs = slotMs - nowMs;
      let eventType = null;
      let sentField = null;

      if (diffMs <= TWO_HOURS_MS && diffMs > ONE_HOUR_MS && !sub.reminder2hSentAt) {
        eventType = 'reminder_2h';
        sentField = 'reminder2hSentAt';
      } else if (diffMs <= ONE_HOUR_MS && diffMs > -WINDOW_MARGIN_MS && !sub.reminder1hSentAt) {
        eventType = 'reminder_1h';
        sentField = 'reminder1hSentAt';
      }

      if (!eventType) {
        skipped += 1;
        continue;
      }

      const aptSnap = await db.collection('appointments').doc(bookingId).get();
      const aptData = aptSnap.exists ? { id: aptSnap.id, ...aptSnap.data() } : {
        id: bookingId,
        date: sub.date,
        timeSlot: sub.timeSlot,
        patientName: sub.patientName || '',
        patientPhone: sub.patientPhone || ''
      };

      if (aptData.status && ['Cancelled', 'Completed', 'Binned'].includes(aptData.status)) {
        skipped += 1;
        continue;
      }

      const payload = buildPatientPushPayload(eventType, aptData);
      const result = await sendFcmPatientPush({ messaging, fcmToken, payload, apt: aptData });

      if (result.ok) {
        await docSnap.ref.update({ [sentField]: new Date(nowMs).toISOString() });
        sent += 1;
      } else if (result.invalidToken) {
        await docSnap.ref.update({ fcmToken: null }).catch(() => {});
        skipped += 1;
      } else {
        failed += 1;
      }
    }

    return res.status(200).json({ ok: true, date: todayIst, sent, skipped, failed });
  } catch (err) {
    return sendError(res, err, 'Could not process FCM reminders.');
  }
}

export default async function handler(req, res) {
  return handleProcessReminders(req, res);
}
