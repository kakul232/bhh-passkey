import { getAdminDb, handleCors, sendError } from '../_lib/passkeyServer.js';
import { isValidBookingId, normalizeWhatsAppPhone } from '../whatsapp/_lib/metaClient.js';

function normalizePhone10(phone) {
  const digits = String(phone || '').replace(/\D+/g, '');
  if (digits.length === 10) return digits;
  if (digits.length === 11 && digits.startsWith('0')) return digits.slice(1);
  if (digits.length >= 12 && digits.startsWith('91')) return digits.slice(-10);
  return digits;
}

/**
 * Secure DPDPA 2FA booking lookup for public patients:
 * Verifies Booking ID + registered 10-digit phone or email server-side via Admin SDK.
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

    return res.status(200).json({
      success: true,
      data: {
        id: apt.id,
        doctorId: apt.doctorId || 'doc-1',
        doctorName: apt.doctorName || 'Dr Deep Jyoti Barman, BHMS, MD',
        doctorTitle: apt.doctorTitle || '',
        status: apt.status || 'Confirmed',
        createdAt: apt.createdAt || null,
        patientName: apt.patientName || '',
        patientAge: apt.patientAge || '',
        patientGender: apt.patientGender || '',
        patientPhone: normalizeWhatsAppPhone(apt.patientPhone) ? apt.patientPhone : '',
        patientAddress: apt.patientAddress || apt.address || '',
        patientEmail: apt.patientEmail || '',
        date: apt.date || '',
        timeSlot: apt.timeSlot || '',
        type: apt.type || 'In-Clinic Consultation',
        chiefComplaint: apt.chiefComplaint || '',
        parentAppointmentId: apt.parentAppointmentId || null,
        labReports: Array.isArray(apt.labReports) ? apt.labReports : []
      }
    });
  } catch (err) {
    return sendError(res, err, 'Could not verify booking details.');
  }
}

export default async function handler(req, res) {
  return handleBookingLookup(req, res);
}
