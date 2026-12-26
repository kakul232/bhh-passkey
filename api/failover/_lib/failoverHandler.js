import { randomBytes, randomInt } from 'node:crypto';
import {
  getAdminDb,
  getBackupAdminDb,
  handleCors,
  isAuthorizedDoctorEmail,
  isAuthorizedForPortal,
  isBackupDbConfigured,
  isQuotaExhaustedError,
  parseJsonBody,
  sendError,
  verifyFirebaseBearerToken
} from '../../_lib/passkeyServer.js';

export const FAILOVER_SYNC_COLLECTIONS = [
  'clinic_config',
  'clinic_private',
  'booked_slots',
  'booking_ids',
  'appointments',
  'patients',
  'shared_prescriptions'
];

export const FAILOVER_WRITABLE_COLLECTIONS = [
  'booked_slots',
  'booking_ids',
  'appointments',
  'patients',
  'shared_prescriptions'
];

const STATUS_CACHE_TTL_MS = 30 * 1000;
const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const BOOKING_ID_REGEX = /^BHH-\d{4}-\d{5}$|^BHH-\d{5,12}$/;
const BATCH_LIMIT = 400;

const STAFF_EDITABLE_FIELDS = new Set([
  'status', 'subStatus', 'date', 'timeSlot', 'previousSlot', 'rescheduledAt', 'rescheduleReason',
  'vitals', 'arrivedAt', 'checkedInAt', 'heldAt', 'notes', 'updatedAt',
  'cancellationReason', 'cancelledAt',
  'height', 'heightUnit', 'weight', 'weightUnit', 'temperature', 'bloodPressure', 'bp', 'bmi', 'bmiCategory',
  'patientName', 'patientPhone', 'patientAge', 'patientGender', 'patientAddress', 'patientEmail', 'chiefComplaint',
  'type', 'parentAppointmentId', 'legacyCaseRef',
  'rxShareToken', 'rxShareTokenCreatedAt'
]);

let statusCache = { data: null, fetchedAt: 0 };

export function resetFailoverStatusCache() {
  statusCache = { data: null, fetchedAt: 0 };
}

function normalizePhone10(phone) {
  const digits = String(phone || '').replace(/\D+/g, '');
  if (digits.length === 10) return digits;
  if (digits.length === 11 && digits.startsWith('0')) return digits.slice(1);
  if (digits.length >= 12 && digits.startsWith('91')) return digits.slice(-10);
  return digits;
}

