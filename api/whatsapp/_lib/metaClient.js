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
 * (`whatsappSelectedTemplates` + `whatsappSelectedTemplateLangs`) with WHATSAPP_TEMPLATES fallback.
 */
export function resolveTemplateTargets(type, clinicSettings = {}, patientPreferredLang = '') {
  const targetType = String(type || '').trim().toLowerCase();

  // Respect explicit doctor-selected template name + Meta language code from Clinic Settings
  // (works even if the template is not listed in or differs from WHATSAPP_TEMPLATES env var).
  const selectedTemplate = String(clinicSettings?.whatsappSelectedTemplates?.[targetType] || '').trim();
  const selectedLang = String(clinicSettings?.whatsappSelectedTemplateLangs?.[targetType] || '').trim();
  if (selectedTemplate && selectedTemplate !== 'auto' && selectedLang) {
    return [{ templateName: selectedTemplate, languageCode: selectedLang }];
  }

  const entries = parseWhatsAppTemplates().filter((e) => e.type === targetType);

  if (entries.length === 0) {
    throw new Error(`No WhatsApp template configured in WHATSAPP_TEMPLATES for type "${targetType}".`);
  }

  // Respect explicit doctor-selected template name override from Doctor Config (strictly 1 template)
  if (selectedTemplate && selectedTemplate !== 'auto') {
    const matchedOverride = entries.find((e) => e.templateName === selectedTemplate);
    if (matchedOverride) return [matchedOverride];
    throw new Error(
      `Selected WhatsApp template "${selectedTemplate}" for "${targetType}" requires a Meta language code in Clinic Settings (or must exist in WHATSAPP_TEMPLATES).`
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

/**
 * Fetch a WhatsApp message template BODY text directly from Meta Graph API.
 */
async function fetchMetaTemplateBody({
  templateName,
  languageCode = '',
  fetchImpl = fetch,
  nowMs = Date.now(),
  ttlMs = TEMPLATE_CACHE_TTL_MS
}) {
  const accessToken = (process.env.WHATSAPP_ACCESS_TOKEN || '').trim();
  if (!accessToken || !templateName) return null;

  const graphVersion = (process.env.WHATSAPP_GRAPH_VERSION || DEFAULT_GRAPH_VERSION).trim();
  const wabaId = await resolveWabaId({ accessToken, graphVersion, fetchImpl, nowMs, ttlMs });
  if (!wabaId) return null;

  try {
    const url = `https://graph.facebook.com/${graphVersion}/${encodeURIComponent(wabaId)}/message_templates`
      + `?name=${encodeURIComponent(templateName)}&fields=name,language,status,components`;
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: getTimeoutSignal(5000)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !Array.isArray(data?.data) || data.data.length === 0) return null;

    const exact = data.data.find(
      (item) => item?.name === templateName && item?.language === languageCode
    );
    const fallback = data.data.find((item) => item?.name === templateName);
    const entry = exact || fallback;
    if (!entry || !Array.isArray(entry.components)) return null;

    const bodyComp = entry.components.find(
      (c) => String(c?.type || '').toUpperCase() === 'BODY' && typeof c?.text === 'string'
    );
    if (!bodyComp?.text) return null;

    return {
      bodyText: bodyComp.text,
      language: entry.language || languageCode || null,
      status: entry.status || null,
      wabaId
    };
  } catch (err) {
    console.warn(`Failed fetching Meta template "${templateName}":`, err?.message || err);
    return null;
  }
}

/**
 * Retrieve template BODY text with 3-day two-tier cache (in-memory + Firestore).
 * Falls back to stale cached text if Meta API is temporarily unavailable.
 */
export async function getCachedMetaTemplateBody({
  db = null,
  templateName,
  languageCode = '',
  fetchImpl = fetch,
  nowMs = Date.now(),
  ttlMs = TEMPLATE_CACHE_TTL_MS
} = {}) {
  const cleanName = String(templateName || '').trim();
  const cleanLang = String(languageCode || '').trim();
  if (!cleanName) return null;

  const cacheKey = toTemplateCacheDocId(cleanName, cleanLang);

  // 1. In-memory cache (fast path for batch jobs)
  const mem = templateMemoryCache.get(cacheKey);
  if (mem?.bodyText && nowMs - mem.fetchedAtMs < ttlMs) {
    return mem.bodyText;
  }

  // 2. Persistent Firestore cache (survives serverless cold starts for 3 days)
  let staleBodyText = mem?.bodyText || null;
  if (db?.collection) {
    try {
      const snap = await db.collection(TEMPLATE_CACHE_COLLECTION).doc(cacheKey).get();
      if (snap?.exists) {
        const cached = snap.data() || {};
        const fetchedAtMs = Number(cached.fetchedAtMs || Date.parse(cached.fetchedAt || '') || 0);
        if (typeof cached.bodyText === 'string' && cached.bodyText) {
          staleBodyText = cached.bodyText;
          if (fetchedAtMs > 0 && nowMs - fetchedAtMs < ttlMs) {
            templateMemoryCache.set(cacheKey, { bodyText: cached.bodyText, fetchedAtMs });
            return cached.bodyText;
          }
        }
      }
    } catch (err) {
      console.warn('Failed reading whatsapp_template_cache:', err?.message || err);
    }
  }

  // 3. Deduplicate concurrent Meta API refreshes in the same process
  if (inFlightTemplateFetches.has(cacheKey)) {
    const result = await inFlightTemplateFetches.get(cacheKey);
    return result || staleBodyText;
  }

  const refreshPromise = (async () => {
    const fetched = await fetchMetaTemplateBody({
      templateName: cleanName,
      languageCode: cleanLang,
      fetchImpl,
      nowMs,
      ttlMs
    });
    if (!fetched?.bodyText) return null;

    templateMemoryCache.set(cacheKey, { bodyText: fetched.bodyText, fetchedAtMs: nowMs });
    if (db?.collection) {
      try {
        await db.collection(TEMPLATE_CACHE_COLLECTION).doc(cacheKey).set({
          templateName: cleanName,
          languageCode: cleanLang,
          metaLanguage: fetched.language,
          status: fetched.status,
          wabaId: fetched.wabaId,
          bodyText: fetched.bodyText,
          fetchedAt: new Date(nowMs).toISOString(),
          fetchedAtMs: nowMs,
          expiresAt: new Date(nowMs + ttlMs).toISOString()
        }, { merge: true });
      } catch (err) {
        console.warn('Failed writing whatsapp_template_cache:', err?.message || err);
      }
    }

    return fetched.bodyText;
  })();

  inFlightTemplateFetches.set(cacheKey, refreshPromise);
  try {
    const freshBodyText = await refreshPromise;
    return freshBodyText || staleBodyText;
  } finally {
    inFlightTemplateFetches.delete(cacheKey);
  }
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

function renderTemplateBody(bodyText, params = []) {
  if (!bodyText) return '';
  return String(bodyText).replace(/\{\{(\d+)\}\}/g, (match, indexStr) => {
    const idx = Number(indexStr) - 1;
    if (idx >= 0 && idx < params.length && params[idx] !== undefined && params[idx] !== null) {
      return String(params[idx]);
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
    nowMs = Date.now(),
    ttlMs = TEMPLATE_CACHE_TTL_MS
  } = options;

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
      return renderTemplateBody(liveBody, getTemplateLogParams(options));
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
