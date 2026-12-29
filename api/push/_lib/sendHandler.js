import { getAdminDb, getAdminMessaging, handleCors, sendError } from '../../_lib/passkeyServer.js';
import { isValidBookingId } from '../../whatsapp/_lib/metaClient.js';
import {
  buildPatientPushPayload,
  buildRolePushPayload,
  sendFcmPatientPush
} from './fcmClient.js';

const ALLOWED_EVENTS = new Set([
  'booking_created',
  'slot_released',
  'ask_to_ready',
  'delayed_walkin',
  'next_patient',
  'on_hold',
  'resumed',
  'completed',
  'feedback_submitted',
  'patient_message'
]);

const ALLOWED_ROLES = new Set(['patient', 'doctor', 'attendance']);

/**
 * Send a server-side FCM push notification for a patient or clinic staff role.
 * POST /api/push/send  { bookingId, eventType, role?: 'patient'|'doctor'|'attendance' }
 */
export async function handlePushSend(req, res, deps = {}) {
  if (handleCors(req, res)) return;
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const bookingId = String(req.body?.bookingId || '').trim();
    const eventType = String(req.body?.eventType || '').trim();
    const role = String(req.body?.role || 'patient').trim().toLowerCase();

    if (!isValidBookingId(bookingId) || !ALLOWED_EVENTS.has(eventType) || !ALLOWED_ROLES.has(role)) {
      return res.status(400).json({ error: 'Valid bookingId, eventType, and role are required.' });
    }

    const db = deps.db || getAdminDb();
    const messaging = deps.messaging || getAdminMessaging();

    if (role === 'doctor' || role === 'attendance') {
      const aptSnap = await db.collection('appointments').doc(bookingId).get();
      let feedback = null;
      let patientMessage = null;
      if (eventType === 'feedback_submitted') {
        const fbSnap = await db.collection('patient_feedbacks').doc(bookingId).get();
        if (fbSnap.exists) {
          feedback = fbSnap.data() || {};
        }
      } else if (eventType === 'patient_message') {
        const messageId = String(req.body?.messageId || '').trim();
        if (messageId) {
          const msgSnap = await db.collection('patient_messages').doc(messageId).get();
          if (msgSnap.exists) {
            patientMessage = { id: msgSnap.id, ...msgSnap.data() };
          }
        }
      }
      if (!aptSnap.exists && !feedback && !patientMessage) {
        return res.status(404).json({ error: 'Appointment not found.' });
      }
      const apt = aptSnap.exists ? { id: aptSnap.id, ...aptSnap.data() } : { id: bookingId };
      const payload = buildRolePushPayload(role, eventType, apt, feedback, patientMessage);
      if (!payload) {
        return res.status(200).json({ ok: true, skipped: true, reason: 'event_not_for_role' });
      }

      const snap = await db
        .collection('staff_push_subscriptions')
        .where('role', '==', role)
        .limit(25)
        .get();

      if (snap.docs.length === 0) {
        return res.status(200).json({ ok: true, skipped: true, reason: 'no_staff_subscribers' });
      }

      let sent = 0;
      let skipped = 0;
      let failed = 0;
      const errors = [];

      for (const docSnap of snap.docs) {
        const sub = docSnap.data() || {};
        const fcmToken = String(sub.fcmToken || '').trim();
        if (!fcmToken) {
          skipped += 1;
          continue;
        }
        const result = await sendFcmPatientPush({ messaging, fcmToken, payload, apt, eventType, role });
        if (result.ok) {
          sent += 1;
        } else if (result.invalidToken) {
          await docSnap.ref.delete().catch(() => {});
          skipped += 1;
        } else {
          failed += 1;
          if (errors.length < 5 && result.error) errors.push(result.error);
        }
      }

      return res.status(200).json({
        ok: true,
        bookingId,
        eventType,
        role,
        sent,
        skipped,
        failed,
        ...(errors.length > 0 ? { errors } : {})
      });
    }

    // Default: patient single-booking push
    const subRef = db.collection('patient_push_subscriptions').doc(bookingId);
    const subSnap = await subRef.get();
    if (!subSnap.exists) {
      return res.status(200).json({ ok: true, skipped: true, reason: 'not_subscribed' });
    }

    const subData = subSnap.data() || {};
    const fcmToken = String(subData.fcmToken || '').trim();
    if (!fcmToken) {
      return res.status(200).json({ ok: true, skipped: true, reason: 'missing_fcm_token' });
    }

    const aptSnap = await db.collection('appointments').doc(bookingId).get();
    if (!aptSnap.exists) {
      return res.status(404).json({ error: 'Appointment not found.' });
    }

    const apt = { id: aptSnap.id, ...aptSnap.data() };
    const payload = buildPatientPushPayload(eventType, apt);
    const result = await sendFcmPatientPush({ messaging, fcmToken, payload, apt, eventType, role });

    if (result.invalidToken) {
      await subRef.update({ fcmToken: null }).catch(() => {});
      return res.status(200).json({ ok: true, skipped: true, reason: 'token_expired' });
    }

    if (!result.ok) {
      return res.status(502).json({ ok: false, error: result.error || 'FCM send failed.' });
    }

    return res.status(200).json({ ok: true, bookingId, eventType, role, messageId: result.messageId });
  } catch (err) {
    return sendError(res, err, 'Could not send push notification.');
  }
}

export default async function handler(req, res) {
  return handlePushSend(req, res);
}