function generateBookingId(dateStr = '') {
  let mmyy;
  const match = String(dateStr || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (match) {
    mmyy = `${match[2]}${match[1].slice(-2)}`;
  } else {
    const now = new Date();
    mmyy = `${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getFullYear()).slice(-2)}`;
  }
  const num = randomInt(10000, 99999);
  return `BHH-${mmyy}-${num}`;
}

function stripFailoverMeta(docData = {}) {
  const copy = { ...docData };
  delete copy._failoverPendingSync;
  delete copy._failoverUpdatedAt;
  delete copy._failoverSyncedAt;
  return copy;
}

function getComparableTimestampMs(data = {}) {
  const raw = data._failoverUpdatedAt || data.updatedAt || data.rxShareTokenCreatedAt || data.completedAt || data.createdAt || '';
  if (!raw) return 0;
  if (typeof raw?.toMillis === 'function') return raw.toMillis();
  if (typeof raw?.seconds === 'number') return raw.seconds * 1000;
  const parsed = Date.parse(String(raw));
  return Number.isFinite(parsed) ? parsed : 0;
}

function sanitizePublicSettings(raw = {}) {
  const cs = raw?.clinicSettings && typeof raw.clinicSettings === 'object' ? { ...raw.clinicSettings } : {};
  // Never expose staff ACL emails publicly
  delete cs.authorizedStaffEmails;
  return {
    clinicSettings: cs,
    doctorSlots: raw?.doctorSlots || null,
    slotConfig: raw?.slotConfig || null,
    weeklySchedule: raw?.weeklySchedule || null,
    potencies: Array.isArray(raw?.potencies) ? raw.potencies : undefined
  };
}

function resolveAction(req) {
  const raw = req.query?.action;
  if (Array.isArray(raw)) return String(raw[0] || '').trim().toLowerCase();
  if (raw) return String(raw).trim().toLowerCase();
  const urlPath = String(req.url || '').split('?')[0];
  const parts = urlPath.split('/').filter(Boolean);
  return String(parts[parts.length - 1] || '').toLowerCase();
}

async function probeDbHealth(db) {
  try {
    await db.collection('clinic_config').doc('settings').get();
    return 'ready';
  } catch (err) {
    if (isQuotaExhaustedError(err)) return 'quota_exhausted';
    return 'error';
  }
}

async function countPendingDocs(backupDb) {
  let total = 0;
  const byCollection = {};
  for (const colName of FAILOVER_WRITABLE_COLLECTIONS) {
    try {
      const colRef = backupDb.collection(colName);
      const queryRef = colRef.where('_failoverPendingSync', '==', true);
      if (typeof queryRef.count === 'function') {
        const snap = await queryRef.count().get();
        const c = Number(snap.data()?.count || 0);
        byCollection[colName] = c;
        total += c;
      } else {
        const snap = await queryRef.get();
        const c = snap.docs?.length || 0;
        byCollection[colName] = c;
        total += c;
      }
    } catch {
      byCollection[colName] = 0;
    }
  }
  return { total, byCollection };
}

async function tryVerifyStaffToken(req, deps) {
  const authHeader = req.headers?.authorization || '';
  if (!authHeader.startsWith('Bearer ')) return null;
  try {
    const verifyFn = deps.verifyBearerToken || verifyFirebaseBearerToken;
    const isAllowedFn = deps.isAuthorizedForPortal || isAuthorizedForPortal;
    const decoded = await verifyFn(req);
    const email = String(decoded?.email || '').trim().toLowerCase();
    const ok = await isAllowedFn(email, 'attendance');
    return ok ? { email, isDoctor: isAuthorizedDoctorEmail(email) } : null;
  } catch {
    return null;
  }
}

async function requireStaffOrDoctor(req, deps, portal = 'attendance') {
  const verifyFn = deps.verifyBearerToken || verifyFirebaseBearerToken;
  const isAllowedFn = deps.isAuthorizedForPortal || isAuthorizedForPortal;
  const decoded = await verifyFn(req);
  const email = String(decoded?.email || '').trim().toLowerCase();
  const isDoc = (deps.isAuthorizedDoctorEmail || isAuthorizedDoctorEmail)(email);
  if (portal === 'doctor') {
    if (!isDoc) {
      const err = new Error('Doctor access required.');
      err.statusCode = 403;
      throw err;
    }
    return { email, isDoctor: true };
  }
  const ok = isDoc || (await isAllowedFn(email, 'attendance'));
  if (!ok) {
    const err = new Error('Authorized staff or doctor access required.');
    err.statusCode = 403;
    throw err;
  }
  return { email, isDoctor: isDoc };
}

function getBackupDb(deps) {
  if (deps.backupDb) return deps.backupDb;
  return getBackupAdminDb();
}

function getPrimaryDb(deps) {
  if (deps.primaryDb) return deps.primaryDb;
  return getAdminDb();
}

function checkBackupConfigured(deps) {
  if (typeof deps.backupConfigured === 'boolean') return deps.backupConfigured;
  if (deps.backupDb) return true;
  return isBackupDbConfigured();
}

async function handleStatus(req, res, deps) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const isPublicProbe = String(req.query?.public || '') === '1';
  if (!isPublicProbe) {
    await requireStaffOrDoctor(req, deps, 'attendance');
  }

  const force = String(req.query?.force || '') === '1';
  const now = Date.now();
  const backupConfigured = checkBackupConfigured(deps);

  let primaryStatus;
  let backupStatus;
  if (!force && statusCache.data && now - statusCache.fetchedAt < STATUS_CACHE_TTL_MS) {
    primaryStatus = statusCache.data.primaryStatus;
    backupStatus = statusCache.data.backupStatus;
  } else {
    primaryStatus = await probeDbHealth(getPrimaryDb(deps));
    backupStatus = backupConfigured ? await probeDbHealth(getBackupDb(deps)) : 'not_configured';
    statusCache = { data: { primaryStatus, backupStatus }, fetchedAt: now };
  }

  if (isPublicProbe) {
    return res.status(200).json({
      ok: true,
      primaryReady: primaryStatus === 'ready',
      primaryQuotaExhausted: primaryStatus === 'quota_exhausted',
      backupConfigured,
      backupReady: backupStatus === 'ready'
    });
  }

  let pending = { total: 0, byCollection: {} };
  if (backupConfigured && backupStatus === 'ready') {
    pending = await countPendingDocs(getBackupDb(deps));
  }

  return res.status(200).json({
    ok: true,
    primaryStatus,
    backupStatus,
    backupConfigured,
    primaryReady: primaryStatus === 'ready',
    primaryQuotaExhausted: primaryStatus === 'quota_exhausted',
    backupReady: backupStatus === 'ready',
    pendingCount: pending.total,
    pendingByCollection: pending.byCollection,
    checkedAt: new Date(now).toISOString()
  });
}

