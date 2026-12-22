import { randomInt } from 'node:crypto';

const DEFAULT_GRAPH_VERSION = 'v21.0';
const DEFAULT_DOCTOR_NAME = 'Dr Deep Jyoti Barman, BHMS, MD';
const BASE62_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/**
 * Normalize an Indian or international phone number to WhatsApp Cloud API digits (e.g. 91XXXXXXXXXX).
 */
export function normalizeWhatsAppPhone(phone, defaultCountryCode = '91') {
  const digits = String(phone || '').replace(/\D+/g, '');
  if (!digits) return '';
  if (digits.length === 10) return `${defaultCountryCode}${digits}`;
  if (digits.length === 11 && digits.startsWith('0')) return `${defaultCountryCode}${digits.slice(1)}`;
  return digits;
}

/**
 * Validate normalized WhatsApp phone digits length (E.164 without '+').
 */
export function isValidWhatsAppPhone(digits) {
  return typeof digits === 'string' && digits.length >= 10 && digits.length <= 15;
}

/**
 * Validate Barman Homoeo Hall booking ID format.
 */
export function isValidBookingId(bookingId) {
  return typeof bookingId === 'string' && /^BHH-[A-Za-z0-9-]{3,32}$/.test(bookingId.trim());
}

/**
 * Resolve Meta template name & language codes from clinic settings and patient preference.
 */
export function resolveTemplateTarget(type, clinicSettings = {}, patientPreferredLang = '') {
  const envKey = type === 'feedback' ? 'WHATSAPP_FEEDBACK_TEMPLATE' : 'WHATSAPP_BOOKING_TEMPLATE';
  const templateName = String(process.env[envKey] || '').trim();
  if (!templateName) {
    throw new Error(`Missing required environment variable: ${envKey}`);
  }

  const enCode = (process.env.WHATSAPP_LANG_EN || 'en_US').trim();
  const asCode = (process.env.WHATSAPP_LANG_AS || 'as').trim();

  const rawPref = String(patientPreferredLang || '').trim().toLowerCase();
  const clinicDefault = String(clinicSettings?.whatsappDefaultLang || 'en').trim().toLowerCase();

  if (rawPref === 'as') {
    return { templateName, languageCodes: [asCode] };
  }
  if (rawPref === 'en') {
    return { templateName, languageCodes: [enCode] };
  }
  if (clinicDefault === 'bilingual') {
    return { templateName, languageCodes: [enCode, asCode] };
  }
  if (clinicDefault === 'as') {
    return { templateName, languageCodes: [asCode] };
  }
  return { templateName, languageCodes: [enCode] };
}

/**
 * Format appointment visit type cleanly for template parameters.
 */
export function formatVisitType(apt = {}) {
  const base = String(apt.type || 'In-Clinic Consultation').trim();
  if (apt.parentAppointmentId || apt.isFollowUp) {
    return `${base} (Follow-up)`;
  }
  return base;
}

/**
 * Build Meta template components for booking confirmation.
 */
export function buildBookingConfirmationComponents(apt, _clinicSettings = {}, templateName = '') {
  const resolvedTemplate = String(templateName || process.env.WHATSAPP_BOOKING_TEMPLATE || '').trim();
  const bookingId = String(apt.id || '').trim();
  const phone10 = normalizeWhatsAppPhone(apt.patientPhone).slice(-10);
  const passButtonParam = phone10.length === 10
    ? `${encodeURIComponent(bookingId)}/${encodeURIComponent(phone10)}`
    : encodeURIComponent(bookingId);
  const dateAndTime = [apt.date, apt.timeSlot]
    .map((v) => String(v || '').trim())
    .filter(Boolean)
    .join(' at ');

  const headerImageUrl = (
    process.env.WHATSAPP_BOOKING_HEADER_IMAGE_URL ||
    process.env.WHATSAPP_HEADER_IMAGE_URL ||
    'https://barmanhomoeohall.in/whatsapp/booking-confirmation.jpg'
  ).trim();
  const hasHeaderImageEnv = String(process.env.WHATSAPP_BOOKING_HAS_HEADER_IMAGE || '').trim().toLowerCase();
  const includeHeaderImage = hasHeaderImageEnv === 'true'
    || (hasHeaderImageEnv !== 'false' && resolvedTemplate !== 'bhh_booking_confirmation_2');

  return [
    ...(includeHeaderImage
      ? [{
          type: 'header',
          parameters: [
            {
              type: 'image',
              image: { link: headerImageUrl }
            }
          ]
        }]
      : []),
    {
      type: 'body',
      parameters: [
        { type: 'text', text: String(apt.patientName || 'Patient').trim() },
        { type: 'text', text: dateAndTime || 'Scheduled Slot' },
        { type: 'text', text: formatVisitType(apt) },
        { type: 'text', text: bookingId }
      ]
    },
    {
      type: 'button',
      sub_type: 'url',
      index: '0',
      parameters: [
        { type: 'text', text: passButtonParam }
      ]
    }
  ];
}

