import { createHmac, timingSafeEqual } from 'node:crypto';
import { getAdminDb, getAdminMessaging, handleCors, sendError } from '../../_lib/passkeyServer.js';
import { isValidBookingId, normalizeWhatsAppPhone } from '../../whatsapp/_lib/metaClient.js';
import { sendFcmPatientPush } from '../../push/_lib/fcmClient.js';

const SESSION_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

function getSessionSecret() {
  return (
    process.env.PATIENT_SESSION_SECRET ||
    process.env.PASSKEY_CHALLENGE_SECRET ||
    process.env.WHATSAPP_CRON_SECRET ||
    'bhh-patient-portal-local-dev-secret'
  ).trim();
}

export function normalizePhone10(phone) {
  const digits = String(phone || '').replace(/\D+/g, '');
  if (digits.length === 10) return digits;
  if (digits.length === 11 && digits.startsWith('0')) return digits.slice(1);
  if (digits.length >= 12 && digits.startsWith('91')) return digits.slice(-10);
  return digits;
}

function base64UrlEncode(str) {
  return Buffer.from(str, 'utf8').toString('base64url');
}

function base64UrlDecode(str) {
  return Buffer.from(str, 'base64url').toString('utf8');
}

/**
 * Create a short-lived HMAC-SHA256 session token scoped to a verified patient phone/email.
 */
export function signPatientSession(payload, nowMs = Date.now()) {
  const body = base64UrlEncode(JSON.stringify({
    phone10: payload.phone10 || '',
    email: payload.email || '',
    bookingId: payload.bookingId || '',
    exp: nowMs + SESSION_TTL_MS
  }));
  const sig = createHmac('sha256', getSessionSecret()).update(body).digest('base64url');
  return `${body}.${sig}`;
}

/**
 * Verify and decode a patient portal session token. Returns null if invalid or expired.
 */