async function handleSlots(req, res, deps) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!checkBackupConfigured(deps)) {
    return res.status(503).json({ error: 'Backup storage is not ready yet.' });
  }

  const body = parseJsonBody(req);
  const rawDates = Array.isArray(body?.dates)
    ? body.dates
    : (body?.date ? [body.date] : []);
  const dates = [...new Set(rawDates.map((d) => String(d || '').trim()).filter((d) => DATE_REGEX.test(d)))].slice(0, 14);

  const backupDb = getBackupDb(deps);
  const [settingsSnap, ...slotSnaps] = await Promise.all([
    backupDb.collection('clinic_config').doc('settings').get(),
    ...dates.map((d) => backupDb.collection('booked_slots').doc(d).get())
  ]);

  const bookedSlotsByDate = {};
  dates.forEach((d, idx) => {
    const snap = slotSnaps[idx];
    bookedSlotsByDate[d] = snap?.exists && Array.isArray(snap.data()?.slots)
      ? snap.data().slots
      : [];
  });

  return res.status(200).json({
    ok: true,
    source: 'backup',
    config: settingsSnap?.exists ? sanitizePublicSettings(settingsSnap.data()) : null,
    bookedSlotsByDate
  });
}

async function handleRegister(req, res, deps) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!checkBackupConfigured(deps)) {
    return res.status(503).json({ error: 'Backup storage is not ready yet.' });
  }

  const body = parseJsonBody(req);
  const appointmentData = body?.appointment && typeof body.appointment === 'object' ? body.appointment : body;

  const patientName = String(appointmentData?.patientName || '').trim();
  const patientPhone = normalizePhone10(appointmentData?.patientPhone);
  const date = String(appointmentData?.date || '').trim();
  const timeSlot = String(appointmentData?.timeSlot || '').trim();

  if (!patientName || patientName.length > 120) {
    return res.status(400).json({ error: 'Valid patient name is required.' });
  }
  if (patientPhone.length !== 10) {
    return res.status(400).json({ error: 'Valid 10-digit phone number is required.' });
  }
  if (!DATE_REGEX.test(date)) {
    return res.status(400).json({ error: 'Valid appointment date is required.' });
  }
  if (!timeSlot || timeSlot.length > 32) {
    return res.status(400).json({ error: 'Valid appointment time slot is required.' });
  }

  const staffCaller = await tryVerifyStaffToken(req, deps);
  const isStaffBooking = Boolean(staffCaller);
  const backupDb = getBackupDb(deps);
  const nowIso = new Date().toISOString();

  let reserved = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const requestedId = attempt === 0 && typeof appointmentData?.id === 'string'
      ? appointmentData.id.trim().toUpperCase()
      : '';
    const bookingId = BOOKING_ID_REGEX.test(requestedId) ? requestedId : generateBookingId(date);

    const payload = {
      id: bookingId,
      doctorId: 'doc-1',
      doctorName: String(appointmentData?.doctorName || 'Dr Deep Jyoti Barman, BHMS, MD').slice(0, 120),
      doctorTitle: String(appointmentData?.doctorTitle || '').slice(0, 160),
      status: 'Confirmed',
      createdAt: nowIso,
      updatedAt: nowIso,
      consultation: null,
      prescription: null,
      dpdpaConsent: true,
      dpdpaConsentTimestamp: String(appointmentData?.dpdpaConsentTimestamp || nowIso),
      termsConsent: true,
      termsConsentTimestamp: String(appointmentData?.termsConsentTimestamp || nowIso),
      isMinor: Boolean(appointmentData?.isMinor),
      guardianName: appointmentData?.guardianName ? String(appointmentData.guardianName).trim().slice(0, 120) : null,
      guardianRelation: appointmentData?.guardianRelation ? String(appointmentData.guardianRelation).trim().slice(0, 60) : null,
      guardianConsentTimestamp: appointmentData?.guardianConsentTimestamp || (appointmentData?.isMinor ? nowIso : null),
      patientName,
      patientPhone,
      patientAge: appointmentData?.patientAge !== undefined && appointmentData?.patientAge !== null
        ? String(appointmentData.patientAge).trim().slice(0, 16)
        : '',
      patientGender: String(appointmentData?.patientGender || '').trim().slice(0, 32),
      patientEmail: String(appointmentData?.patientEmail || '').trim().slice(0, 160),
      patientAddress: String(appointmentData?.patientAddress || appointmentData?.address || '').trim().slice(0, 300),
      chiefComplaint: String(appointmentData?.chiefComplaint || appointmentData?.complaint || '').trim().slice(0, 1000),
      date,
      timeSlot,
      type: String(appointmentData?.type || 'In-Clinic Consultation').slice(0, 60),
      source: String(appointmentData?.source || (isStaffBooking ? 'attendance_backup' : 'public_backup')).slice(0, 40),
      parentAppointmentId: appointmentData?.parentAppointmentId ? String(appointmentData.parentAppointmentId).slice(0, 32) : null,
      isFollowUp: Boolean(appointmentData?.isFollowUp),
      whatsappOptIn: appointmentData?.whatsappOptIn !== false,
      preferredLang: appointmentData?.preferredLang === 'as' ? 'as' : 'en',
      notes: String(appointmentData?.notes || '').slice(0, 1000),
      ...(isStaffBooking ? { bookedBy: staffCaller.email } : {}),
      _failoverPendingSync: true,
      _failoverUpdatedAt: nowIso
    };

    try {
      const slotRef = backupDb.collection('booked_slots').doc(date);
      const idRef = backupDb.collection('booking_ids').doc(bookingId);
      const aptRef = backupDb.collection('appointments').doc(bookingId);

      const committedSlots = await backupDb.runTransaction(async (tx) => {
        const [slotSnap, idSnap] = await Promise.all([tx.get(slotRef), tx.get(idRef)]);
        if (idSnap.exists) {
          const err = new Error('Booking ID collision');
          err.code = 'BOOKING_ID_COLLISION';
          throw err;
        }
        const currentSlots = slotSnap.exists && Array.isArray(slotSnap.data()?.slots)
          ? slotSnap.data().slots
          : [];
        if (currentSlots.includes(timeSlot)) {
          const err = new Error('This time slot has just been booked. Please pick another time.');
          err.statusCode = 409;
          err.code = 'SLOT_TAKEN';
          throw err;
        }
        const updatedSlots = [...currentSlots, timeSlot];
        tx.set(slotRef, {
          date,
          slots: updatedSlots,
          updatedAt: nowIso,
          _failoverPendingSync: true,
          _failoverUpdatedAt: nowIso
        }, { merge: true });
        tx.set(idRef, {
          createdAt: nowIso,
          _failoverPendingSync: true,
          _failoverUpdatedAt: nowIso
        });
        tx.set(aptRef, payload);
        return updatedSlots;
      });

      reserved = { bookingId, appointment: stripFailoverMeta(payload), bookedSlots: committedSlots };
      break;
    } catch (err) {
      if (err?.code === 'BOOKING_ID_COLLISION' && attempt < 4) continue;
      throw err;
    }
  }

  if (!reserved) {
    return res.status(503).json({ error: 'Could not reserve a booking number. Please try again.' });
  }

  // Best-effort patient directory summary upsert for Attendance/Doctor bookings
  if (isStaffBooking) {
    backupDb.collection('patients').doc(patientPhone).set({
      phoneKey: patientPhone,
      patientName,
      patientPhone,
      patientAge: reserved.appointment.patientAge,
      patientGender: reserved.appointment.patientGender,
      patientEmail: reserved.appointment.patientEmail,
      patientAddress: reserved.appointment.patientAddress,
      lastAppointmentId: reserved.bookingId,
      lastVisitDate: date,
      updatedAt: nowIso,
      _failoverPendingSync: true,
      _failoverUpdatedAt: nowIso
    }, { merge: true }).catch(() => {});
  }

  return res.status(200).json({
    ok: true,
    source: 'backup',
    bookingId: reserved.bookingId,
    appointment: reserved.appointment,
    bookedSlots: reserved.bookedSlots
  });
}