/**
 * Build Meta template components for post-visit feedback & follow-up link.
 */
export function buildFeedbackComponents(apt, rxShareToken, templateName = '') {
  const resolvedTemplate = String(templateName || process.env.WHATSAPP_FEEDBACK_TEMPLATE || '').trim();
  const bookingId = String(apt.id || '').trim();
  const feedbackButtonParam = `${encodeURIComponent(bookingId)}^${encodeURIComponent(rxShareToken)}`;
  const visitDateTime = [apt.date, apt.timeSlot]
    .map((v) => String(v || '').trim())
    .filter(Boolean)
    .join(' at ');
  const headerImageUrl = (
    process.env.WHATSAPP_FEEDBACK_HEADER_IMAGE_URL ||
    process.env.WHATSAPP_HEADER_IMAGE_URL ||
    'https://barmanhomoeohall.in/whatsapp/feedback-request.jpg'
  ).trim();

  return [
    ...(resolvedTemplate === 'feedback_survey_1'
      ? [{
          type: 'header',
          parameters: [
            {
              type: 'image',
              image: { link: headerImageUrl }
            }
          ]
        }]
      : []),
    {
      type: 'body',
      parameters: [
        { type: 'text', text: String(apt.patientName || 'Patient').trim() },
        { type: 'text', text: bookingId },
        { type: 'text', text: visitDateTime || 'your recent visit' }
      ]
    },
    {
      type: 'button',
      sub_type: 'url',
      index: '0',
      parameters: [
        { type: 'text', text: feedbackButtonParam }
      ]
    }
  ];
}

/**
 * Build Meta template components for WhatsApp OTP login (`bhh_otp`).
 * Authentication templates with a Copy Code / One-Tap button require both body and url button params.
 */
export function buildOtpComponents(otp, options = {}) {
  const code = String(otp || '').trim();
  const hasCopyButton = options.hasCopyButton !== undefined
    ? Boolean(options.hasCopyButton)
    : String(process.env.WHATSAPP_OTP_HAS_COPY_BUTTON ?? 'true').trim().toLowerCase() !== 'false';

  const components = [
    {
      type: 'body',
      parameters: [
        { type: 'text', text: code }
      ]
    }
  ];

  if (hasCopyButton) {
    components.push({
      type: 'button',
      sub_type: 'url',
      index: '0',
      parameters: [
        { type: 'text', text: code }
      ]
    });
  }

  return components;
}

/**
 * Generate a 12-char Base62 capability token using Node crypto.
 */
export function generateShareToken(length = 12) {
  let token = '';
  for (let i = 0; i < length; i += 1) {
    token += BASE62_ALPHABET[randomInt(0, BASE62_ALPHABET.length)];
  }
  return token;
}

/**
 * Build sanitized public Rx snapshot matching frontend store.buildSanitizedPublicRxData.
 */
