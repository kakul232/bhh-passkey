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
 * Parse the WHATSAPP_TEMPLATES JSON array environment variable.
 * Expected format:
 *   [{"type":"booking","template":"appointment_confirmation_1","lang":"en_US"}]
 */
export function parseWhatsAppTemplates(raw = process.env.WHATSAPP_TEMPLATES) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) {
    throw new Error('Missing required environment variable: WHATSAPP_TEMPLATES');
  }

  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error('Invalid JSON in environment variable: WHATSAPP_TEMPLATES');
  }

  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error('WHATSAPP_TEMPLATES must be a non-empty JSON array.');
  }

  return parsed
    .map((entry) => ({
      type: String(entry?.type || '').trim().toLowerCase(),
      templateName: String(entry?.template || entry?.templateName || '').trim(),
      languageCode: String(entry?.lang || entry?.languageCode || '').trim()
    }))
    .filter((entry) => entry.type && entry.templateName && entry.languageCode);
}

function matchesLangFamily(code, pref) {
  const c = String(code || '').toLowerCase();
  const p = String(pref || '').toLowerCase();
  return c === p || c.startsWith(`${p}_`) || c.startsWith(`${p}-`);
}

/**
 * Resolve Meta template target(s) [{ templateName, languageCode }] from WHATSAPP_TEMPLATES.
 */
export function resolveTemplateTargets(type, clinicSettings = {}, patientPreferredLang = '') {
  const targetType = String(type || '').trim().toLowerCase();
  const entries = parseWhatsAppTemplates().filter((e) => e.type === targetType);

  if (entries.length === 0) {
    throw new Error(`No WhatsApp template configured in WHATSAPP_TEMPLATES for type "${targetType}".`);
  }

  // Respect explicit doctor-selected template override from Doctor Config (strictly 1 template)
  const selectedTemplate = String(clinicSettings?.whatsappSelectedTemplates?.[targetType] || '').trim();
  if (selectedTemplate && selectedTemplate !== 'auto') {
    const matchedOverride = entries.find((e) => e.templateName === selectedTemplate);
    if (matchedOverride) return [matchedOverride];
  }

  const rawPref = String(patientPreferredLang || '').trim().toLowerCase();
  const clinicDefault = String(clinicSettings?.whatsappDefaultLang || 'en').trim().toLowerCase();

  if (rawPref) {
    const matched = entries.find((e) => matchesLangFamily(e.languageCode, rawPref));
    if (matched) return [matched];
  }

  if (clinicDefault === 'bilingual') {
    return entries;
  }

  if (clinicDefault) {
    const matched = entries.find((e) => matchesLangFamily(e.languageCode, clinicDefault));
    if (matched) return [matched];
  }

  return [entries[0]];
}

/**
 * Resolve Meta template name & language codes from WHATSAPP_TEMPLATES.
 */
export function resolveTemplateTarget(type, clinicSettings = {}, patientPreferredLang = '') {
  const targets = resolveTemplateTargets(type, clinicSettings, patientPreferredLang);
  return {
    templateName: targets[0].templateName,
    languageCodes: targets.map((t) => t.languageCode),
    targets
  };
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
 * Build Meta template components for daily follow-up reminder (`bhh_followup_as`).
 * URL button opens /booking pre-selected as Follow-up with previous Booking ID (no token/PHI in URL).
 */
export function buildFollowupReminderComponents(apt, statusLabel, targetDateStr, rxShareToken = '') {
  const bookingId = String(apt.id || '').trim();
  const urlSuffix = `?type=followup&caseId=${encodeURIComponent(bookingId)}`;
  const feedbackToken = String(rxShareToken || apt.rxShareToken || '').trim();
  const feedbackUrlSuffix = feedbackToken
    ? `${encodeURIComponent(bookingId)}^${encodeURIComponent(feedbackToken)}`
    : '';

  const headerImageUrl = (
    process.env.WHATSAPP_FOLLOWUP_HEADER_IMAGE_URL ||
    'https://barmanhomoeohall.in/whatsapp/followup-reminder.jpg'
  ).trim();
  const includeHeaderImage = String(process.env.WHATSAPP_FOLLOWUP_HAS_HEADER_IMAGE ?? 'true').trim().toLowerCase() !== 'false';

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
        { type: 'text', text: String(statusLabel || '').trim() },
        { type: 'text', text: String(targetDateStr || '').trim() },
        { type: 'text', text: bookingId }
      ]
    },
    {
      type: 'button',
      sub_type: 'url',
      index: '0',
      parameters: [
        { type: 'text', text: urlSuffix }
      ]
    },
    ...(feedbackUrlSuffix
      ? [{
          type: 'button',
          sub_type: 'url',
          index: '1',
          parameters: [
            { type: 'text', text: feedbackUrlSuffix }
          ]
        }]
      : [])
  ];
}