async function handleAppointmentUpdate(req, res, deps) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const actor = await requireStaffOrDoctor(req, deps, 'attendance');
  if (!checkBackupConfigured(deps)) {
    return res.status(503).json({ error: 'Backup storage is not ready yet.' });
  }

  const body = parseJsonBody(req);
  const appointmentId = String(body?.appointmentId || '').trim();
  if (!appointmentId || appointmentId.length > 32) {
    return res.status(400).json({ error: 'Valid appointmentId is required.' });
  }

  const rawUpdates = body?.updates && typeof body.updates === 'object' ? body.updates : null;
  if (!rawUpdates || Object.keys(rawUpdates).length === 0) {
    return res.status(400).json({ error: 'No updates provided.' });
  }

  // Strip internal failover fields; enforce staff field allowlist matching firestore.rules
  const sanitizedUpdates = {};
  for (const [k, v] of Object.entries(rawUpdates)) {
    if (k.startsWith('_failover')) continue;
    if (!actor.isDoctor && !STAFF_EDITABLE_FIELDS.has(k)) {
      const err = new Error(`Field "${k}" can only be changed by the doctor.`);
      err.statusCode = 403;
      throw err;
    }
    sanitizedUpdates[k] = v;
  }

  if (Object.keys(sanitizedUpdates).length === 0) {
    return res.status(400).json({ error: 'No valid updates provided.' });
  }

  const nowIso = new Date().toISOString();
  const backupDb = getBackupDb(deps);
  const aptRef = backupDb.collection('appointments').doc(appointmentId);
  const existingSnap = await aptRef.get();
  const snapshot = body?.appointmentSnapshot && typeof body.appointmentSnapshot === 'object'
    ? stripFailoverMeta(body.appointmentSnapshot)
    : {};
  const baseData = existingSnap.exists ? existingSnap.data() : snapshot;

  const oldDate = String(baseData.date || '').trim();
  const oldSlot = String(baseData.timeSlot || '').trim();
  const newDate = sanitizedUpdates.date ? String(sanitizedUpdates.date).trim() : oldDate;
  const newSlot = sanitizedUpdates.timeSlot ? String(sanitizedUpdates.timeSlot).trim() : oldSlot;
  const slotChanged = Boolean(newDate && newSlot && (newDate !== oldDate || newSlot !== oldSlot));
  const becomingCancelledOrBinned =
    (sanitizedUpdates.status === 'Cancelled' || sanitizedUpdates.status === 'Binned') &&
    baseData.status !== sanitizedUpdates.status;
  const restoringActive =
    (baseData.status === 'Binned' || baseData.status === 'Cancelled') &&
    sanitizedUpdates.status &&
    sanitizedUpdates.status !== 'Binned' &&
    sanitizedUpdates.status !== 'Cancelled';

  if (slotChanged && !DATE_REGEX.test(newDate)) {
    return res.status(400).json({ error: 'Valid appointment date is required.' });
  }

  const mergedApt = {
    ...baseData,
    ...sanitizedUpdates,
    id: appointmentId,
    updatedAt: nowIso,
    _failoverPendingSync: true,
    _failoverUpdatedAt: nowIso
  };

  await backupDb.runTransaction(async (tx) => {
    let newSlotSnap = null;
    let oldSlotSnap = null;
    const newSlotRef = slotChanged || (restoringActive && DATE_REGEX.test(newDate) && newSlot)
      ? backupDb.collection('booked_slots').doc(newDate)
      : null;
    const oldSlotRef = (slotChanged || becomingCancelledOrBinned) && DATE_REGEX.test(oldDate) && oldSlot
      ? backupDb.collection('booked_slots').doc(oldDate)
      : null;

    if (newSlotRef) newSlotSnap = await tx.get(newSlotRef);
    if (oldSlotRef && (!newSlotRef || oldDate !== newDate)) {
      oldSlotSnap = await tx.get(oldSlotRef);
    }

    if (newSlotRef) {
      const currentNewSlots = newSlotSnap?.exists && Array.isArray(newSlotSnap.data()?.slots)
        ? newSlotSnap.data().slots
        : [];
      if (currentNewSlots.includes(newSlot)) {
        const err = new Error('This time slot is already booked. Please pick another time.');
        err.statusCode = 409;
        err.code = 'SLOT_TAKEN';
        throw err;
      }
      let nextNewSlots = [...currentNewSlots, newSlot];
      if (oldDate === newDate && oldSlot) {
        nextNewSlots = nextNewSlots.filter((s) => s !== oldSlot);
      }
      tx.set(newSlotRef, {
        date: newDate,
        slots: nextNewSlots,
        updatedAt: nowIso,
        _failoverPendingSync: true,
        _failoverUpdatedAt: nowIso
      }, { merge: true });
    }

    if (oldSlotRef && (!newSlotRef || oldDate !== newDate)) {
      const currentOldSlots = oldSlotSnap?.exists && Array.isArray(oldSlotSnap.data()?.slots)
        ? oldSlotSnap.data().slots
        : [];
      const nextOldSlots = currentOldSlots.filter((s) => s !== oldSlot);
      if (nextOldSlots.length !== currentOldSlots.length) {
        tx.set(oldSlotRef, {
          date: oldDate,
          slots: nextOldSlots,
          updatedAt: nowIso,
          _failoverPendingSync: true,
          _failoverUpdatedAt: nowIso
        }, { merge: true });
      }
    }

    tx.set(aptRef, mergedApt, { merge: true });
  });

  // Best-effort patient summary update when demographic fields change
  const demographicKeys = ['patientName', 'patientPhone', 'patientAge', 'patientGender', 'patientAddress', 'patientEmail'];
  if (demographicKeys.some((k) => k in sanitizedUpdates)) {
    const phoneKey = normalizePhone10(mergedApt.patientPhone);
    if (phoneKey.length === 10) {
      backupDb.collection('patients').doc(phoneKey).set({
        phoneKey,
        patientName: mergedApt.patientName || '',
        patientPhone: phoneKey,
        patientAge: mergedApt.patientAge || '',
        patientGender: mergedApt.patientGender || '',
        patientEmail: mergedApt.patientEmail || '',
        patientAddress: mergedApt.patientAddress || '',
        lastAppointmentId: appointmentId,
        lastVisitDate: mergedApt.date || '',
        updatedAt: nowIso,
        _failoverPendingSync: true,
        _failoverUpdatedAt: nowIso
      }, { merge: true }).catch(() => {});
    }
  }

  return res.status(200).json({
    ok: true,
    source: 'backup',
    appointmentId,
    appointment: stripFailoverMeta(mergedApt),
    updatedAt: nowIso
  });
}