export function verifyPatientSession(token, nowMs = Date.now()) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  const expected = createHmac('sha256', getSessionSecret()).update(body).digest('base64url');
  try {
    const a = Buffer.from(sig, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    const parsed = JSON.parse(base64UrlDecode(body));
    if (!parsed || typeof parsed.exp !== 'number' || parsed.exp < nowMs) return null;
    if (!parsed.phone10 && !parsed.email) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function sanitizeAppointmentForPatient(apt = {}) {
  return {
    id: apt.id || '',
    doctorId: apt.doctorId || 'doc-1',
    doctorName: apt.doctorName || 'Dr Deep Jyoti Barman, BHMS, MD',
    doctorTitle: apt.doctorTitle || '',
    status: apt.status || 'Confirmed',
    subStatus: apt.subStatus || null,
    slotReleased: Boolean(apt.slotReleased),
    createdAt: apt.createdAt || null,
    updatedAt: apt.updatedAt || null,
    patientName: apt.patientName || '',
    patientAge: apt.patientAge || '',
    patientGender: apt.patientGender || '',
    patientPhone: normalizeWhatsAppPhone(apt.patientPhone) ? apt.patientPhone : (apt.patientPhone || ''),
    patientAddress: apt.patientAddress || apt.address || '',
    patientEmail: apt.patientEmail || '',
    date: apt.date || '',
    timeSlot: apt.timeSlot || '',
    previousSlot: apt.previousSlot || null,
    rescheduledAt: apt.rescheduledAt || null,
    rescheduleReason: apt.rescheduleReason || null,
    cancelledAt: apt.cancelledAt || null,
    cancellationReason: apt.cancellationReason || null,
    type: apt.type || 'In-Clinic Consultation',
    chiefComplaint: apt.chiefComplaint || '',
    parentAppointmentId: apt.parentAppointmentId || null,
    isFollowUp: Boolean(apt.isFollowUp),
    prescription: apt.prescription || null,
    consultation: apt.consultation
      ? {
          remedy: apt.consultation.remedy || '',
          potency: apt.consultation.potency || '',
          dosage: apt.consultation.dosage || '',
          remedies: Array.isArray(apt.consultation.remedies) ? apt.consultation.remedies : [],
          instructions: apt.consultation.instructions || '',
          dietAdvice: apt.consultation.dietAdvice || '',
          followUp: apt.consultation.followUp || null,
          followUpText: apt.consultation.followUpText || ''
        }
      : null,
    labReports: Array.isArray(apt.labReports) ? apt.labReports : []
  };
}

function appointmentMatchesSession(apt, session) {
  if (!apt || !session) return false;
  const aptPhone10 = normalizePhone10(apt.patientPhone);
  const aptEmail = String(apt.patientEmail || '').trim().toLowerCase();
  const phoneOk = Boolean(session.phone10 && aptPhone10 && aptPhone10 === session.phone10);
  const emailOk = Boolean(session.email && aptEmail && aptEmail === session.email);
  return phoneOk || emailOk;
}

function sortAppointmentsNewestFirst(list) {
  return [...list].sort((a, b) => {
    const da = `${a.date || ''}T${a.createdAt || ''}`;
    const db = `${b.date || ''}T${b.createdAt || ''}`;
    if (da !== db) return db.localeCompare(da);
    return String(b.id || '').localeCompare(String(a.id || ''));
  });
}

async function fetchAppointmentsForPatient(db, phone10, email) {
  const byId = new Map();

  if (phone10 && phone10.length === 10) {
    const variants = [phone10, `+91${phone10}`, `91${phone10}`, `0${phone10}`];
    for (const v of variants) {
      const snap = await db.collection('appointments').where('patientPhone', '==', v).limit(100).get();
      for (const docSnap of snap.docs || []) {
        const data = { id: docSnap.id, ...docSnap.data() };
        if (data.status !== 'Binned') {
          byId.set(docSnap.id, data);
        }
      }
    }
  }

  if (email && email.includes('@')) {
    const snap = await db.collection('appointments').where('patientEmail', '==', email).limit(100).get();
    for (const docSnap of snap.docs || []) {
      const data = { id: docSnap.id, ...docSnap.data() };
      if (data.status !== 'Binned') {
        byId.set(docSnap.id, data);
      }
    }
  }

  return sortAppointmentsNewestFirst(Array.from(byId.values()).map(sanitizeAppointmentForPatient));
}

async function notifyStaffOfPatientAction(db, messaging, apt, action, extraText = '') {
  if (!messaging) return;
  try {
    const snap = await db.collection('staff_push_subscriptions').limit(40).get();
    if (!snap.docs || snap.docs.length === 0) return;

    const title = action === 'cancelled'
      ? `Patient Cancelled #${apt.id} — ${apt.patientName || 'Patient'}`
      : `Patient Rescheduled #${apt.id} — ${apt.patientName || 'Patient'}`;
    const body = action === 'cancelled'
      ? `The ${apt.date || ''} ${apt.timeSlot || ''} slot was cancelled by the patient and is now open.`
      : (extraText || `Moved to ${apt.date || ''} at ${apt.timeSlot || ''}.`);

    for (const docSnap of snap.docs) {
      const sub = docSnap.data() || {};
      const fcmToken = String(sub.fcmToken || '').trim();
      if (!fcmToken) continue;
      const role = sub.role === 'attendance' ? 'attendance' : 'doctor';
      const url = role === 'attendance'
        ? '/attendance'
        : `/doctor/patients/${apt.patientPhone || apt.id}/c/${apt.id}`;

      const result = await sendFcmPatientPush({
        messaging,
        fcmToken,
        payload: {
          title,
          body,
          url,
          tag: `bhh-patient-${action}-${apt.id}-${role}`,
          actions: [
            { action: 'open', title: role === 'attendance' ? 'Open Queue' : 'Open Case' },
            { action: 'call_patient', title: 'Call Patient' }
          ]
        },
        apt
      });
      if (result.invalidToken) {
        await docSnap.ref.delete?.().catch(() => {});
      }
    }
  } catch {
    // Non-blocking best-effort staff notification
  }
}

async function updateBookedSlotsArray(db, dateIso, { addSlot = null, removeSlot = null }) {
  if (!dateIso || !DATE_REGEX.test(dateIso)) return;
  const ref = db.collection('booked_slots').doc(dateIso);
  const snap = await ref.get();
  const current = snap.exists && Array.isArray(snap.data()?.slots) ? [...snap.data().slots] : [];
  let next = current;
  if (removeSlot) {
    next = next.filter((s) => s !== removeSlot);
  }
  if (addSlot && !next.includes(addSlot)) {
    next.push(addSlot);
  }
  await ref.set({ date: dateIso, slots: next, updatedAt: new Date().toISOString() }, { merge: true });
}

/**
 * POST /api/booking/lookup
 * Verifies Booking ID + registered phone/email, issues HMAC sessionToken,
 * and returns ALL matching consultations (upcoming, cancelled, rescheduled, completed).
 */
export async function handleBookingLookup(req, res, deps = {}) {
  if (handleCors(req, res)) return;
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const bookingId = String(req.body?.bookingId || '').trim().toUpperCase();
    const phoneOrEmail = String(req.body?.phoneOrEmail || '').trim();

    if (!isValidBookingId(bookingId) || !phoneOrEmail) {
      return res.status(400).json({ error: 'Valid bookingId and registered phone or email are required.' });
    }

    const db = deps.db || getAdminDb();
    let snap = await db.collection('appointments').doc(bookingId).get();
    if (!snap.exists) {
      const querySnap = await db.collection('appointments').where('id', '==', bookingId).limit(1).get();
      if (!querySnap.empty) {
        snap = querySnap.docs[0];
      }
    }
    if (!snap.exists) {
      return res.status(404).json({ error: `No appointment found with Booking ID "${bookingId}".` });
    }

    const apt = { id: snap.id, ...snap.data() };
    if (apt.status === 'Binned') {
      return res.status(403).json({ error: 'This appointment record has been archived. Please contact the clinic.' });
    }

    const cleanLookup = phoneOrEmail.toLowerCase().replace(/[\s\-().]/g, '');
    const patientPhone10 = normalizePhone10(apt.patientPhone);
    const lookupPhone10 = normalizePhone10(cleanLookup);
    const patientEmailClean = String(apt.patientEmail || '').trim().toLowerCase();

    const matchesPhone = lookupPhone10.length === 10
      && patientPhone10.length === 10
      && lookupPhone10 === patientPhone10;
    const matchesEmail = cleanLookup.includes('@')
      && patientEmailClean
      && patientEmailClean === cleanLookup;

    if (!matchesPhone && !matchesEmail) {
      return res.status(403).json({
        error: 'The mobile number or email entered does not match our records for this Booking ID.'
      });
    }

    const verifiedPhone10 = patientPhone10.length === 10 ? patientPhone10 : '';
    const verifiedEmail = patientEmailClean || '';
    const sessionToken = signPatientSession(
      { phone10: verifiedPhone10, email: verifiedEmail, bookingId: apt.id },
      deps.nowMs
    );

    const appointments = await fetchAppointmentsForPatient(db, verifiedPhone10, verifiedEmail);
    const sanitizedPrimary = sanitizeAppointmentForPatient(apt);
    const finalList = appointments.some((item) => item.id === sanitizedPrimary.id)
      ? appointments
      : sortAppointmentsNewestFirst([sanitizedPrimary, ...appointments]);

    return res.status(200).json({
      success: true,
      sessionToken,
      patient: {
        name: sanitizedPrimary.patientName,
        phone: sanitizedPrimary.patientPhone,
        email: sanitizedPrimary.patientEmail,
        bookingId: sanitizedPrimary.id
      },
      data: sanitizedPrimary,
      appointments: finalList
    });
  } catch (err) {
    return sendError(res, err, 'Could not verify booking details.');
  }
}

/**
 * POST /api/booking/cancel
 * Cancels a patient's own booking, frees the slot in booked_slots, and notifies clinic staff.
 */
export async function handleBookingCancel(req, res, deps = {}) {
  if (handleCors(req, res)) return;
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const sessionToken = String(req.body?.sessionToken || '').trim();
    const bookingId = String(req.body?.bookingId || '').trim().toUpperCase();
    const reason = String(req.body?.reason || 'Cancelled by patient via Patient Portal').trim().slice(0, 300);

    const session = verifyPatientSession(sessionToken, deps.nowMs);
    if (!session) {
      return res.status(401).json({ error: 'Your session has expired. Please sign in again.' });
    }
    if (!isValidBookingId(bookingId)) {
      return res.status(400).json({ error: 'Valid bookingId is required.' });
    }

    const db = deps.db || getAdminDb();
    const aptRef = db.collection('appointments').doc(bookingId);
    const aptSnap = await aptRef.get();
    if (!aptSnap.exists) {
      return res.status(404).json({ error: 'Appointment not found.' });
    }

    const apt = { id: aptSnap.id, ...aptSnap.data() };
    if (!appointmentMatchesSession(apt, session)) {
      return res.status(403).json({ error: 'You do not have permission to cancel this appointment.' });
    }
    if (apt.status === 'Cancelled' || apt.status === 'Completed' || apt.status === 'Binned') {
      return res.status(409).json({ error: `Cannot cancel an appointment with status "${apt.status}".` });
    }

    const nowIso = new Date(deps.nowMs || Date.now()).toISOString();
    const patch = {
      status: 'Cancelled',
      cancelledAt: nowIso,
      cancellationReason: reason,
      updatedAt: nowIso
    };
    await aptRef.update(patch);
    await updateBookedSlotsArray(db, apt.date, { removeSlot: apt.timeSlot });

    const updated = sanitizeAppointmentForPatient({ ...apt, ...patch });
    const messaging = deps.messaging !== undefined ? deps.messaging : (() => {
      try { return getAdminMessaging(); } catch { return null; }
    })();
    await notifyStaffOfPatientAction(db, messaging, updated, 'cancelled');

    return res.status(200).json({ success: true, appointment: updated });
  } catch (err) {
    return sendError(res, err, 'Could not cancel this appointment.');
  }
}

