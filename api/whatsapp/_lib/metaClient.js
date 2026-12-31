import { createHash, randomInt } from 'node:crypto';
import { Timestamp } from 'firebase-admin/firestore';

const DEFAULT_GRAPH_VERSION = 'v21.0';
const DEFAULT_DOCTOR_NAME = 'Dr Deep Jyoti Barman, BHMS, MD';
const BASE62_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const MONTH_NAMES_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAY_NAMES_FULL = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export const TEMPLATE_CACHE_COLLECTION = 'whatsapp_template_cache';
export const TEMPLATE_CACHE_TTL_MS = 3 * 24 * 60 * 60 * 1000; // 3 days
export const WHATSAPP_LOG_RETENTION_DAYS = 15;

export function buildWhatsAppLogExpiry(nowMs = Date.now()) {
  return Timestamp.fromMillis(nowMs + WHATSAPP_LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000);
}

const templateMemoryCache = new Map();
const inFlightTemplateFetches = new Map();
let wabaIdMemoryCache = null;
let templateListCache = null;
const TEMPLATE_LIST_CACHE_TTL_MS = 60 * 1000; // 60s
const TEMPLATE_LIST_MAX_PAGES = 5;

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
 * Resolve Meta template target(s) [{ templateName, languageCode }] from Clinic Settings overrides
 * (`whatsappSelectedTemplates` + `whatsappSelectedTemplateLangs`) with optional legacy WHATSAPP_TEMPLATES fallback.
 */