async function handleAppointmentDelete(req, res, deps) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  await requireStaffOrDoctor(req, deps, 'doctor');
  if (!checkBackupConfigured(deps)) {
    return res.status(503).json({ error: 'Backup storage is not ready yet.' });
  }

  const body = parseJsonBody(req);
  const appointmentId = String(body?.appointmentId || '').trim();
  if (!appointmentId || appointmentId.length > 32) {
    return res.status(400).json({ error: 'Valid appointmentId is required.' });
  }

  const nowIso = new Date().toISOString();
  const backupDb = getBackupDb(deps);
  const aptRef = backupDb.collection('appointments').doc(appointmentId);
  const idRef = backupDb.collection('booking_ids').doc(appointmentId);
  let freedSlot = null;
  let rxShareToken = null;

  await backupDb.runTransaction(async (tx) => {
    const aptSnap = await tx.get(aptRef);
    const data = aptSnap.exists ? aptSnap.data() || {} : {};
    const date = String(data.date || body?.date || '').trim();
    const timeSlot = String(data.timeSlot || body?.timeSlot || '').trim();
    rxShareToken = data.rxShareToken ? String(data.rxShareToken).trim() : null;

    if (DATE_REGEX.test(date) && timeSlot) {
      const slotRef = backupDb.collection('booked_slots').doc(date);
      const slotSnap = await tx.get(slotRef);
      if (slotSnap.exists && Array.isArray(slotSnap.data()?.slots)) {
        const currentSlots = slotSnap.data().slots;
        const nextSlots = currentSlots.filter((s) => s !== timeSlot);
        if (nextSlots.length !== currentSlots.length) {
          tx.set(slotRef, {
            date,
            slots: nextSlots,
            updatedAt: nowIso,
            _failoverPendingSync: true,
            _failoverUpdatedAt: nowIso
          }, { merge: true });
          freedSlot = { date, timeSlot };
        }
      }
    }

    if (typeof tx.delete === 'function') {
      tx.delete(aptRef);
      tx.delete(idRef);
      if (rxShareToken && rxShareToken.length >= 12) {
        tx.delete(backupDb.collection('shared_prescriptions').doc(rxShareToken));
      }
    }
  });

  // Fallback for test/minimal transaction mocks without tx.delete
  if (typeof aptRef.delete === 'function') {
    await aptRef.delete().catch(() => {});
  }
  if (typeof idRef.delete === 'function') {
    await idRef.delete().catch(() => {});
  }
  if (rxShareToken && rxShareToken.length >= 12) {
    const rxRef = backupDb.collection('shared_prescriptions').doc(rxShareToken);
    if (typeof rxRef.delete === 'function') {
      await rxRef.delete().catch(() => {});
    }
  }

  return res.status(200).json({
    ok: true,
    source: 'backup',
    appointmentId,
    freedSlot
  });
}