export function buildSanitizedPublicRxData(apt, token, tokenCreatedAt) {
  const remedies = apt.prescription?.remedies
    || apt.consultation?.remedies
    || (apt.consultation?.remedy
      ? [{
          remedy: apt.consultation.remedy || '',
          potency: apt.consultation.potency || '',
          dosage: apt.consultation.dosage || ''
        }]
      : []);

  return {
    id: apt.id || '',
    appointmentId: apt.id || '',
    date: apt.date || '',
    timeSlot: apt.timeSlot || '',
    status: apt.status || '',
    patientName: apt.patientName || '',
    patientAge: apt.patientAge || '',
    patientGender: apt.patientGender || '',
    patientPhone: apt.patientPhone || '',
    patientEmail: apt.patientEmail || '',
    patientAddress: apt.patientAddress || apt.address || '',
    doctorName: apt.doctorName || DEFAULT_DOCTOR_NAME,
    doctorId: apt.doctorId || 'doc-1',
    location: apt.location || apt.city || apt.address || apt.patientAddress || '',
    chiefComplaint: apt.chiefComplaint || apt.consultation?.chiefComplaint || '',
    hasFeedback: Boolean(apt.patientFeedback),
    patientFeedback: apt.patientFeedback || null,
    vitals: apt.vitals || apt.consultation?.vitals || null,
    prescription: apt.prescription || null,
    consultation: {
      remedies,
      instructions: apt.prescription?.instructions || apt.consultation?.instructions || '',
      dietAdvice: apt.consultation?.dietAdvice || '',
      followUp: apt.prescription?.followUp || apt.consultation?.followUp || null,
      followUpText: apt.prescription?.followUpText || apt.consultation?.followUpText || ''
    },
    rxShareToken: token,
    rxShareTokenCreatedAt: tokenCreatedAt
  };
}

/**
 * Ensure an appointment has a >=12-char rxShareToken and a synced shared_prescriptions/{token} doc.
 */
export async function ensureRxShareToken(db, apt) {
  const existingToken = typeof apt.rxShareToken === 'string' && apt.rxShareToken.length >= 12
    ? apt.rxShareToken
    : '';
  const token = existingToken || generateShareToken(12);
  const tokenCreatedAt = apt.rxShareTokenCreatedAt || new Date().toISOString();

  if (!existingToken) {
    await db.collection('appointments').doc(apt.id).update({
      rxShareToken: token,
      rxShareTokenCreatedAt: tokenCreatedAt
    });
  }

  const publicRxPayload = buildSanitizedPublicRxData(apt, token, tokenCreatedAt);
  await db.collection('shared_prescriptions').doc(token).set(publicRxPayload, { merge: true });

  return token;
}

/**
 * Send a WhatsApp template message via Meta Graph API.
 */
export async function sendTemplateMessage({
  to,
  templateName,
  languageCode = 'en',
  components = [],
  fetchImpl = fetch
}) {
  const phoneNumberId = (process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim();
  const accessToken = (process.env.WHATSAPP_ACCESS_TOKEN || '').trim();

  if (!phoneNumberId || !accessToken) {
    return {
      ok: false,
      skipped: true,
      reason: 'whatsapp_not_configured'
    };
  }

  const graphVersion = (process.env.WHATSAPP_GRAPH_VERSION || DEFAULT_GRAPH_VERSION).trim();
  const endpoint = `https://graph.facebook.com/${graphVersion}/${encodeURIComponent(phoneNumberId)}/messages`;

  const response = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'template',
      template: {
        name: templateName,
        language: { code: languageCode },
        components
      }
    })
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    return {
      ok: false,
      status: response.status,
      error: data?.error?.message || `Meta API error (${response.status})`,
      raw: data
    };
  }

  const messageId = data?.messages?.[0]?.id || null;
  return {
    ok: true,
    messageId,
    raw: data
  };
}

/**
 * Persist an audit/delivery entry in whatsapp_logs.
 */
export async function writeWhatsAppLog(db, entry) {
  try {
    await db.collection('whatsapp_logs').add({
      ...entry,
      createdAt: new Date().toISOString()
    });
  } catch (err) {
    console.warn('Failed writing whatsapp_logs entry:', err?.message || err);
  }
}

/**
 * Read clinic_config/settings safely with empty object fallback.
 */
export async function getClinicSettings(db) {
  const snap = await db.collection('clinic_config').doc('settings').get();
  return snap.exists ? (snap.data() || {}) : {};
}