export function resolveTemplateTargets(type, clinicSettings = {}, patientPreferredLang = '') {
  const targetType = String(type || '').trim().toLowerCase();

  // Primary source of truth: doctor-configured template name + Meta language code in Clinic Settings
  const selectedTemplate = String(clinicSettings?.whatsappSelectedTemplates?.[targetType] || '').trim();
  const selectedLang = String(clinicSettings?.whatsappSelectedTemplateLangs?.[targetType] || '').trim();
  if (selectedTemplate && selectedTemplate !== 'auto' && selectedLang) {
    return [{ templateName: selectedTemplate, languageCode: selectedLang }];
  }

  if (selectedTemplate && selectedTemplate !== 'auto' && !selectedLang) {
    // Allow legacy lookup if template exists in WHATSAPP_TEMPLATES; otherwise require language code
    const rawEnv = String(process.env.WHATSAPP_TEMPLATES || '').trim();
    if (!rawEnv) {
      throw new Error(
        `Selected WhatsApp template "${selectedTemplate}" for "${targetType}" requires a Meta language code in Clinic Settings.`
      );
    }
    const entries = parseWhatsAppTemplates(rawEnv).filter((e) => e.type === targetType);
    const matchedOverride = entries.find((e) => e.templateName === selectedTemplate);
    if (matchedOverride) return [matchedOverride];
    throw new Error(
      `Selected WhatsApp template "${selectedTemplate}" for "${targetType}" requires a Meta language code in Clinic Settings.`
    );
  }

  const rawEnv = String(process.env.WHATSAPP_TEMPLATES || '').trim();
  if (!rawEnv) {
    throw new Error(
      `No WhatsApp template configured for "${targetType}". Enter template name and language in Clinic Settings.`
    );
  }

  const entries = parseWhatsAppTemplates(rawEnv).filter((e) => e.type === targetType);

  if (entries.length === 0) {
    throw new Error(
      `No WhatsApp template configured for "${targetType}". Enter template name and language in Clinic Settings.`
    );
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
 * Format an ISO date (YYYY-MM-DD) using clinicSettings.dateFormat (timezone-safe UTC math).
 * Matches homeo/src/utils/dateUtils.js formatDate().
 */
export function formatClinicDate(dateInput, clinicSettings = {}) {
  const raw = String(dateInput || '').trim();
  if (!raw) return '';

  const isoMatch = raw.split('T')[0].match(/^(\d{4})-(\d{2})-(\d{2})$/);
  let d;
  if (isoMatch) {
    d = new Date(Date.UTC(Number(isoMatch[1]), Number(isoMatch[2]) - 1, Number(isoMatch[3])));
  } else {
    d = new Date(raw);
  }
  if (Number.isNaN(d.getTime())) return raw;

  const fmt = String(clinicSettings?.dateFormat || 'DD/MM/YYYY').trim();
  const day = String(d.getUTCDate()).padStart(2, '0');
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  const year = d.getUTCFullYear();

  switch (fmt) {
    case 'DD/MM/YYYY':
      return `${day}/${month}/${year}`;
    case 'DD MMM YYYY':
      return `${day} ${MONTH_NAMES_SHORT[d.getUTCMonth()]} ${year}`;
    case 'YYYY-MM-DD':
      return `${year}-${month}-${day}`;
    case 'MM/DD/YYYY':
      return `${month}/${day}/${year}`;
    case 'Weekday, DD MMM YYYY':
      return `${DAY_NAMES_FULL[d.getUTCDay()]}, ${day} ${MONTH_NAMES_SHORT[d.getUTCMonth()]} ${year}`;
    default:
      return `${day}/${month}/${year}`;
  }
}

/**
 * Format a time slot string using clinicSettings.timeFormat ('12h' | '24h').
 */
export function formatClinicTime(timeStr, clinicSettings = {}) {
  const raw = String(timeStr || '').trim();
  if (!raw) return '';

  const fmt = String(clinicSettings?.timeFormat || '12h').trim().toLowerCase();
  const m12 = raw.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
  const m24 = raw.match(/^(\d{1,2}):(\d{2})$/);

  let h;
  let m;
  if (m12) {
    h = Number(m12[1]);
    m = Number(m12[2]);
    const isPm = m12[3].toUpperCase() === 'PM';
    if (h === 12) h = 0;
    if (isPm) h += 12;
  } else if (m24) {
    h = Number(m24[1]);
    m = Number(m24[2]);
  } else {
    return raw;
  }

  if (h < 0 || h > 23 || m < 0 || m > 59) return raw;
  if (fmt === '24h') {
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  }
  const period = h >= 12 ? 'PM' : 'AM';
  const displayH = h % 12 === 0 ? 12 : h % 12;
  return `${String(displayH).padStart(2, '0')}:${String(m).padStart(2, '0')} ${period}`;
}

/**
 * Format appointment date + time slot using clinicSettings.dateFormat and timeFormat.
 */
export function formatClinicDateTime(dateInput, timeStr, clinicSettings = {}) {
  const formattedDate = formatClinicDate(dateInput, clinicSettings);
  const formattedTime = formatClinicTime(timeStr, clinicSettings);
  return [formattedDate, formattedTime].filter(Boolean).join(' at ');
}

/**
 * Build Meta template components for booking confirmation.
 */
export function buildBookingConfirmationComponents(apt, clinicSettings = {}, templateName = '') {
  const resolvedTemplate = String(templateName || process.env.WHATSAPP_BOOKING_TEMPLATE || '').trim();
  const bookingId = String(apt.id || '').trim();
  const phone10 = normalizeWhatsAppPhone(apt.patientPhone).slice(-10);
  const passButtonParam = phone10.length === 10
    ? `${encodeURIComponent(bookingId)}/${encodeURIComponent(phone10)}`
    : encodeURIComponent(bookingId);
  const dateAndTime = formatClinicDateTime(apt.date, apt.timeSlot, clinicSettings);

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
export function buildFeedbackComponents(apt, rxShareToken, templateName = '', clinicSettings = {}) {
  const resolvedTemplate = String(templateName || process.env.WHATSAPP_FEEDBACK_TEMPLATE || '').trim();
  const bookingId = String(apt.id || '').trim();
  const feedbackButtonParam = `${encodeURIComponent(bookingId)}^${encodeURIComponent(rxShareToken)}`;
  const visitDateTime = formatClinicDateTime(apt.date, apt.timeSlot, clinicSettings);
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
 * Build Meta template components for daily follow-up reminder (`bhh_followup_as` / `follow_up_as`).
 * URL button base is https://barmanhomoeohall.in/booking/{{1}}
 * so suffix `followup/<bookingId>` opens /booking/followup/<bookingId> (no token/PHI in URL).
 */
export function buildFollowupReminderComponents(
  apt,
  statusLabel,
  targetDateStr,
  rxShareToken = '',
  clinicSettings = {},
  options = {}
) {
  const bookingId = String(apt.id || '').trim();
  const formattedTargetDate = formatClinicDate(targetDateStr, clinicSettings);
  const urlSuffix = `followup/${encodeURIComponent(bookingId)}`;
  const includeFeedbackButton = options.includeFeedbackButton !== undefined
    ? Boolean(options.includeFeedbackButton)
    : String(process.env.WHATSAPP_FOLLOWUP_HAS_FEEDBACK_BUTTON ?? 'false').trim().toLowerCase() === 'true';
  const feedbackToken = includeFeedbackButton ? String(rxShareToken || apt.rxShareToken || '').trim() : '';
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
        { type: 'text', text: formattedTargetDate },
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

function parseStartAtToUnix(startAt) {
  if (startAt === null || startAt === undefined || startAt === '') return null;
  if (typeof startAt === 'number' && Number.isFinite(startAt) && startAt > 0) {
    return startAt > 1e12 ? Math.floor(startAt / 1000) : Math.floor(startAt);
  }
  const str = String(startAt).trim();
  if (/^\d+$/.test(str)) {
    const num = Number(str);
    return num > 1e12 ? Math.floor(num / 1000) : Math.floor(num);
  }
  const ms = Date.parse(str);
  return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : null;
}

/**
 * Fetch Meta WABA pricing_analytics (delivered volume + approximate cost in account currency).
 * Supports optional `startAt` (ISO timestamp or Unix seconds) for exact spend since a balance snapshot.
 * Requires WHATSAPP_ACCESS_TOKEN with whatsapp_business_management and a resolvable WABA ID.
 */
export async function fetchMetaPricingAnalytics({
  days = 30,
  startAt = null,
  fetchImpl = fetch,
  nowMs = Date.now()
} = {}) {
  const accessToken = (process.env.WHATSAPP_ACCESS_TOKEN || '').trim();
  if (!accessToken) {
    return { ok: false, status: 503, error: 'WhatsApp access token is not configured.' };
  }

  const graphVersion = (process.env.WHATSAPP_GRAPH_VERSION || DEFAULT_GRAPH_VERSION).trim();
  const wabaId = await resolveWabaId({ accessToken, graphVersion, fetchImpl, nowMs });
  if (!wabaId) {
    return {
      ok: false,
      status: 503,
      error: 'WHATSAPP_BUSINESS_ACCOUNT_ID is required to fetch Meta pricing analytics.'
    };
  }

  const clampedDays = Math.min(365, Math.max(1, Math.round(Number(days) || 30)));
  const endUnix = Math.floor(nowMs / 1000);
  const parsedStartUnix = parseStartAtToUnix(startAt);
  const minAllowedStartUnix = endUnix - 365 * 24 * 60 * 60;
  const isCustomStart = parsedStartUnix !== null;
  const startUnix = isCustomStart
    ? Math.min(endUnix, Math.max(minAllowedStartUnix, parsedStartUnix))
    : endUnix - clampedDays * 24 * 60 * 60;
  const spanDays = Math.max(0, (endUnix - startUnix) / (24 * 60 * 60));

  // Prefer HALF_HOUR granularity for exact post-snapshot spend windows (<= 30 days)
  const requestAnalytics = async (granularity) => {
    // Single quotes inside metric_types/dimensions are required by Meta Graph API dot-syntax
    const fields = `currency,pricing_analytics.start(${startUnix}).end(${endUnix}).granularity(${granularity}).metric_types(['VOLUME','COST']).dimensions(['PRICING_CATEGORY','COUNTRY','PRICING_TYPE'])`;
    const url = `https://graph.facebook.com/${graphVersion}/${encodeURIComponent(wabaId)}?fields=${fields}`;
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: getTimeoutSignal(8000)
    });
    const data = await res.json().catch(() => ({}));
    return { res, data, granularity };
  };

  try {
    const preferredGranularity = isCustomStart && spanDays <= 30 ? 'HALF_HOUR' : 'DAILY';
    let { res, data, granularity: granularityUsed } = await requestAnalytics(preferredGranularity);

    // Fallback gracefully to DAILY if Meta rejects HALF_HOUR for the requested window
    if (!res.ok && res.status === 400 && preferredGranularity === 'HALF_HOUR') {
      ({ res, data, granularity: granularityUsed } = await requestAnalytics('DAILY'));
    }

    if (!res.ok) {
      return {
        ok: false,
        status: res.status === 401 || res.status === 403 ? res.status : 502,
        error: data?.error?.message || `Meta pricing_analytics error (${res.status})`
      };
    }

    const currency = String(data?.currency || 'INR').trim().toUpperCase();
    const rawPoints = [];
    for (const block of Array.isArray(data?.pricing_analytics?.data) ? data.pricing_analytics.data : []) {
      for (const pt of Array.isArray(block?.data_points) ? block.data_points : []) {
        rawPoints.push(pt);
      }
    }

    const categoryMap = new Map();
    const dailyMap = new Map();
    let totalVolume = 0;
    let totalCost = 0;
    let billableVolume = 0;

    for (const pt of rawPoints) {
      const volume = Number(pt?.volume) || 0;
      const cost = Number(pt?.cost) || 0;
      const category = String(pt?.pricing_category || 'UNKNOWN').toUpperCase();
      const pricingType = String(pt?.pricing_type || 'REGULAR').toUpperCase();
      const country = String(pt?.country || '').toUpperCase();

      totalVolume += volume;
      totalCost += cost;
      if (cost > 0 || pricingType === 'REGULAR') {
        billableVolume += volume;
      }

      const catKey = `${category}__${pricingType}__${country}`;
      const catEntry = categoryMap.get(catKey) || { category, pricingType, country, volume: 0, cost: 0 };
      catEntry.volume += volume;
      catEntry.cost += cost;
      categoryMap.set(catKey, catEntry);

      const startSec = Number(pt?.start);
      if (Number.isFinite(startSec) && startSec > 0) {
        const dateIso = new Intl.DateTimeFormat('en-CA', {
          timeZone: 'Asia/Kolkata',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit'
        }).format(new Date(startSec * 1000));
        const dayEntry = dailyMap.get(dateIso) || { date: dateIso, volume: 0, cost: 0 };
        dayEntry.volume += volume;
        dayEntry.cost += cost;
        dailyMap.set(dateIso, dayEntry);
      }
    }

    const categories = Array.from(categoryMap.values())
      .map((entry) => ({
        ...entry,
        cost: Number(entry.cost.toFixed(4)),
        ratePerMsg: entry.volume > 0 ? Number((entry.cost / entry.volume).toFixed(4)) : 0
      }))
      .sort((a, b) => (b.cost - a.cost) || (b.volume - a.volume));

    const daily = Array.from(dailyMap.values())
      .map((entry) => ({ ...entry, cost: Number(entry.cost.toFixed(4)) }))
      .sort((a, b) => a.date.localeCompare(b.date));

    const roundedTotalCost = Number(totalCost.toFixed(4));
    const totalCostWithGst = Number((roundedTotalCost * 1.18).toFixed(4));

    return {
      ok: true,
      currency,
      days: clampedDays,
      startUnix,
      endUnix,
      startAt: new Date(startUnix * 1000).toISOString(),
      granularity: granularityUsed,
      totalVolume,
      billableVolume,
      freeVolume: Math.max(0, totalVolume - billableVolume),
      totalCost: roundedTotalCost,
      totalCostWithGst,
      categories,
      daily
    };
  } catch (err) {
    return {
      ok: false,
      status: 502,
      error: err?.message || 'Failed contacting Meta pricing_analytics API.'
    };
  }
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

function toTemplateCacheDocId(templateName, languageCode) {
  return `${String(templateName || '').trim()}__${String(languageCode || '').trim()}`
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .slice(0, 128);
}

function getTimeoutSignal(ms = 5000) {
  return typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(ms) : undefined;
}

/**
 * Clear in-memory Meta template cache (used by unit tests).
 */
export function clearMetaTemplateCache() {
  templateMemoryCache.clear();
  inFlightTemplateFetches.clear();
  wabaIdMemoryCache = null;
  templateListCache = null;
}

/**
 * Resolve WhatsApp Business Account (WABA) ID from env or Meta debug_token API.
 */
async function resolveWabaId({ accessToken, graphVersion, fetchImpl = fetch, nowMs = Date.now(), ttlMs = TEMPLATE_CACHE_TTL_MS }) {
  const fromEnv = (process.env.WHATSAPP_BUSINESS_ACCOUNT_ID || process.env.WHATSAPP_WABA_ID || '').trim();
  if (fromEnv) return fromEnv;

  if (wabaIdMemoryCache && nowMs - wabaIdMemoryCache.fetchedAtMs < ttlMs) {
    return wabaIdMemoryCache.wabaId;
  }

  try {
    const res = await fetchImpl(
      `https://graph.facebook.com/${graphVersion}/debug_token?input_token=${encodeURIComponent(accessToken)}`,
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: getTimeoutSignal(5000)
      }
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return null;
    const scopes = data?.data?.granular_scopes;
    if (!Array.isArray(scopes)) return null;

    const match = scopes.find((s) => s?.scope === 'whatsapp_business_management' && s?.target_ids?.length)
      || scopes.find((s) => s?.scope === 'whatsapp_business_messaging' && s?.target_ids?.length);
    const wabaId = match?.target_ids?.[0] ? String(match.target_ids[0]).trim() : '';
    if (!wabaId) return null;

    wabaIdMemoryCache = { wabaId, fetchedAtMs: nowMs };
    return wabaId;
  } catch (err) {
    console.warn('Failed resolving WABA ID from Meta debug_token:', err?.message || err);
    return null;
  }
}

export const DEFAULT_CLINIC_NAME = 'Barman Homoeo Hall';
const CUSTOM_PARAM_PREFIX = 'custom:';
const IMAGE_DEFAULT_KEY = 'image:default';
const UNSUPPORTED_HEADER_FORMATS = new Set(['VIDEO', 'DOCUMENT', 'LOCATION']);

export const TEMPLATE_PARAM_CATALOG = {
  booking: [
    { key: 'patientName', label: 'Patient Name', sample: 'Latika Das', scope: 'text' },
    { key: 'dateAndTime', label: 'Date & Time', sample: '29/12/2026 at 10:00 AM', scope: 'text' },
    { key: 'date', label: 'Visit Date', sample: '29/12/2026', scope: 'text' },
    { key: 'time', label: 'Time Slot', sample: '10:00 AM', scope: 'text' },
    { key: 'visitType', label: 'Visit Type', sample: 'In-Clinic Consultation', scope: 'text' },
    { key: 'bookingId', label: 'Booking ID', sample: 'BHH-65830', scope: 'text' },
    { key: 'doctorName', label: 'Doctor Name', sample: DEFAULT_DOCTOR_NAME, scope: 'text' },
    { key: 'clinicName', label: 'Clinic Name', sample: DEFAULT_CLINIC_NAME, scope: 'text' },
    { key: 'patientPhone', label: 'Patient Phone', sample: '918011912300', scope: 'text' },
    { key: 'bookingPassUrlSuffix', label: 'Pass URL (bookingId/phone10)', sample: 'BHH-65830/8011912300', scope: 'button' }
  ],
  feedback: [
    { key: 'patientName', label: 'Patient Name', sample: 'Latika Das', scope: 'text' },
    { key: 'bookingId', label: 'Booking ID', sample: 'BHH-65830', scope: 'text' },
    { key: 'visitDateTime', label: 'Visit Date & Time', sample: '29/12/2026 at 10:00 AM', scope: 'text' },
    { key: 'afterDays', label: 'Days Since Visit', sample: '20', scope: 'text' },
    { key: 'date', label: 'Visit Date', sample: '29/12/2026', scope: 'text' },
    { key: 'time', label: 'Time Slot', sample: '10:00 AM', scope: 'text' },
    { key: 'doctorName', label: 'Doctor Name', sample: DEFAULT_DOCTOR_NAME, scope: 'text' },
    { key: 'clinicName', label: 'Clinic Name', sample: DEFAULT_CLINIC_NAME, scope: 'text' },
    { key: 'feedbackUrlSuffix', label: 'Feedback URL (bookingId^rxToken)', sample: 'BHH-65830^AbCdEf123456', scope: 'button' }
  ],
  followup: [
    { key: 'patientName', label: 'Patient Name', sample: 'Latika Das', scope: 'text' },
    { key: 'statusLabel', label: 'Due / Overdue Label', sample: 'Due Today', scope: 'text' },
    { key: 'targetDate', label: 'Follow-up Due Date', sample: '29/12/2026', scope: 'text' },
    { key: 'bookingId', label: 'Booking ID', sample: 'BHH-65830', scope: 'text' },
    { key: 'lastVisitDate', label: 'Last Visit Date', sample: '22/12/2026', scope: 'text' },
    { key: 'doctorName', label: 'Doctor Name', sample: DEFAULT_DOCTOR_NAME, scope: 'text' },
    { key: 'clinicName', label: 'Clinic Name', sample: DEFAULT_CLINIC_NAME, scope: 'text' },
    { key: 'followupUrlSuffix', label: 'Rebook URL (followup/bookingId)', sample: 'followup/BHH-65830', scope: 'button' },
    { key: 'followupBookingIdOnly', label: 'Booking ID (for /followup/{{1}})', sample: 'BHH-65830', scope: 'button' },
    { key: 'feedbackUrlSuffix', label: 'Feedback URL (bookingId^rxToken)', sample: 'BHH-65830^AbCdEf123456', scope: 'button' }
  ],
  otp: [
    { key: 'otpCode', label: 'OTP Code', sample: '482910', scope: 'both' },
    { key: 'purpose', label: 'Purpose (e.g. Login)', sample: 'Login', scope: 'text' },
    { key: 'clinicName', label: 'Clinic Name', sample: DEFAULT_CLINIC_NAME, scope: 'text' }
  ]
};

const DEFAULT_BODY_ORDER = {
  booking: ['patientName', 'dateAndTime', 'visitType', 'bookingId'],
  feedback: ['patientName', 'bookingId', 'visitDateTime', 'afterDays'],
  followup: ['patientName', 'statusLabel', 'targetDate', 'bookingId'],
  otp: ['otpCode', 'purpose']
};

const NAMED_HINT_RULES = [
  { re: /patient.*name|full.*name|^name$/i, key: 'patientName' },
  { re: /doctor/i, key: 'doctorName' },
  { re: /clinic/i, key: 'clinicName' },
  { re: /booking.*id|appointment.*id|^id$|ref/i, key: 'bookingId' },
  { re: /phone|mobile|contact/i, key: 'patientPhone' },
  { re: /visit.*type|consult.*type|^type$/i, key: 'visitType' },
  { re: /status|overdue|due.*label|reminder/i, key: 'statusLabel' },
  { re: /last.*visit/i, key: 'lastVisitDate' },
  { re: /due.*date|target.*date|follow.*date|next.*date/i, key: 'targetDate' },
  { re: /date.*time|slot.*time|when/i, keyByKind: { feedback: 'visitDateTime', booking: 'dateAndTime' } },
  { re: /date/i, keyByKind: { followup: 'targetDate', booking: 'date', feedback: 'date' } },
  { re: /time|slot/i, key: 'time' },
  { re: /otp|code|pin/i, key: 'otpCode' },
  { re: /purpose|action/i, key: 'purpose' }
];

function createTemplateMappingError(message) {
  const err = new Error(message);
  err.code = 'TEMPLATE_MAPPING_ERROR';
  err.statusCode = 400;
  return err;
}

/**
 * Sanitize a single Meta template text parameter.
 * Meta rejects newlines, tabs, and 4+ consecutive spaces with error #132018.
 */
export function sanitizeTemplateParam(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/ {4,}/g, ' ')
    .trim();
}

function getDefaultHeaderImageUrl(kind) {
  if (kind === 'booking') {
    return (
      process.env.WHATSAPP_BOOKING_HEADER_IMAGE_URL ||
      process.env.WHATSAPP_HEADER_IMAGE_URL ||
      'https://barmanhomoeohall.in/whatsapp/booking-confirmation.jpg'
    ).trim();
  }
  if (kind === 'feedback') {
    return (
      process.env.WHATSAPP_FEEDBACK_HEADER_IMAGE_URL ||
      process.env.WHATSAPP_HEADER_IMAGE_URL ||
      'https://barmanhomoeohall.in/whatsapp/feedback-request.jpg'
    ).trim();
  }
  if (kind === 'followup') {
    return (
      process.env.WHATSAPP_FOLLOWUP_HEADER_IMAGE_URL ||
      'https://barmanhomoeohall.in/whatsapp/followup-reminder.jpg'
    ).trim();
  }
  return (process.env.WHATSAPP_HEADER_IMAGE_URL || '').trim();
}

/**
 * Extract placeholder tokens from a template text block.
 * Supports both POSITIONAL ({{1}}, {{2}}) and NAMED ({{patient_name}}) Meta templates.
 */
export function extractTemplatePlaceholders(text, parameterFormat = 'POSITIONAL') {
  const str = String(text || '');
  if (!str) return { format: String(parameterFormat || 'POSITIONAL').toUpperCase(), placeholders: [] };

  const declaredNamed = String(parameterFormat || '').toUpperCase() === 'NAMED';
  const namedMatches = Array.from(str.matchAll(/\{\{([a-zA-Z_][a-zA-Z0-9_]*)\}\}/g));
  if (declaredNamed || namedMatches.length > 0) {
    const seen = new Set();
    const placeholders = [];
    for (const m of namedMatches) {
      const token = m[1];
      if (!seen.has(token)) {
        seen.add(token);
        placeholders.push(token);
      }
    }
    return { format: 'NAMED', placeholders };
  }

  const numMatches = Array.from(str.matchAll(/\{\{(\d+)\}\}/g))
    .map((m) => Number(m[1]))
    .filter((n) => Number.isInteger(n) && n >= 1);
  if (numMatches.length === 0) {
    return { format: 'POSITIONAL', placeholders: [] };
  }
  const maxIdx = Math.max(...numMatches);
  const placeholders = [];
  for (let i = 1; i <= maxIdx; i += 1) {
    placeholders.push(String(i));
  }
  return { format: 'POSITIONAL', placeholders };
}

/**
 * Inspect a Meta template schema into a normalized structure for both
 * backend auto-generation and the Doctor Config UI.
 */
export function inspectTemplateSchema(schema = {}) {
  const rawComponents = Array.isArray(schema.components) ? schema.components : [];
  const declaredFormat = String(schema.parameterFormat || schema.parameter_format || 'POSITIONAL').toUpperCase();

  const headerComp = rawComponents.find((c) => String(c?.type || '').toUpperCase() === 'HEADER') || null;
  const bodyComp = rawComponents.find((c) => String(c?.type || '').toUpperCase() === 'BODY') || null;
  const footerComp = rawComponents.find((c) => String(c?.type || '').toUpperCase() === 'FOOTER') || null;
  const buttonsComp = rawComponents.find((c) => String(c?.type || '').toUpperCase() === 'BUTTONS') || null;

  const headerFormat = headerComp ? String(headerComp.format || 'TEXT').toUpperCase() : 'NONE';
  const headerText = headerComp && headerFormat === 'TEXT' ? String(headerComp.text || '') : '';
  const headerExtracted = extractTemplatePlaceholders(headerText, declaredFormat);
  const headerUnsupported = UNSUPPORTED_HEADER_FORMATS.has(headerFormat);

  const bodyText = bodyComp && typeof bodyComp.text === 'string'
    ? bodyComp.text
    : (typeof schema.bodyText === 'string' ? schema.bodyText : '');
  const bodyExtracted = extractTemplatePlaceholders(bodyText, declaredFormat);

  const footerText = footerComp && typeof footerComp.text === 'string' ? footerComp.text : '';

  const rawButtons = Array.isArray(buttonsComp?.buttons) ? buttonsComp.buttons : [];
  const buttons = rawButtons.map((btn, idx) => {
    const type = String(btn?.type || '').toUpperCase();
    const url = typeof btn?.url === 'string' ? btn.url : '';
    const isDynamicUrl = type === 'URL' && /\{\{[^}]+\}\}/.test(url);
    const isCopyCode = type === 'COPY_CODE';
    return {
      index: String(idx),
      type,
      text: String(btn?.text || ''),
      url,
      isDynamic: isDynamicUrl || isCopyCode,
      subType: isDynamicUrl ? 'url' : (isCopyCode ? 'copy_code' : null)
    };
  });

  const warnings = [];
  const status = schema.status ? String(schema.status).toUpperCase() : null;
  if (status && status !== 'APPROVED') {
    warnings.push(`Template status on Meta is "${status}". Meta only delivers APPROVED templates.`);
  }
  if (headerUnsupported) {
    warnings.push(`Header format "${headerFormat}" is not supported yet. Use a template with no header, text header, or image header.`);
  }

  return {
    templateName: String(schema.templateName || schema.name || '').trim(),
    languageCode: String(schema.languageCode || schema.language || '').trim(),
    metaLanguage: schema.metaLanguage || schema.language || null,
    status,
    parameterFormat: bodyExtracted.format,
    header: {
      format: headerFormat,
      text: headerText,
      placeholders: headerExtracted.placeholders,
      unsupported: headerUnsupported
    },
    body: {
      text: bodyText,
      parameterFormat: bodyExtracted.format,
      placeholders: bodyExtracted.placeholders
    },
    footer: {
      text: footerText
    },
    buttons,
    warnings
  };
}

function findSuggestedKeyByHint(token, kind) {
  const allowed = new Set((TEMPLATE_PARAM_CATALOG[kind] || []).map((o) => o.key));
  const cleaned = String(token || '').trim();
  if (!cleaned) return '';

  for (const rule of NAMED_HINT_RULES) {
    if (!rule.re.test(cleaned)) continue;
    const candidate = rule.keyByKind?.[kind] || rule.key;
    if (candidate && allowed.has(candidate)) return candidate;
  }
  return '';
}

/**
 * Produce smart pre-filled parameter mapping suggestions for a template schema & kind.
 */
export function suggestTemplateParamMap(inspected, kind) {
  const k = String(kind || '').trim().toLowerCase();
  const defaults = DEFAULT_BODY_ORDER[k] || [];
  const allowed = new Set((TEMPLATE_PARAM_CATALOG[k] || []).map((o) => o.key));

  // Header
  let header = [];
  if (inspected?.header?.format === 'IMAGE') {
    header = [IMAGE_DEFAULT_KEY];
  } else if (inspected?.header?.format === 'TEXT' && inspected.header.placeholders.length > 0) {
    header = inspected.header.placeholders.map((ph, idx) => {
      if (inspected.body?.parameterFormat === 'NAMED' || !/^\d+$/.test(ph)) {
        return findSuggestedKeyByHint(ph, k);
      }
      return defaults[idx] && allowed.has(defaults[idx]) ? defaults[idx] : '';
    });
  }

  // Body
  let body;
  const bodyPlaceholders = inspected?.body?.placeholders || [];
  if (inspected?.body?.parameterFormat === 'NAMED') {
    body = {};
    for (const ph of bodyPlaceholders) {
      body[ph] = findSuggestedKeyByHint(ph, k);
    }
  } else {
    body = bodyPlaceholders.map((_, idx) => (defaults[idx] && allowed.has(defaults[idx]) ? defaults[idx] : ''));
  }

  // Buttons (dynamic URL / COPY_CODE only)
  const buttons = {};
  for (const btn of inspected?.buttons || []) {
    if (!btn.isDynamic) continue;
    if (btn.subType === 'copy_code') {
      buttons[btn.index] = allowed.has('otpCode') ? 'otpCode' : '';
      continue;
    }
    if (btn.subType === 'url') {
      const urlLower = String(btn.url || '').toLowerCase();
      if (k === 'otp' && allowed.has('otpCode')) {
        buttons[btn.index] = 'otpCode';
      } else if (urlLower.includes('/feedback') && allowed.has('feedbackUrlSuffix')) {
        buttons[btn.index] = 'feedbackUrlSuffix';
      } else if (k === 'followup' && /\/followup\/\{\{[^}]+\}\}/i.test(btn.url) && allowed.has('followupBookingIdOnly')) {
        buttons[btn.index] = 'followupBookingIdOnly';
      } else if (k === 'followup' && allowed.has('followupUrlSuffix')) {
        buttons[btn.index] = 'followupUrlSuffix';
      } else if (k === 'feedback' && allowed.has('feedbackUrlSuffix')) {
        buttons[btn.index] = 'feedbackUrlSuffix';
      } else if (k === 'booking' && allowed.has('bookingPassUrlSuffix')) {
        buttons[btn.index] = 'bookingPassUrlSuffix';
      } else {
        buttons[btn.index] = '';
      }
    }
  }

  return { header, body, buttons };
}

/**
 * Resolve all available clinic/appointment field values for a template kind.
 */
export function resolveTemplateParamValues({
  kind,
  apt = {},
  clinicSettings = {},
  statusLabel = '',
  targetDateStr = '',
  rxShareToken = '',
  afterDays = '',
  otp = '',
  purpose = 'Login'
} = {}) {
  const bookingId = String(apt.id || '').trim();
  const phone10 = normalizeWhatsAppPhone(apt.patientPhone).slice(-10);
  const formattedDate = formatClinicDate(apt.date, clinicSettings);
  const formattedTime = formatClinicTime(apt.timeSlot, clinicSettings);
  const dateAndTime = formatClinicDateTime(apt.date, apt.timeSlot, clinicSettings);
  const token = String(rxShareToken || apt.rxShareToken || '').trim();

  const clinicName = String(clinicSettings?.clinicName || DEFAULT_CLINIC_NAME).trim();
  const doctorName = String(apt.doctorName || clinicSettings?.doctorName || DEFAULT_DOCTOR_NAME).trim();

  const common = {
    patientName: String(apt.patientName || 'Patient').trim(),
    bookingId,
    doctorName,
    clinicName,
    patientPhone: normalizeWhatsAppPhone(apt.patientPhone)
  };

  if (kind === 'booking') {
    return {
      ...common,
      dateAndTime: dateAndTime || 'Scheduled Slot',
      date: formattedDate,
      time: formattedTime,
      visitType: formatVisitType(apt),
      bookingPassUrlSuffix: phone10.length === 10
        ? `${encodeURIComponent(bookingId)}/${encodeURIComponent(phone10)}`
        : encodeURIComponent(bookingId)
    };
  }

  if (kind === 'feedback') {
    return {
      ...common,
      visitDateTime: dateAndTime || 'your recent visit',
      afterDays: afterDays !== null && afterDays !== undefined && String(afterDays).trim() !== ''
        ? String(afterDays).trim()
        : '',
      date: formattedDate,
      time: formattedTime,
      feedbackUrlSuffix: token
        ? `${encodeURIComponent(bookingId)}^${encodeURIComponent(token)}`
        : ''
    };
  }

  if (kind === 'followup') {
    return {
      ...common,
      statusLabel: String(statusLabel || '').trim(),
      targetDate: formatClinicDate(targetDateStr, clinicSettings),
      lastVisitDate: formattedDate,
      followupUrlSuffix: `followup/${encodeURIComponent(bookingId)}`,
      followupBookingIdOnly: encodeURIComponent(bookingId),
      feedbackUrlSuffix: token
        ? `${encodeURIComponent(bookingId)}^${encodeURIComponent(token)}`
        : ''
    };
  }

  if (kind === 'otp') {
    return {
      clinicName,
      otpCode: String(otp || '').trim(),
      purpose: String(purpose || 'Login').trim()
    };
  }

  return common;
}

function resolveMappedSingleValue(mappingKey, values, { templateName, slotLabel }) {
  const rawKey = String(mappingKey || '').trim();
  if (!rawKey) {
    throw createTemplateMappingError(
      `Template "${templateName}" requires ${slotLabel}, which has no mapped parameter in Clinic Settings.`
    );
  }

  if (rawKey.startsWith(CUSTOM_PARAM_PREFIX)) {
    const customText = sanitizeTemplateParam(rawKey.slice(CUSTOM_PARAM_PREFIX.length));
    if (!customText) {
      throw createTemplateMappingError(
        `Template "${templateName}" has an empty custom text mapping for ${slotLabel}.`
      );
    }
    return customText;
  }

  if (!(rawKey in values)) {
    throw createTemplateMappingError(
      `Template "${templateName}" maps ${slotLabel} to unknown parameter "${rawKey}".`
    );
  }

  const sanitized = sanitizeTemplateParam(values[rawKey]);
  if (!sanitized) {
    throw createTemplateMappingError(
      `Template "${templateName}" resolved an empty value for ${slotLabel} (mapped to "${rawKey}").`
    );
  }

  return sanitized;
}

/**
 * Build exact Meta API `components` from a live Meta template schema + saved parameter map.
 * Strictly fails with TEMPLATE_MAPPING_ERROR if any required placeholder is unmapped,
 * unknown, empty, or uses an unsupported header format.
 */
export function buildAutoTemplateComponents({
  schema,
  kind,
  paramMap = null,
  context = {}
} = {}) {
  const inspected = inspectTemplateSchema(schema);
  const templateName = inspected.templateName || kind || 'unknown_template';
  if (inspected.header.unsupported) {
    throw createTemplateMappingError(
      `Template "${templateName}" uses unsupported header format "${inspected.header.format}".`
    );
  }

  const hasSavedMap = paramMap && typeof paramMap === 'object';
  const suggested = suggestTemplateParamMap(inspected, kind);
  const values = resolveTemplateParamValues({ kind, ...context });
  const components = [];

  // 1. HEADER
  if (inspected.header.format === 'IMAGE') {
    const headerKey = hasSavedMap && Array.isArray(paramMap.header) && paramMap.header.length > 0
      ? String(paramMap.header[0] || '').trim()
      : (suggested.header[0] || IMAGE_DEFAULT_KEY);
    let imageUrl = '';
    if (!headerKey || headerKey === IMAGE_DEFAULT_KEY) {
      imageUrl = headerKey ? getDefaultHeaderImageUrl(kind) : '';
    } else if (headerKey.startsWith(CUSTOM_PARAM_PREFIX)) {
      imageUrl = headerKey.slice(CUSTOM_PARAM_PREFIX.length).trim();
    } else if (/^https?:\/\//i.test(headerKey)) {
      imageUrl = headerKey;
    } else {
      throw createTemplateMappingError(
        `Template "${templateName}" header image has invalid mapping "${headerKey}".`
      );
    }
    if (!imageUrl || !/^https?:\/\//i.test(imageUrl)) {
      throw createTemplateMappingError(
        `Template "${templateName}" requires a valid header image URL.`
      );
    }
    components.push({
      type: 'header',
      parameters: [{ type: 'image', image: { link: imageUrl } }]
    });
  } else if (inspected.header.format === 'TEXT' && inspected.header.placeholders.length > 0) {
    const headerMap = hasSavedMap && Array.isArray(paramMap.header)
      ? paramMap.header
      : suggested.header;
    const headerParams = inspected.header.placeholders.map((ph, idx) => {
      const mappingKey = headerMap[idx];
      const text = resolveMappedSingleValue(mappingKey, values, {
        templateName,
        slotLabel: `header {{${ph}}}`
      });
      return inspected.parameterFormat === 'NAMED' && !/^\d+$/.test(ph)
        ? { type: 'text', parameter_name: ph, text }
        : { type: 'text', text };
    });
    components.push({ type: 'header', parameters: headerParams });
  }

  // 2. BODY
  const bodyPlaceholders = inspected.body.placeholders;
  const bodyParamValues = [];
  const bodyParamMap = {};
  if (bodyPlaceholders.length > 0) {
    const isNamed = inspected.body.parameterFormat === 'NAMED';
    const bodyParams = bodyPlaceholders.map((ph, idx) => {
      let mappingKey = '';
      if (hasSavedMap && paramMap.body !== undefined) {
        if (isNamed && paramMap.body && !Array.isArray(paramMap.body)) {
          mappingKey = paramMap.body[ph];
        } else if (!isNamed && Array.isArray(paramMap.body)) {
          mappingKey = paramMap.body[idx];
        }
      } else {
        mappingKey = isNamed ? suggested.body[ph] : suggested.body[idx];
      }
      const text = resolveMappedSingleValue(mappingKey, values, {
        templateName,
        slotLabel: `body {{${ph}}}`
      });
      bodyParamValues.push(text);
      bodyParamMap[ph] = text;
      return isNamed
        ? { type: 'text', parameter_name: ph, text }
        : { type: 'text', text };
    });
    components.push({ type: 'body', parameters: bodyParams });
  }

  // 3. BUTTONS (only dynamic URL & COPY_CODE buttons require runtime parameters)
  for (const btn of inspected.buttons) {
    if (!btn.isDynamic) continue;
    const savedBtnKey = hasSavedMap && paramMap.buttons && typeof paramMap.buttons === 'object'
      ? paramMap.buttons[btn.index]
      : undefined;
    const mappingKey = savedBtnKey !== undefined ? savedBtnKey : suggested.buttons[btn.index];
    const resolvedBtnVal = resolveMappedSingleValue(mappingKey, values, {
      templateName,
      slotLabel: `button[${btn.index}]`
    });
    if (btn.subType === 'copy_code') {
      components.push({
        type: 'button',
        sub_type: 'copy_code',
        index: btn.index,
        parameters: [{ type: 'coupon_code', coupon_code: resolvedBtnVal }]
      });
    } else if (btn.subType === 'url') {
      components.push({
        type: 'button',
        sub_type: 'url',
        index: btn.index,
        parameters: [{ type: 'text', text: resolvedBtnVal }]
      });
    }
  }

  return {
    components,
    bodyText: inspected.body.text,
    bodyParamValues,
    bodyParamMap
  };
}

function buildLegacyFallbackComponents(kind, context = {}, templateName = '') {
  const { apt = {}, clinicSettings = {}, statusLabel = '', targetDateStr = '', rxShareToken = '', otp = '', purpose = 'Login' } = context;
  if (kind === 'booking') {
    return buildBookingConfirmationComponents(apt, clinicSettings, templateName);
  }
  if (kind === 'feedback') {
    return buildFeedbackComponents(apt, rxShareToken, templateName, clinicSettings);
  }
  if (kind === 'followup') {
    return buildFollowupReminderComponents(apt, statusLabel, targetDateStr, rxShareToken, clinicSettings);
  }
  if (kind === 'otp') {
    return buildOtpComponents(otp, { purpose });
  }
  return [];
}

/**
 * Resolve Meta API template `components` using the live Meta template schema +
 * saved Clinic Settings parameter map. Falls back to legacy builders ONLY when the
 * Meta schema cannot be retrieved (never swallows TEMPLATE_MAPPING_ERROR).
 */
export async function resolveTemplateComponents({
  db = null,
  fetchImpl = fetch,
  kind,
  templateName,
  languageCode = '',
  clinicSettings = {},
  apt = {},
  statusLabel = '',
  targetDateStr = '',
  rxShareToken = '',
  afterDays = '',
  otp = '',
  purpose = 'Login',
  forceRefresh = false,
  nowMs = Date.now(),
  ttlMs = TEMPLATE_CACHE_TTL_MS
} = {}) {
  const context = { apt, clinicSettings, statusLabel, targetDateStr, rxShareToken, afterDays, otp, purpose };
  const schemaResult = await getCachedMetaTemplateSchemaWithMeta({
    db,
    templateName,
    languageCode,
    fetchImpl,
    forceRefresh,
    nowMs,
    ttlMs
  });

  if (schemaResult.schema && Array.isArray(schemaResult.schema.components)) {
    const paramMap = clinicSettings?.whatsappTemplateParamMaps?.[kind] || null;
    const built = buildAutoTemplateComponents({
      schema: schemaResult.schema,
      kind,
      paramMap,
      context
    });
    return {
      ...built,
      schema: schemaResult.schema,
      fromCache: schemaResult.fromCache,
      mode: 'auto'
    };
  }

  return {
    components: buildLegacyFallbackComponents(kind, context, templateName),
    bodyText: schemaResult.schema?.bodyText || null,
    bodyParamValues: null,
    bodyParamMap: null,
    schema: schemaResult.schema || null,
    fromCache: false,
    mode: 'legacy_fallback'
  };
}

/**
 * Resolve schema-driven template components and send via Meta Cloud API.
 * If Meta returns error #132018 and the schema came from cache, refreshes the schema
 * once (forceRefresh: true), rebuilds components, and retries once.
 */
export async function sendTemplateMessageWithAutoParams({
  to,
  templateName,
  languageCode,
  kind,
  db = null,
  fetchImpl = fetch,
  clinicSettings = {},
  apt = {},
  statusLabel = '',
  targetDateStr = '',
  rxShareToken = '',
  afterDays = '',
  otp = '',
  purpose = 'Login',
  nowMs = Date.now(),
  ttlMs = TEMPLATE_CACHE_TTL_MS
} = {}) {
  let resolved;
  try {
    resolved = await resolveTemplateComponents({
      db,
      fetchImpl,
      kind,
      templateName,
      languageCode,
      clinicSettings,
      apt,
      statusLabel,
      targetDateStr,
      rxShareToken,
      afterDays,
      otp,
      purpose,
      nowMs,
      ttlMs
    });
  } catch (err) {
    if (err?.code === 'TEMPLATE_MAPPING_ERROR') {
      return {
        result: {
          ok: false,
          status: 400,
          error: err.message,
          mappingError: true
        },
        resolved: null
      };
    }
    throw err;
  }

  let result = await sendTemplateMessage({
    to,
    templateName,
    languageCode,
    components: resolved.components,
    fetchImpl
  });

  if (!result.ok && Number(result.raw?.error?.code) === 132018 && resolved.fromCache) {
    try {
      const refreshed = await resolveTemplateComponents({
        db,
        fetchImpl,
        kind,
        templateName,
        languageCode,
        clinicSettings,
        apt,
        statusLabel,
        targetDateStr,
        rxShareToken,
        afterDays,
        otp,
        purpose,
        forceRefresh: true,
        nowMs,
        ttlMs
      });
      if (refreshed.mode === 'auto') {
        resolved = refreshed;
        result = await sendTemplateMessage({
          to,
          templateName,
          languageCode,
          components: refreshed.components,
          fetchImpl
        });
      }
    } catch (retryErr) {
      if (retryErr?.code === 'TEMPLATE_MAPPING_ERROR') {
        return {
          result: {
            ok: false,
            status: 400,
            error: retryErr.message,
            mappingError: true
          },
          resolved: null
        };
      }
      // Keep original Meta #132018 result if refresh itself threw unexpectedly
    }
  }

  return { result, resolved };
}

/**
 * Fetch a WhatsApp message template full schema (components + parameter_format) directly from Meta Graph API.
 */
async function fetchMetaTemplateSchema({
  templateName,
  languageCode = '',
  fetchImpl = fetch,
  nowMs = Date.now(),
  ttlMs = TEMPLATE_CACHE_TTL_MS
}) {
  const accessToken = (process.env.WHATSAPP_ACCESS_TOKEN || '').trim();
  if (!accessToken) {
    return { schema: null, error: 'WHATSAPP_ACCESS_TOKEN is not configured.' };
  }
  if (!templateName) {
    return { schema: null, error: 'Template name is required.' };
  }

  const graphVersion = (process.env.WHATSAPP_GRAPH_VERSION || DEFAULT_GRAPH_VERSION).trim();
  const wabaId = await resolveWabaId({ accessToken, graphVersion, fetchImpl, nowMs, ttlMs });
  if (!wabaId) {
    return {
      schema: null,
      error: 'Could not resolve WhatsApp Business Account ID. Ensure WHATSAPP_ACCESS_TOKEN has whatsapp_business_management scope or set WHATSAPP_BUSINESS_ACCOUNT_ID.'
    };
  }

  try {
    const url = `https://graph.facebook.com/${graphVersion}/${encodeURIComponent(wabaId)}/message_templates`
      + `?name=${encodeURIComponent(templateName)}&fields=name,language,status,parameter_format,components`;
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: getTimeoutSignal(5000)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        schema: null,
        error: data?.error?.message || `Meta API error (${res.status}) while fetching template.`
      };
    }
    if (!Array.isArray(data?.data) || data.data.length === 0) {
      return {
        schema: null,
        error: `Template "${templateName}"${languageCode ? ` (${languageCode})` : ''} was not found in Meta WhatsApp Manager.`
      };
    }

    const exact = languageCode
      ? data.data.find((item) => item?.name === templateName && item?.language === languageCode)
      : null;
    if (languageCode && !exact) {
      const availableLangs = data.data
        .filter((item) => item?.name === templateName && item?.language)
        .map((item) => item.language);
      if (availableLangs.length > 0) {
        return {
          schema: null,
          error: `Template "${templateName}" exists on Meta, but not for language "${languageCode}". Available: ${availableLangs.join(', ')}.`
        };
      }
    }
    const entry = exact || data.data.find((item) => item?.name === templateName);
    if (!entry || !Array.isArray(entry.components)) {
      return {
        schema: null,
        error: `Template "${templateName}" returned incomplete metadata from Meta.`
      };
    }

    const bodyComp = entry.components.find(
      (c) => String(c?.type || '').toUpperCase() === 'BODY' && typeof c?.text === 'string'
    );

    return {
      schema: {
        templateName: entry.name || templateName,
        languageCode: languageCode || entry.language || '',
        metaLanguage: entry.language || languageCode || null,
        status: entry.status || null,
        parameterFormat: String(entry.parameter_format || 'POSITIONAL').toUpperCase(),
        components: entry.components,
        bodyText: bodyComp?.text || '',
        wabaId
      },
      error: null
    };
  } catch (err) {
    console.warn(`Failed fetching Meta template "${templateName}":`, err?.message || err);
    return {
      schema: null,
      error: err?.message || `Failed fetching template "${templateName}" from Meta.`
    };
  }
}