async function handleAppointmentsList(req, res, deps) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  await requireStaffOrDoctor(req, deps, 'attendance');
  if (!checkBackupConfigured(deps)) {
    return res.status(503).json({ error: 'Backup storage is not ready yet.' });
  }

  const snap = await getBackupDb(deps)
    .collection('appointments')
    .where('_failoverPendingSync', '==', true)
    .get();
  const appointments = (snap.docs || []).map((d) => ({ id: d.id, ...stripFailoverMeta(d.data()) }));
  return res.status(200).json({ ok: true, source: 'backup', appointments });
}

async function handlePrescription(req, res, deps) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  await requireStaffOrDoctor(req, deps, 'doctor');

  if (!checkBackupConfigured(deps)) {
    return res.status(503).json({ error: 'Backup storage is not ready yet.' });
  }

  const body = parseJsonBody(req);
  const appointmentId = String(body?.appointmentId || '').trim();
  if (!appointmentId || appointmentId.length > 32) {
    return res.status(400).json({ error: 'Valid appointmentId is required.' });
  }

  const nowIso = new Date().toISOString();
  const backupDb = getBackupDb(deps);
  const aptRef = backupDb.collection('appointments').doc(appointmentId);
  const existingSnap = await aptRef.get();

  const updatePayload = body?.updates && typeof body.updates === 'object' ? { ...body.updates } : {};
  const snapshot = body?.appointmentSnapshot && typeof body.appointmentSnapshot === 'object'
    ? { ...body.appointmentSnapshot }
    : {};

  const mergedApt = {
    ...(existingSnap.exists ? existingSnap.data() : snapshot),
    ...updatePayload,
    id: appointmentId,
    updatedAt: nowIso,
    _failoverPendingSync: true,
    _failoverUpdatedAt: nowIso
  };

  await aptRef.set(mergedApt, { merge: true });

  let rxShareToken = String(mergedApt.rxShareToken || body?.rxShareToken || '').trim();
  const sharedPayload = body?.sharedPrescription && typeof body.sharedPrescription === 'object'
    ? { ...body.sharedPrescription }
    : null;

  if (sharedPayload) {
    if (!rxShareToken || rxShareToken.length < 12) {
      rxShareToken = randomBytes(12).toString('base64url').replace(/[^a-zA-Z0-9]/g, '').slice(0, 16);
      await aptRef.set({
        rxShareToken,
        rxShareTokenCreatedAt: nowIso,
        _failoverPendingSync: true,
        _failoverUpdatedAt: nowIso
      }, { merge: true });
    }
    await backupDb.collection('shared_prescriptions').doc(rxShareToken).set({
      ...sharedPayload,
      appointmentId,
      updatedAt: nowIso,
      _failoverPendingSync: true,
      _failoverUpdatedAt: nowIso
    }, { merge: true });
  }

  return res.status(200).json({
    ok: true,
    source: 'backup',
    appointmentId,
    rxShareToken: rxShareToken || null,
    updatedAt: nowIso
  });
}

