import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { getAdminDb, getAdminMessaging, handleCors, sendError } from '../../_lib/passkeyServer.js';
import {
  getClinicSettings,
  isValidBookingId,
  normalizeWhatsAppPhone,
  resolveTemplateTargets,
  sendTemplateMessageWithAutoParams,
  writeWhatsAppLog
} from '../../whatsapp/_lib/metaClient.js';
import { sendFcmPatientPush } from '../../push/_lib/fcmClient.js';

const SESSION_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
const OTP_TTL_MS = 5 * 60 * 1000; // 5 minutes
const OTP_RESEND_COOLDOWN_MS = 45 * 1000; // 45 seconds
const OTP_RATE_WINDOW_MS = 60 * 60 * 1000; // 1 hour
const OTP_MAX_SENDS_PER_WINDOW = 5;
const OTP_MAX_ATTEMPTS = 5;
const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const OTP_REGEX = /^\d{6}$/;

function getSessionSecret() {
  const appSecret = (process.env.META_APP_SECRET || '').trim();
  if (appSecret.length < 16) {
    const err = new Error('META_APP_SECRET must be configured and at least 16 characters.');
    err.statusCode = 500;
    throw err;
  }
  return createHmac('sha256', appSecret)
    .update('bhh-patient-session-v1')
    .digest('hex');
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

function hashOtp(phone10, otp) {
  return createHmac('sha256', getSessionSecret())
    .update(`otp:${phone10}:${otp}`)
    .digest('hex');
}

function maskPhone10(phone10) {
  if (!phone10 || phone10.length < 4) return '+91 ******';
  return `+91 ${phone10.slice(0, 2)}••••${phone10.slice(-2)}`;
}

/**
 * POST /api/booking/otp-send
 * Generates a 6-digit OTP, stores only its HMAC hash in patient_otps/{phone10},
 * verifies at least one non-Binned appointment exists for the phone, and sends it
 * via Meta WhatsApp template `bhh_otp`.
 */
export async function handleBookingOtpSend(req, res, deps = {}) {
  if (handleCors(req, res)) return;
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const phone10 = normalizePhone10(req.body?.phone);
    if (!phone10 || phone10.length !== 10) {
      return res.status(400).json({ error: 'Please enter a valid 10-digit mobile number.' });
    }

    const db = deps.db || getAdminDb();
    const fetchImpl = deps.fetchImpl || fetch;
    const nowMs = deps.nowMs || Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const otpRef = db.collection('patient_otps').doc(phone10);
    const existingSnap = await otpRef.get();
    const existing = existingSnap.exists ? (existingSnap.data() || {}) : {};

    // Check resend cooldown (45s)
    const lastSentMs = existing.lastSentAt ? Date.parse(existing.lastSentAt) : 0;
    if (lastSentMs && nowMs - lastSentMs < OTP_RESEND_COOLDOWN_MS) {
      const retryAfterSec = Math.ceil((OTP_RESEND_COOLDOWN_MS - (nowMs - lastSentMs)) / 1000);
      return res.status(429).json({
        error: `Please wait ${retryAfterSec} seconds before asking for a new code.`,
        retryAfterSec
      });
    }

    // Check hourly cap (5 per hour)
    const windowStartMs = existing.windowStartAt ? Date.parse(existing.windowStartAt) : 0;
    const inSameWindow = windowStartMs && nowMs - windowStartMs < OTP_RATE_WINDOW_MS;
    const prevSendCount = inSameWindow ? Number(existing.sendCount || 0) : 0;
    if (prevSendCount >= OTP_MAX_SENDS_PER_WINDOW) {
      return res.status(429).json({
        error: 'Too many OTP requests for this number. Please try again in an hour or use your Booking ID.'
      });
    }

    // Check bookings exist before spending WhatsApp balance
    const existingBookings = await fetchAppointmentsForPatient(db, phone10, '');
    if (existingBookings.length === 0) {
      return res.status(404).json({
        error: 'We could not find any bookings for this mobile number. Please check the number or book a new visit.'
      });
    }

    const otp = deps.otpCode
      ? String(deps.otpCode)
      : String(randomInt(100000, 1000000));
    const otpHash = hashOtp(phone10, otp);
    const expiresAt = new Date(nowMs + OTP_TTL_MS).toISOString();

    const to = `91${phone10}`;
    let clinicSettings = {};
    try {
      clinicSettings = await getClinicSettings(db);
    } catch {
      clinicSettings = {};
    }
    const [otpTarget] = resolveTemplateTargets('otp', clinicSettings);
    const { templateName, languageCode } = otpTarget;
    const { result: waResult } = await sendTemplateMessageWithAutoParams({
      to,
      templateName,
      languageCode,
      kind: 'otp',
      db,
      fetchImpl,
      clinicSettings,
      otp,
      purpose: 'Login'
    });

    await writeWhatsAppLog(db, {
      type: 'otp_login',
      to,
      templateName,
      languageCode,
      status: waResult.ok ? 'sent' : (waResult.skipped ? 'skipped' : 'failed'),
      messageId: waResult.messageId || null,
      error: waResult.error || waResult.reason || null
    });

    if (!waResult.ok) {
      if (waResult.skipped) {
        return res.status(503).json({
          error: 'WhatsApp OTP is not available right now. Please sign in using your Booking ID instead.'
        });
      }
      return res.status(502).json({
        error: 'Could not send the code on WhatsApp right now. Please try again or use your Booking ID.'
      });
    }

    await otpRef.set({
      otpHash,
      expiresAt,
      attempts: 0,
      lastSentAt: nowIso,
      sendCount: prevSendCount + 1,
      windowStartAt: inSameWindow ? existing.windowStartAt : nowIso
    });

    return res.status(200).json({
      success: true,
      maskedPhone: maskPhone10(phone10),
      expiresInSec: Math.floor(OTP_TTL_MS / 1000),
      resendAfterSec: Math.floor(OTP_RESEND_COOLDOWN_MS / 1000)
    });
  } catch (err) {
    return sendError(res, err, 'Could not send OTP right now.');
  }
}