const TEMPLATE_STATUS_SORT_RANK = {
  APPROVED: 0,
  PENDING: 1,
  IN_APPEAL: 2,
  PAUSED: 3,
  REJECTED: 4,
  DISABLED: 5
};

/**
 * List all WhatsApp message templates in the clinic's WABA from Meta Graph API.
 * Includes APPROVED, PENDING, and other statuses so newly created templates appear immediately.
 */
export async function listMetaTemplates({
  fetchImpl = fetch,
  nowMs = Date.now(),
  forceRefresh = false
} = {}) {
  const accessToken = (process.env.WHATSAPP_ACCESS_TOKEN || '').trim();
  if (!accessToken) {
    return { ok: false, status: 503, error: 'WHATSAPP_ACCESS_TOKEN is not configured.' };
  }

  if (!forceRefresh && templateListCache && (nowMs - templateListCache.fetchedAtMs) < TEMPLATE_LIST_CACHE_TTL_MS) {
    return {
      ok: true,
      templates: templateListCache.templates,
      fetchedAt: templateListCache.fetchedAtMs,
      fromCache: true
    };
  }

  const graphVersion = (process.env.WHATSAPP_GRAPH_VERSION || DEFAULT_GRAPH_VERSION).trim();
  const wabaId = await resolveWabaId({ accessToken, graphVersion, fetchImpl, nowMs });
  if (!wabaId) {
    return {
      ok: false,
      status: 503,
      error: 'Could not resolve WhatsApp Business Account ID. Ensure WHATSAPP_ACCESS_TOKEN has whatsapp_business_management scope or set WHATSAPP_BUSINESS_ACCOUNT_ID.'
    };
  }

  try {
    let nextUrl = `https://graph.facebook.com/${graphVersion}/${encodeURIComponent(wabaId)}/message_templates`
      + `?fields=name,language,status,category,parameter_format,components&limit=100`;
    const collected = [];

    for (let page = 0; page < TEMPLATE_LIST_MAX_PAGES && nextUrl; page += 1) {
      const res = await fetchImpl(nextUrl, {
        method: 'GET',
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: getTimeoutSignal(7000)
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        return {
          ok: false,
          status: res.status === 401 || res.status === 403 ? res.status : 502,
          error: data?.error?.message || `Meta API error (${res.status}) while listing templates.`
        };
      }

      const items = Array.isArray(data?.data) ? data.data : [];
      for (const entry of items) {
        const templateName = String(entry?.name || '').trim();
        const languageCode = String(entry?.language || '').trim();
        if (!templateName || !languageCode) continue;

        const components = Array.isArray(entry?.components) ? entry.components : [];
        const bodyComp = components.find(
          (c) => String(c?.type || '').toUpperCase() === 'BODY' && typeof c?.text === 'string'
        );
        const normalized = {
          templateName,
          languageCode,
          metaLanguage: languageCode,
          status: String(entry?.status || 'UNKNOWN').toUpperCase(),
          category: String(entry?.category || '').toUpperCase(),
          parameterFormat: String(entry?.parameter_format || 'POSITIONAL').toUpperCase(),
          components,
          bodyText: bodyComp?.text || '',
          wabaId
        };
        collected.push(normalized);

        if (components.length > 0) {
          templateMemoryCache.set(toTemplateCacheDocId(templateName, languageCode), {
            schema: normalized,
            fetchedAtMs: nowMs
          });
        }
      }

      nextUrl = typeof data?.paging?.next === 'string' && data.paging.next.startsWith('https://graph.facebook.com/')
        ? data.paging.next
        : '';
    }

    collected.sort((a, b) => {
      const rankA = TEMPLATE_STATUS_SORT_RANK[a.status] ?? 9;
      const rankB = TEMPLATE_STATUS_SORT_RANK[b.status] ?? 9;
      if (rankA !== rankB) return rankA - rankB;
      const nameCmp = a.templateName.localeCompare(b.templateName);
      if (nameCmp !== 0) return nameCmp;
      return a.languageCode.localeCompare(b.languageCode);
    });

    templateListCache = { templates: collected, fetchedAtMs: nowMs };
    return {
      ok: true,
      templates: collected,
      fetchedAt: nowMs,
      fromCache: false
    };
  } catch (err) {
    console.warn('Failed listing Meta templates:', err?.message || err);
    return {
      ok: false,
      status: 502,
      error: err?.message || 'Failed listing templates from Meta.'
    };
  }
}

/**
 * Retrieve full Meta template schema with 3-day two-tier cache (in-memory + Firestore).
 * Returns { schema, fromCache, error }. Treats legacy body-only cache entries as a schema miss.
 */
export async function getCachedMetaTemplateSchemaWithMeta({
  db = null,
  templateName,
  languageCode = '',
  fetchImpl = fetch,
  forceRefresh = false,
  nowMs = Date.now(),
  ttlMs = TEMPLATE_CACHE_TTL_MS
} = {}) {
  const cleanName = String(templateName || '').trim();
  const cleanLang = String(languageCode || '').trim();
  if (!cleanName) return { schema: null, fromCache: false, error: 'Template name is required.' };

  const cacheKey = toTemplateCacheDocId(cleanName, cleanLang);

  // 1. In-memory cache (fast path for batch jobs)
  const mem = templateMemoryCache.get(cacheKey);
  if (!forceRefresh && mem?.schema && Array.isArray(mem.schema.components) && nowMs - mem.fetchedAtMs < ttlMs) {
    return { schema: mem.schema, fromCache: true, error: null };
  }

  // 2. Persistent Firestore cache (survives serverless cold starts for 3 days)
  let staleSchema = mem?.schema && Array.isArray(mem.schema.components) ? mem.schema : null;
  let staleBodyText = mem?.bodyText || staleSchema?.bodyText || null;
  if (!forceRefresh && db?.collection) {
    try {
      const snap = await db.collection(TEMPLATE_CACHE_COLLECTION).doc(cacheKey).get();
      if (snap?.exists) {
        const cached = snap.data() || {};
        const fetchedAtMs = Number(cached.fetchedAtMs || Date.parse(cached.fetchedAt || '') || 0);
        if (typeof cached.bodyText === 'string' && cached.bodyText) {
          staleBodyText = cached.bodyText;
        }
        if (Array.isArray(cached.components)) {
          const cachedSchema = {
            templateName: cached.templateName || cleanName,
            languageCode: cached.languageCode || cleanLang,
            metaLanguage: cached.metaLanguage || cleanLang || null,
            status: cached.status || null,
            parameterFormat: String(cached.parameterFormat || 'POSITIONAL').toUpperCase(),
            components: cached.components,
            bodyText: cached.bodyText || '',
            wabaId: cached.wabaId || null
          };
          staleSchema = cachedSchema;
          if (fetchedAtMs > 0 && nowMs - fetchedAtMs < ttlMs) {
            templateMemoryCache.set(cacheKey, {
              bodyText: cachedSchema.bodyText,
              schema: cachedSchema,
              fetchedAtMs
            });
            return { schema: cachedSchema, fromCache: true, error: null };
          }
        }
      }
    } catch (err) {
      console.warn('Failed reading whatsapp_template_cache:', err?.message || err);
    }
  }

  // 3. Deduplicate concurrent Meta API refreshes in the same process (unless forcing refresh)
  if (!forceRefresh && inFlightTemplateFetches.has(cacheKey)) {
    const result = await inFlightTemplateFetches.get(cacheKey);
    if (result?.schema) return { schema: result.schema, fromCache: false, error: null };
    if (staleSchema) return { schema: staleSchema, fromCache: true, error: result?.error || null };
    return { schema: null, fromCache: false, error: result?.error || null };
  }

  const refreshPromise = (async () => {
    const fetched = await fetchMetaTemplateSchema({
      templateName: cleanName,
      languageCode: cleanLang,
      fetchImpl,
      nowMs,
      ttlMs
    });
    if (!fetched?.schema) return fetched;

    templateMemoryCache.set(cacheKey, {
      bodyText: fetched.schema.bodyText,
      schema: fetched.schema,
      fetchedAtMs: nowMs
    });
    if (db?.collection) {
      try {
        await db.collection(TEMPLATE_CACHE_COLLECTION).doc(cacheKey).set({
          templateName: cleanName,
          languageCode: cleanLang,
          metaLanguage: fetched.schema.metaLanguage,
          status: fetched.schema.status,
          parameterFormat: fetched.schema.parameterFormat,
          components: fetched.schema.components,
          wabaId: fetched.schema.wabaId,
          bodyText: fetched.schema.bodyText,
          fetchedAt: new Date(nowMs).toISOString(),
          fetchedAtMs: nowMs,
          expiresAt: new Date(nowMs + ttlMs).toISOString()
        }, { merge: true });
      } catch (err) {
        console.warn('Failed writing whatsapp_template_cache:', err?.message || err);
      }
    }

    return fetched;
  })();

  if (!forceRefresh) {
    inFlightTemplateFetches.set(cacheKey, refreshPromise);
  }
  try {
    const fresh = await refreshPromise;
    if (fresh?.schema) return { schema: fresh.schema, fromCache: false, error: null };
    if (!forceRefresh && staleSchema) {
      return { schema: staleSchema, fromCache: true, error: fresh?.error || null };
    }
    if (!forceRefresh && staleBodyText) {
      return {
        schema: {
          templateName: cleanName,
          languageCode: cleanLang,
          bodyText: staleBodyText,
          components: null
        },
        fromCache: true,
        error: fresh?.error || null
      };
    }
    return { schema: null, fromCache: false, error: fresh?.error || null };
  } finally {
    if (!forceRefresh) {
      inFlightTemplateFetches.delete(cacheKey);
    }
  }
}

/**
 * Retrieve template BODY text with 3-day two-tier cache (in-memory + Firestore).
 * Falls back to stale cached text if Meta API is temporarily unavailable.
 */
export async function getCachedMetaTemplateBody(options = {}) {
  const res = await getCachedMetaTemplateSchemaWithMeta(options);
  return res?.schema?.bodyText || null;
}

function getTemplateLogParams({
  kind,
  apt = {},
  clinicSettings = {},
  statusLabel = '',
  targetDateStr = ''
} = {}) {
  const name = String(apt.patientName || 'Patient').trim();
  const bookingId = String(apt.id || '').trim();
  const dateAndTime = formatClinicDateTime(apt.date, apt.timeSlot, clinicSettings);

  if (kind === 'booking') {
    return [name, dateAndTime || 'Scheduled Slot', formatVisitType(apt), bookingId];
  }
  if (kind === 'feedback') {
    return [name, bookingId, dateAndTime || 'your recent visit'];
  }
  if (kind === 'followup') {
    return [name, String(statusLabel || ''), formatClinicDate(targetDateStr, clinicSettings), bookingId];
  }
  return [];
}

function renderTemplateBody(bodyText, params = [], paramMap = null) {
  if (!bodyText) return '';
  return String(bodyText).replace(/\{\{([^}]+)\}\}/g, (match, rawKey) => {
    const key = String(rawKey || '').trim();
    if (paramMap && Object.prototype.hasOwnProperty.call(paramMap, key) && paramMap[key] !== undefined && paramMap[key] !== null) {
      return String(paramMap[key]);
    }
    if (/^\d+$/.test(key)) {
      const idx = Number(key) - 1;
      if (Array.isArray(params) && idx >= 0 && idx < params.length && params[idx] !== undefined && params[idx] !== null) {
        return String(params[idx]);
      }
    }
    return match;
  });
}