/**
 * POST /api/booking/reschedule
 * Moves a patient's own booking to an open slot, records previousSlot, updates booked_slots,
 * and notifies clinic staff.
 */
export async function handleBookingReschedule(req, res, deps = {}) {
  if (handleCors(req, res)) return;
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const sessionToken = String(req.body?.sessionToken || '').trim();
    const bookingId = String(req.body?.bookingId || '').trim().toUpperCase();
    const newDate = String(req.body?.newDate || '').trim();
    const newTimeSlot = String(req.body?.newTimeSlot || '').trim();
    const reason = String(req.body?.reason || 'Rescheduled by patient via Patient Portal').trim().slice(0, 300);

    const session = verifyPatientSession(sessionToken, deps.nowMs);
    if (!session) {
      return res.status(401).json({ error: 'Your session has expired. Please sign in again.' });
    }
    if (!isValidBookingId(bookingId) || !DATE_REGEX.test(newDate) || !newTimeSlot || newTimeSlot.length > 32) {
      return res.status(400).json({ error: 'Valid bookingId, newDate (YYYY-MM-DD), and newTimeSlot are required.' });
    }

    const db = deps.db || getAdminDb();
    const aptRef = db.collection('appointments').doc(bookingId);
    const aptSnap = await aptRef.get();
    if (!aptSnap.exists) {
      return res.status(404).json({ error: 'Appointment not found.' });
    }

    const apt = { id: aptSnap.id, ...aptSnap.data() };
    if (!appointmentMatchesSession(apt, session)) {
      return res.status(403).json({ error: 'You do not have permission to reschedule this appointment.' });
    }
    if (apt.status === 'Cancelled' || apt.status === 'Completed' || apt.status === 'Binned') {
      return res.status(409).json({ error: `Cannot reschedule an appointment with status "${apt.status}".` });
    }
    if (apt.date === newDate && apt.timeSlot === newTimeSlot) {
      return res.status(400).json({ error: 'Please select a different date or time slot.' });
    }

    // Check target slot availability in booked_slots
    const targetSlotsSnap = await db.collection('booked_slots').doc(newDate).get();
    const targetSlots = targetSlotsSnap.exists && Array.isArray(targetSlotsSnap.data()?.slots)
      ? targetSlotsSnap.data().slots
      : [];
    if (targetSlots.includes(newTimeSlot)) {
      return res.status(409).json({ error: `The slot "${newTimeSlot}" on ${newDate} is already booked. Please choose another time.` });
    }

    const nowIso = new Date(deps.nowMs || Date.now()).toISOString();
    const previousSlot = {
      date: apt.date || '',
      timeSlot: apt.timeSlot || ''
    };
    const patch = {
      date: newDate,
      timeSlot: newTimeSlot,
      previousSlot,
      rescheduledAt: nowIso,
      rescheduleReason: reason,
      slotReleased: false,
      subStatus: null,
      status: 'Confirmed',
      updatedAt: nowIso
    };

    await aptRef.update(patch);
    if (apt.date === newDate) {
      await updateBookedSlotsArray(db, newDate, { removeSlot: apt.timeSlot, addSlot: newTimeSlot });
    } else {
      await updateBookedSlotsArray(db, apt.date, { removeSlot: apt.timeSlot });
      await updateBookedSlotsArray(db, newDate, { addSlot: newTimeSlot });
    }

    const updated = sanitizeAppointmentForPatient({ ...apt, ...patch });
    const messaging = deps.messaging !== undefined ? deps.messaging : (() => {
      try { return getAdminMessaging(); } catch { return null; }
    })();
    await notifyStaffOfPatientAction(
      db,
      messaging,
      updated,
      'rescheduled',
      `Moved from ${previousSlot.date} ${previousSlot.timeSlot} to ${newDate} at ${newTimeSlot}.`
    );

    return res.status(200).json({ success: true, appointment: updated });
  } catch (err) {
    return sendError(res, err, 'Could not reschedule this appointment.');
  }
}