async function handleSharedRx(req, res, deps) {
  if (req.method !== 'POST' && req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!checkBackupConfigured(deps)) {
    return res.status(503).json({ error: 'Backup storage is not ready yet.' });
  }
  const body = req.method === 'POST' ? parseJsonBody(req) : {};
  const token = String(body?.token || req.query?.token || '').trim();
  if (!token || token.length < 12) {
    return res.status(400).json({ error: 'Invalid prescription link.' });
  }

  const snap = await getBackupDb(deps).collection('shared_prescriptions').doc(token).get();
  if (!snap.exists) {
    return res.status(404).json({ error: 'Prescription not found.' });
  }
  return res.status(200).json({
    ok: true,
    source: 'backup',
    data: stripFailoverMeta(snap.data())
  });
}

async function commitBatchedWrites(db, operations) {
  for (let i = 0; i < operations.length; i += BATCH_LIMIT) {
    const chunk = operations.slice(i, i + BATCH_LIMIT);
    const batch = db.batch();
    for (const op of chunk) {
      batch.set(op.ref, op.data, op.options || { merge: true });
    }
    await batch.commit();
  }
}

async function handleMigrate(req, res, deps) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const actor = await requireStaffOrDoctor(req, deps, 'doctor');
  if (!checkBackupConfigured(deps)) {
    return res.status(503).json({ error: 'Backup database is not configured yet.' });
  }

  const body = parseJsonBody(req);
  const direction = body?.direction === 'primary-to-backup' ? 'primary-to-backup' : 'backup-to-primary';
  const dryRun = body?.dryRun !== false;
  const onlyPending = direction === 'backup-to-primary' ? body?.onlyPending !== false : false;

  const allowed = direction === 'backup-to-primary'
    ? FAILOVER_WRITABLE_COLLECTIONS
    : FAILOVER_SYNC_COLLECTIONS;
  const requested = Array.isArray(body?.collections) && body.collections.length > 0
    ? body.collections.filter((c) => allowed.includes(c))
    : allowed;

  const primaryDb = getPrimaryDb(deps);
  const backupDb = getBackupDb(deps);
  const sourceDb = direction === 'backup-to-primary' ? backupDb : primaryDb;
  const targetDb = direction === 'backup-to-primary' ? primaryDb : backupDb;
  const nowIso = new Date().toISOString();

  const summary = {
    direction,
    dryRun,
    onlyPending,
    toCreate: 0,
    toUpdate: 0,
    skippedNewer: 0,
    unchanged: 0,
    totalScanned: 0,
    moved: 0,
    byCollection: {}
  };

  let partial = false;
  let quotaExhausted = false;
  let stopError = null;

  for (const colName of requested) {
    const colStats = { scanned: 0, toCreate: 0, toUpdate: 0, skippedNewer: 0, unchanged: 0, moved: 0 };
    summary.byCollection[colName] = colStats;

    try {
      const sourceCol = sourceDb.collection(colName);
      const sourceQuery = onlyPending ? sourceCol.where('_failoverPendingSync', '==', true) : sourceCol;
      const sourceSnap = await sourceQuery.get();
      const targetCol = targetDb.collection(colName);

      const targetWrites = [];
      const backupClearWrites = [];

      for (const docSnap of sourceSnap.docs || []) {
        colStats.scanned += 1;
        summary.totalScanned += 1;

        const docId = docSnap.id;
        const srcRaw = docSnap.data() || {};
        const cleanData = stripFailoverMeta(srcRaw);
        const targetRef = targetCol.doc(docId);
        const targetSnap = await targetRef.get();

        if (!targetSnap.exists) {
          colStats.toCreate += 1;
          summary.toCreate += 1;
          targetWrites.push({
            ref: targetRef,
            data: direction === 'primary-to-backup'
              ? { ...cleanData, _failoverPendingSync: false }
              : cleanData,
            options: { merge: true }
          });
          if (direction === 'backup-to-primary') {
            backupClearWrites.push({
              ref: sourceCol.doc(docId),
              data: { _failoverPendingSync: false, _failoverSyncedAt: nowIso },
              options: { merge: true }
            });
          }
          continue;
        }

        const tgtRaw = targetSnap.data() || {};
        if (colName === 'booked_slots') {
          const srcSlots = Array.isArray(cleanData.slots) ? cleanData.slots : [];
          const tgtSlots = Array.isArray(tgtRaw.slots) ? tgtRaw.slots : [];
          const mergedSlots = [...new Set([...tgtSlots, ...srcSlots])];
          if (mergedSlots.length === tgtSlots.length) {
            colStats.unchanged += 1;
            summary.unchanged += 1;
            if (direction === 'backup-to-primary' && srcRaw._failoverPendingSync) {
              backupClearWrites.push({
                ref: sourceCol.doc(docId),
                data: { _failoverPendingSync: false, _failoverSyncedAt: nowIso },
                options: { merge: true }
              });
            }
            continue;
          }
          colStats.toUpdate += 1;
          summary.toUpdate += 1;
          targetWrites.push({
            ref: targetRef,
            data: {
              date: docId,
              slots: mergedSlots,
              updatedAt: nowIso,
              ...(direction === 'primary-to-backup' ? { _failoverPendingSync: false } : {})
            },
            options: { merge: true }
          });
          if (direction === 'backup-to-primary') {
            backupClearWrites.push({
              ref: sourceCol.doc(docId),
              data: { _failoverPendingSync: false, _failoverSyncedAt: nowIso },
              options: { merge: true }
            });
          }
          continue;
        }

        const srcMs = getComparableTimestampMs(srcRaw);
        const tgtMs = getComparableTimestampMs(tgtRaw);
        if (tgtMs > srcMs) {
          colStats.skippedNewer += 1;
          summary.skippedNewer += 1;
          continue;
        }
        if (tgtMs === srcMs && JSON.stringify(stripFailoverMeta(tgtRaw)) === JSON.stringify(cleanData)) {
          colStats.unchanged += 1;
          summary.unchanged += 1;
          if (direction === 'backup-to-primary' && srcRaw._failoverPendingSync) {
            backupClearWrites.push({
              ref: sourceCol.doc(docId),
              data: { _failoverPendingSync: false, _failoverSyncedAt: nowIso },
              options: { merge: true }
            });
          }
          continue;
        }

        colStats.toUpdate += 1;
        summary.toUpdate += 1;
        targetWrites.push({
          ref: targetRef,
          data: direction === 'primary-to-backup'
            ? { ...cleanData, _failoverPendingSync: false }
            : cleanData,
          options: { merge: true }
        });
        if (direction === 'backup-to-primary') {
          backupClearWrites.push({
            ref: sourceCol.doc(docId),
            data: { _failoverPendingSync: false, _failoverSyncedAt: nowIso },
            options: { merge: true }
          });
        }
      }

      if (!dryRun && targetWrites.length > 0) {
        await commitBatchedWrites(targetDb, targetWrites);
        colStats.moved += targetWrites.length;
        summary.moved += targetWrites.length;
      }
      if (!dryRun && backupClearWrites.length > 0) {
        await commitBatchedWrites(sourceDb, backupClearWrites);
      }
    } catch (err) {
      if (isQuotaExhaustedError(err)) {
        partial = true;
        quotaExhausted = true;
        stopError = 'Target database reached its daily limit. Please try again later to finish remaining items.';
        break;
      }
      throw err;
    }
  }

  if (!dryRun && direction === 'backup-to-primary' && summary.moved > 0 && !quotaExhausted) {
    const auditId = `failover_migrate_${Date.now()}`;
    primaryDb.collection('audit_logs').doc(auditId).set({
      id: auditId,
      timestamp: nowIso,
      category: 'SYSTEM_BACKUP',
      action: `Backup Migration Completed (${summary.moved} item(s))`,
      details: `Moved ${summary.toCreate} new and ${summary.toUpdate} updated item(s) from backup to main record (${summary.skippedNewer} newer skipped).`,
      actor: actor.email,
      status: 'SUCCESS',
      metadata: { direction, moved: summary.moved, skippedNewer: summary.skippedNewer }
    }).catch(() => {});
  }

  resetFailoverStatusCache();

  return res.status(200).json({
    ok: !partial,
    partial,
    quotaExhausted,
    error: stopError,
    summary
  });
}

export async function handleFailoverRequest(req, res, deps = {}) {
  if (handleCors(req, res)) return;
  const action = resolveAction(req);

  try {
    switch (action) {
      case 'status':
        return await handleStatus(req, res, deps);
      case 'slots':
        return await handleSlots(req, res, deps);
      case 'register':
        return await handleRegister(req, res, deps);
      case 'appointment-update':
        return await handleAppointmentUpdate(req, res, deps);
      case 'appointment-delete':
        return await handleAppointmentDelete(req, res, deps);
      case 'appointments':
        return await handleAppointmentsList(req, res, deps);
      case 'prescription':
        return await handlePrescription(req, res, deps);
      case 'shared-rx':
        return await handleSharedRx(req, res, deps);
      case 'migrate':
        return await handleMigrate(req, res, deps);
      default:
        return res.status(404).json({ error: `Unknown failover action: ${action}` });
    }
  } catch (err) {
    if (isQuotaExhaustedError(err)) {
      return res.status(429).json({
        ok: false,
        quotaExhausted: true,
        error: 'Database daily limit reached. Please try again later.'
      });
    }
    return sendError(res, err, 'Backup service request failed.');
  }
}