/**
 * Resolve readable template message text for `whatsapp_logs.text`, fetching the live
 * template BODY from Meta Graph API (cached for 3 days in memory + Firestore) and
 * falling back to `buildTemplateLogText()` when Meta is unavailable.
 */
export async function resolveTemplateLogText(options = {}) {
  const {
    db = null,
    fetchImpl = fetch,
    templateName = '',
    languageCode = '',
    bodyText = null,
    bodyParamValues = null,
    bodyParamMap = null,
    nowMs = Date.now(),
    ttlMs = TEMPLATE_CACHE_TTL_MS
  } = options;

  if (bodyText && (Array.isArray(bodyParamValues) || bodyParamMap)) {
    return renderTemplateBody(bodyText, bodyParamValues || [], bodyParamMap);
  }

  const cleanName = String(templateName || '').trim();
  const cleanLang = String(languageCode || '').trim();
  if (cleanName) {
    const liveBody = await getCachedMetaTemplateBody({
      db,
      templateName: cleanName,
      languageCode: cleanLang,
      fetchImpl,
      nowMs,
      ttlMs
    });
    if (liveBody) {
      return renderTemplateBody(liveBody, bodyParamValues || getTemplateLogParams(options), bodyParamMap);
    }
  }

  return buildTemplateLogText(options);
}