/**
 * POST /api/booking/otp-verify
 * Verifies the 6-digit OTP against the HMAC hash in patient_otps/{phone10},
 * consumes the OTP, issues a patient sessionToken, and returns all bookings
 * associated with that mobile number.
 */
export async function handleBookingOtpVerify(req, res, deps = {}) {
  if (handleCors(req, res)) return;
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const phone10 = normalizePhone10(req.body?.phone);
    const otp = String(req.body?.otp || '').replace(/\D+/g, '');

    if (!phone10 || phone10.length !== 10) {
      return res.status(400).json({ error: 'Please enter a valid 10-digit mobile number.' });
    }
    if (!OTP_REGEX.test(otp)) {
      return res.status(400).json({ error: 'Please enter the 6-digit code sent on WhatsApp.' });
    }

    const db = deps.db || getAdminDb();
    const nowMs = deps.nowMs || Date.now();
    const otpRef = db.collection('patient_otps').doc(phone10);
    const snap = await otpRef.get();

    if (!snap.exists) {
      return res.status(404).json({ error: 'This code has expired or was not requested. Please request a new code.' });
    }

    const record = snap.data() || {};
    const expiresMs = record.expiresAt ? Date.parse(record.expiresAt) : 0;
    if (!expiresMs || expiresMs < nowMs) {
      await otpRef.delete?.().catch(() => {});
      return res.status(410).json({ error: 'This code has expired. Please request a new code.' });
    }

    const attempts = Number(record.attempts || 0);
    if (attempts >= OTP_MAX_ATTEMPTS) {
      await otpRef.delete?.().catch(() => {});
      return res.status(429).json({ error: 'Too many wrong attempts. Please request a new code.' });
    }

    const expectedHash = String(record.otpHash || '');
    const actualHash = hashOtp(phone10, otp);
    const a = Buffer.from(actualHash, 'utf8');
    const b = Buffer.from(expectedHash, 'utf8');
    const isMatch = a.length === b.length && timingSafeEqual(a, b);

    if (!isMatch) {
      const nextAttempts = attempts + 1;
      if (nextAttempts >= OTP_MAX_ATTEMPTS) {
        await otpRef.delete?.().catch(() => {});
        return res.status(429).json({ error: 'Too many wrong attempts. Please request a new code.' });
      }
      await otpRef.update({ attempts: nextAttempts });
      const remaining = OTP_MAX_ATTEMPTS - nextAttempts;
      return res.status(403).json({
        error: `That code does not match. You have ${remaining} ${remaining === 1 ? 'try' : 'tries'} left.`
      });
    }

    // Consume OTP immediately so it cannot be replayed
    await otpRef.delete?.().catch(() => {});

    const appointments = await fetchAppointmentsForPatient(db, phone10, '');
    if (appointments.length === 0) {
      return res.status(404).json({
        error: 'We could not find any bookings for this mobile number.'
      });
    }

    const upcoming = appointments.find(
      (item) => item.status !== 'Cancelled' && item.status !== 'Completed' && item.status !== 'Binned'
    );
    const primary = upcoming || appointments[0];
    const verifiedEmail = String(primary.patientEmail || '').trim().toLowerCase();

    const sessionToken = signPatientSession(
      { phone10, email: verifiedEmail, bookingId: primary.id },
      nowMs
    );

    return res.status(200).json({
      success: true,
      sessionToken,
      patient: {
        name: primary.patientName,
        phone: primary.patientPhone || phone10,
        email: primary.patientEmail || '',
        bookingId: primary.id
      },
      data: primary,
      appointments
    });
  } catch (err) {
    return sendError(res, err, 'Could not verify the code right now.');
  }
}