/**
 * Build Meta template components for WhatsApp OTP login (`bhh_otp`).
 * Authentication templates with a Copy Code / One-Tap button require both body and url button params.
 */
export function buildOtpComponents(otp, options = {}) {
  const code = String(otp || '').trim();
  const purpose = String(options.purpose || 'Login').trim();
  const hasCopyButton = options.hasCopyButton !== undefined
    ? Boolean(options.hasCopyButton)
    : String(process.env.WHATSAPP_OTP_HAS_COPY_BUTTON ?? 'true').trim().toLowerCase() !== 'false';

  const components = [
    {
      type: 'body',
      parameters: [
        { type: 'text', text: code },
        { type: 'text', text: purpose }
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
 * Send a free-form WhatsApp text reply via Meta Cloud API.
 * Only delivers within Meta's 24-hour customer service window after an inbound patient message.
 */
export async function sendTextMessage({ to, text, fetchImpl = fetch }) {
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
      type: 'text',
      text: { body: String(text || '').trim() }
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

  return {
    ok: true,
    messageId: data?.messages?.[0]?.id || null,
    raw: data
  };
}

/**
 * Build a readable summary text of the actual template message sent to the patient,
 * stored in `whatsapp_logs.text` so WhatsApp Chat Inbox shows real message content
 * instead of just `Sent bhh_confirmation_as (BHH-...)`.
 */
export function buildTemplateLogText({
  kind,
  apt = {},
  languageCode = '',
  templateName = '',
  statusLabel = '',
  targetDateStr = ''
} = {}) {
  const isAs = /^as\b|_as$/i.test(String(languageCode || '').trim())
    || /_as$/i.test(String(templateName || '').trim());
  const name = String(apt.patientName || 'Patient').trim();
  const bookingId = String(apt.id || '').trim();
  const dateAndTime = [apt.date, apt.timeSlot]
    .map((v) => String(v || '').trim())
    .filter(Boolean)
    .join(' at ');

  if (kind === 'booking') {
    const visitType = formatVisitType(apt);
    if (isAs) {
      return `নমস্কাৰ ${name}, বৰ্মন হোমিঅ' হলত ডাঃ বৰ্মনৰ সৈতে আপোনাৰ পৰামৰ্শৰ সময় নিশ্চিত হ'ল।\n\nপৰামৰ্শৰ সময়: ${dateAndTime || 'Scheduled Slot'}\nধৰণ: ${visitType}\nবুকিং নং: ${bookingId}\n\n- অনুগ্ৰহ কৰি দিয়া সময়ৰ ৩০ মিনিট আগতে ক্লিনিকত উপস্থিত থাকিলে সুবিধা হ'ব।\n- কোনো অসুবিধা হ'লে বা সময় সলনি কৰিবলগীয়া থাকিলে আমাক নিঃসংকোচে জনাব।\n\nআপোনাৰ সুস্বাস্থ্য কামনা কৰিলোঁ। 🙏`;
    }
    return `Namaskar ${name}, your appointment at Barman Homoeo Hall is confirmed.\nDate & Time: ${dateAndTime || 'Scheduled Slot'}\nVisit Type: ${visitType}\nBooking ID: ${bookingId}`;
  }

  if (kind === 'feedback') {
    if (isAs) {
      return `নমস্কাৰ ${name}, আজি বৰ্মন হোমিঅ' হলত ডাঃ বৰ্মনৰ সৈতে আপোনাৰ পৰামৰ্শ সম্পূৰ্ণ হ'ল।\n\nবুকিং নং: ${bookingId}\nতাৰিখ আৰু সময়: ${dateAndTime || 'Scheduled Slot'}\n\nঅনুগ্ৰহ কৰি দিয়া নিয়ম অনুসৰি ঔষধবোৰ নিয়মীয়াকৈ ল'ব। আজিৰ পৰামৰ্শ কেনে পালে, সময় পালে তলৰ বুটামত টিপি আমাক জনালে বৰ ভাল লাগিব। কিবা বুজিবলৈ অসুবিধা হ'লে বা সুধিবলগীয়া থাকিলে নিশ্চয় জনাব।\n\nআপোনাৰ সুস্বাস্থ্য কামনা কৰিলোঁ। 🙏💐`;
    }
    return `Namaskar ${name}, thank you for visiting Barman Homoeo Hall (${dateAndTime || 'your recent visit'}).\nBooking ID: ${bookingId}\nShare your feedback and view your prescription using the link sent.`;
  }

  if (kind === 'followup') {
    if (isAs) {
      return `নমস্কাৰ ${name}, আপুনি ভালে আছেনে? বৰ্মন হোমিঅ' হলৰ পৰা আপোনাৰ পৰৱৰ্তী চেকআপৰ (Follow-up) কথা মনত পেলাই দিবলৈ মেছেজটো দিলোঁ।\n\n*স্থিতি*: ${statusLabel || ''}\n*তাৰিখ*: ${targetDateStr || ''}\n*বুকিং নং*: ${bookingId}\n\nআশা কৰোঁ আপুনি সময়মতে দৰৱবোৰ খাই আছে আৰু আগতকৈ ভালে পাইছে।\nআহোঁতে অনুগ্ৰহ কৰি আগৰ প্ৰেছক্ৰিপশ্যন আৰু সকলো লেব ৰিপ'ৰ্ট লগত আনিব।\n\nতলৰ বুটামত টিপি আপোনাৰ সুবিধা অনুসৰি এটা সময় বাছি বুক কৰি ল'ব।\nকিবা সুধিবলগীয়া থাকিলে আমাক নিঃসংকোচে জনাব।\n\nআমি আপোনাক সহায় কৰিবলৈ সদায় আছোঁ। সুস্থ হৈ থাকক! 🙏`;
    }
    return `Namaskar ${name}, follow-up consultation reminder (${statusLabel || ''}).\nTarget Date: ${targetDateStr || ''}\nBooking ID: ${bookingId}`;
  }

  return '';
}

/**
 * Format Meta webhook `statuses[].errors` into a single human-readable error string.
 */
export function formatMetaStatusError(errors) {
  if (!Array.isArray(errors) || errors.length === 0) return null;
  const parts = errors
    .map((err) => {
      if (!err) return '';
      if (typeof err === 'string') return err.trim();
      const code = err.code ?? '';
      const title = String(err.title || err.message || '').trim();
      const details = String(err.error_data?.details || err.details || '').trim();
      const msg = details && details !== title
        ? (title ? `${title} — ${details}` : details)
        : title;
      if (code && msg) return `${code}: ${msg}`;
      if (code) return `Error ${code}`;
      return msg;
    })
    .filter(Boolean);
  return parts.length > 0 ? parts.join('; ') : null;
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
 * Unwraps nested `data.clinicSettings` saved by the frontend store while preserving top-level keys.
 */
export async function getClinicSettings(db) {
  const snap = await db.collection('clinic_config').doc('settings').get();
  if (!snap.exists) return {};
  const data = snap.data() || {};
  const nested = data.clinicSettings && typeof data.clinicSettings === 'object'
    ? data.clinicSettings
    : {};
  return { ...data, ...nested };
}