/**
 * Fallback log text when a template cannot be loaded from Meta Graph API or cache.
 * Avoids duplicating template copy in code by listing the exact positional parameters sent.
 */
export function buildTemplateLogText(options = {}) {
  const cleanName = String(options.templateName || options.kind || 'unknown_template').trim();
  const params = getTemplateLogParams(options);
  const header = `Unable to load "${cleanName}" from WhatsApp. Check actual message in WhatsApp Suite.`;
  if (params.length === 0) return header;

  const lines = params.map((value, idx) => `{{${idx + 1}}} = ${JSON.stringify(String(value ?? ''))}`);
  return `${header}\n\nParameters:\n${lines.join('\n')}`;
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

const WHATSAPP_STATUS_RANK = {
  read: 5,
  delivered: 4,
  failed: 3,
  sent: 2,
  skipped: 1
};

export function toOutboundLogDocId(messageId) {
  const digest = createHash('sha256').update(String(messageId)).digest('hex').slice(0, 32);
  return `wa_out_${digest}`;
}

function toEventIso(rawTimestamp, fallbackIso) {
  if (rawTimestamp === null || rawTimestamp === undefined || rawTimestamp === '') {
    return fallbackIso;
  }
  const num = Number(rawTimestamp);
  if (Number.isFinite(num) && num > 0) {
    // Meta webhooks send Unix seconds; handle milliseconds defensively if larger than 1e12
    const ms = num > 1e12 ? num : num * 1000;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  const parsed = Date.parse(String(rawTimestamp));
  if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  return fallbackIso;
}

function pickEarliestIso(a, b) {
  if (!a) return b || null;
  if (!b) return a || null;
  return String(a) <= String(b) ? a : b;
}

/**
 * Merge a send entry or webhook status update into a single outbound `whatsapp_logs` record
 * without ever downgrading status rank or losing bookingId/templateName metadata.
 */
export function mergeWhatsAppLifecycleDoc(existing, incoming, nowMs = Date.now()) {
  const nowIso = new Date(nowMs).toISOString();
  const prev = existing && typeof existing === 'object' ? existing : {};
  const next = incoming && typeof incoming === 'object' ? incoming : {};
  const isIncomingWebhook = next.type === 'webhook_status';

  const prevStatus = String(prev.status || '').toLowerCase();
  const nextStatus = String(next.status || '').toLowerCase();
  const prevRank = WHATSAPP_STATUS_RANK[prevStatus] ?? 0;
  const nextRank = WHATSAPP_STATUS_RANK[nextStatus] ?? 0;
  const resolvedStatus = nextRank >= prevRank
    ? (nextStatus || prevStatus || 'unknown')
    : (prevStatus || 'unknown');

  const eventIso = toEventIso(next.timestamp, nowIso);
  const sentAt = pickEarliestIso(
    prev.sentAt,
    pickEarliestIso(next.sentAt, nextStatus === 'sent' ? eventIso : null)
  );
  const deliveredAt = pickEarliestIso(
    prev.deliveredAt,
    pickEarliestIso(next.deliveredAt, nextStatus === 'delivered' ? eventIso : null)
  );
  const readAt = pickEarliestIso(
    prev.readAt,
    pickEarliestIso(next.readAt, nextStatus === 'read' ? eventIso : null)
  );
  const failedAt = pickEarliestIso(
    prev.failedAt,
    pickEarliestIso(next.failedAt, nextStatus === 'failed' ? eventIso : null)
  );

  const prevType = prev.type && prev.type !== 'webhook_status' ? prev.type : null;
  const resolvedType = (!isIncomingWebhook && next.type)
    ? next.type
    : (prevType || next.type || prev.type || 'webhook_status');

  const merged = {
    ...prev,
    ...next,
    type: resolvedType,
    status: resolvedStatus,
    bookingId: next.bookingId || prev.bookingId || null,
    to: next.to || prev.to || null,
    recipientId: next.recipientId || prev.recipientId || null,
    templateName: next.templateName || prev.templateName || null,
    languageCode: next.languageCode || prev.languageCode || null,
    text: next.text ?? prev.text ?? null,
    messageId: next.messageId || prev.messageId || null,
    error: next.error || prev.error || null,
    ...(Array.isArray(next.errors) && next.errors.length > 0
      ? { errors: next.errors }
      : (Array.isArray(prev.errors) && prev.errors.length > 0 ? { errors: prev.errors } : {})),
    ...(sentAt ? { sentAt } : {}),
    ...(deliveredAt ? { deliveredAt } : {}),
    ...(readAt ? { readAt } : {}),
    ...(failedAt ? { failedAt } : {}),
    createdAt: pickEarliestIso(prev.createdAt, isIncomingWebhook ? eventIso : nowIso) || nowIso,
    updatedAt: nowIso,
    expiresAt: prev.expiresAt || buildWhatsAppLogExpiry(nowMs)
  };

  if (merged.bookingId === null) delete merged.bookingId;
  if (merged.to === null) delete merged.to;
  if (merged.recipientId === null) delete merged.recipientId;
  if (merged.templateName === null) delete merged.templateName;
  if (merged.languageCode === null) delete merged.languageCode;
  if (merged.text === null) delete merged.text;
  if (merged.error === null) delete merged.error;

  return merged;
}

/**
 * Persist an audit/delivery entry in whatsapp_logs.
 * Outbound entries with a `messageId` write to a deterministic doc ID so subsequent
 * webhook status updates merge into the SAME document (keeping bookingId & templateName).
 */
export async function writeWhatsAppLog(db, entry) {
  try {
    const nowMs = Date.now();
    const messageId = entry?.messageId ? String(entry.messageId).trim() : '';
    const logsCol = db.collection('whatsapp_logs');

    if (
      messageId &&
      entry?.type !== 'webhook_inbound' &&
      entry?.type !== 'webhook_status' &&
      typeof logsCol?.doc === 'function'
    ) {
      const docRef = logsCol.doc(toOutboundLogDocId(messageId));
      const snap = typeof docRef?.get === 'function' ? await docRef.get() : null;
      const existing = snap?.exists ? snap.data() : null;
      const merged = mergeWhatsAppLifecycleDoc(existing, { ...entry, messageId }, nowMs);
      if (typeof docRef?.set === 'function') {
        await docRef.set(merged, { merge: true });
        return;
      }
    }

    await logsCol.add({
      ...entry,
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: buildWhatsAppLogExpiry(nowMs)
    });
  } catch (err) {
    console.warn('Failed writing whatsapp_logs entry:', err?.message || err);
  }
}

/**
 * Upsert a Meta webhook status event (`sent` | `delivered` | `read` | `failed`)
 * into its existing outbound `whatsapp_logs` doc (deterministic or legacy random-ID).
 * Prevents orphaned `webhook_status` rows missing `bookingId` and cuts reads/writes by ~3x.
 */
export async function upsertWhatsAppStatusLog(db, entry) {
  try {
    const nowMs = Date.now();
    const messageId = entry?.messageId ? String(entry.messageId).trim() : '';
    const logsCol = db.collection('whatsapp_logs');

    if (!messageId || typeof logsCol?.doc !== 'function') {
      await writeWhatsAppLog(db, entry);
      return;
    }

    const detRef = logsCol.doc(toOutboundLogDocId(messageId));
    const detSnap = typeof detRef?.get === 'function' ? await detRef.get() : null;
    if (detSnap?.exists && typeof detRef?.set === 'function') {
      const merged = mergeWhatsAppLifecycleDoc(detSnap.data(), { ...entry, messageId }, nowMs);
      await detRef.set(merged, { merge: true });
      return;
    }

    // Legacy fallback: update an existing random-ID outbound doc in-place if present
    if (typeof logsCol?.where === 'function') {
      const querySnap = await logsCol.where('messageId', '==', messageId).limit(5).get();
      const candidateDocs = Array.isArray(querySnap?.docs) ? querySnap.docs : [];
      const outboundDocs = candidateDocs.filter((d) => {
        const t = d.data()?.type;
        return t !== 'webhook_inbound';
      });
      const preferredDoc =
        outboundDocs.find((d) => d.data()?.type && d.data()?.type !== 'webhook_status') ||
        outboundDocs[0] ||
        null;

      if (preferredDoc && typeof preferredDoc.ref?.set === 'function') {
        const merged = mergeWhatsAppLifecycleDoc(preferredDoc.data(), { ...entry, messageId }, nowMs);
        await preferredDoc.ref.set(merged, { merge: true });
        return;
      }
    }

    // Webhook beat the send handler (or no prior log exists): seed deterministic doc
    if (typeof detRef?.set === 'function') {
      const merged = mergeWhatsAppLifecycleDoc(null, { ...entry, messageId }, nowMs);
      await detRef.set(merged, { merge: true });
      return;
    }

    await writeWhatsAppLog(db, entry);
  } catch (err) {
    console.warn('Failed upserting whatsapp_logs status entry:', err?.message || err);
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

export const WHATSAPP_OPT_OUT_COLLECTION = 'clinic_private';
export const WHATSAPP_OPT_OUT_DOC_ID = 'whatsapp_opt_outs';

const AUTO_OPT_OUT_KEYWORD_RE = /^\s*(stop|unsubscribe)\s*[.!]*\s*$/i;

/**
 * Returns true if an inbound message is an explicit STOP / UNSUBSCRIBE command.
 */
export function detectAutoOptOutKeyword(text) {
  return AUTO_OPT_OUT_KEYWORD_RE.test(String(text || ''));
}

/**
 * Read clinic_private/whatsapp_opt_outs safely (single Firestore read).
 * Returns a plain map keyed by 10-digit phone number.
 */
export async function getWhatsAppOptOuts(db) {
  try {
    const col = db?.collection?.(WHATSAPP_OPT_OUT_COLLECTION);
    if (!col || typeof col.doc !== 'function') return {};
    const docRef = col.doc(WHATSAPP_OPT_OUT_DOC_ID);
    if (!docRef || typeof docRef.get !== 'function') return {};
    const snap = await docRef.get();
    if (!snap?.exists) return {};
    const data = snap.data() || {};
    return (data.optOuts && typeof data.optOuts === 'object') ? data.optOuts : {};
  } catch (err) {
    console.warn('[whatsapp] opt-out list read skipped:', err?.message || err);
    return {};
  }
}

/**
 * Returns true if the given phone number's last 10 digits exist in the optOuts map.
 */
export function isPhoneInOptOuts(optOuts, rawPhone) {
  if (!optOuts || typeof optOuts !== 'object') return false;
  const digits = normalizeWhatsAppPhone(rawPhone);
  const phone10 = digits.length > 10 ? digits.slice(-10) : digits;
  if (phone10.length !== 10) return false;
  return Boolean(optOuts[phone10]);
}

/**
 * Auto-record a phone number into clinic_private/whatsapp_opt_outs from the inbound webhook.
 */
export async function recordPhoneOptOut(db, {
  phone,
  reason = 'opted_out',
  autoDetected = true,
  note = ''
} = {}) {
  const digits = normalizeWhatsAppPhone(phone);
  const phone10 = digits.length > 10 ? digits.slice(-10) : digits;
  if (phone10.length !== 10) return null;

  const col = db?.collection?.(WHATSAPP_OPT_OUT_COLLECTION);
  const docRef = col?.doc?.(WHATSAPP_OPT_OUT_DOC_ID);
  if (!docRef || typeof docRef.set !== 'function') return null;

  const nowIso = new Date().toISOString();
  const entry = {
    reason: reason === 'wrong_number' ? 'wrong_number' : 'opted_out',
    autoDetected: Boolean(autoDetected),
    ...(note ? { note: String(note).trim().slice(0, 300) } : {}),
    updatedAt: nowIso
  };

  await docRef.set(
    {
      optOuts: { [phone10]: entry },
      updatedAt: nowIso
    },
    { merge: true }
  );

  return { phone10, entry };
}
