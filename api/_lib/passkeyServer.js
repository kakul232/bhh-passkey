import { createHmac, timingSafeEqual } from 'node:crypto';
import { getApps, initializeApp, cert } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { getMessaging } from 'firebase-admin/messaging';

const DEFAULT_ORIGINS = [
  'https://barmanhomoeohall.in',
  'https://www.barmanhomoeohall.in',
  'https://barmanhomoeohall-live.web.app',
  'https://bhh-beta.vercel.app',
  'http://localhost:3000'
];

const DEFAULT_DOCTOR_EMAILS = ['dr.barmanhomeohall@gmail.com', 'kakul232@gmail.com'];

const BACKUP_APP_NAME = 'backup';

/**
 * Initialize Firebase Admin SDK singleton using FIREBASE_SERVICE_ACCOUNT_JSON.
 */
export function getFirebaseAdmin() {
  const existing = getApps().find((a) => a.name === '[DEFAULT]');
  if (existing) {
    return existing;
  }

  const rawJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!rawJson) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON environment variable is not configured.');
  }

  const serviceAccount = JSON.parse(rawJson);
  return initializeApp({
    credential: cert(serviceAccount)
  });
}

export function getAdminAuth() {
  return getAuth(getFirebaseAdmin());
}

export function getAdminDb() {
  return getFirestore(getFirebaseAdmin());
}

export function getAdminMessaging() {
  return getMessaging(getFirebaseAdmin());
}

/**
 * Check whether the backup Firebase project service account is configured.
 * Never throws or exposes credential contents.
 */
export function isBackupDbConfigured() {
  const rawJson = String(process.env.FIREBASE_BACKUP_SERVICE_ACCOUNT_JSON || '').trim();
  if (!rawJson) return false;
  try {
    const parsed = JSON.parse(rawJson);
    return Boolean(parsed?.project_id && parsed?.private_key && parsed?.client_email);
  } catch {
    return false;
  }
}

/**
 * Initialize named Firebase Admin SDK singleton for backup project (barman-homoeo-hall-live-2).
 */
export function getBackupFirebaseAdmin() {
  const existing = getApps().find((a) => a.name === BACKUP_APP_NAME);
  if (existing) {
    return existing;
  }

  const rawJson = String(process.env.FIREBASE_BACKUP_SERVICE_ACCOUNT_JSON || '').trim();
  if (!rawJson) {
    const err = new Error('Backup database is not configured yet.');
    err.statusCode = 503;
    throw err;
  }

  const serviceAccount = JSON.parse(rawJson);
  return initializeApp(
    {
      credential: cert(serviceAccount)
    },
    BACKUP_APP_NAME
  );
}

export function getBackupAdminDb() {
  return getFirestore(getBackupFirebaseAdmin());
}

/**
 * Detect Firestore quota-exhausted errors across Admin SDK (gRPC 8), REST (429), and client strings.
 */
export function isQuotaExhaustedError(err) {
  if (!err) return false;
  const code = err?.code;
  const status = err?.status || err?.statusCode;
  const msg = String(err?.message || err || '');
  return (
    code === 8 ||
    code === 'resource-exhausted' ||
    code === 'RESOURCE_EXHAUSTED' ||
    status === 429 ||
    /resource.?exhausted|quota exceeded|too many requests|\b429\b/i.test(msg)
  );
}

/**
 * Resolve allowed WebAuthn origins from env or clinic defaults.
 */
export function getAllowedOrigins() {
  const raw = process.env.WEBAUTHN_ORIGIN || '';
  const parsed = raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return parsed.length > 0 ? parsed : DEFAULT_ORIGINS;
}

/**
 * Resolve WebAuthn Relying Party ID from the allowed request origin (supports localhost,
 * Vercel preview, web.app, and barmanhomoeohall.in), falling back to WEBAUTHN_RP_ID.
 */
export function getRpId(req) {
  const origin = req?.headers?.origin;
  if (origin && getAllowedOrigins().includes(origin)) {
    try {
      const host = new URL(origin).hostname;
      if (host === 'www.barmanhomoeohall.in') {
        return 'barmanhomoeohall.in';
      }
      return host;
    } catch {
      // Fallback below
    }
  }
  if (process.env.WEBAUTHN_RP_ID) {
    return process.env.WEBAUTHN_RP_ID.trim();
  }
  return 'barmanhomoeohall.in';
}

/**
 * Apply CORS headers for allowed clinic origins and handle preflight OPTIONS.
 * Returns true if the request was a preflight OPTIONS request and already ended.
 */
export function handleCors(req, res) {
  const allowedOrigins = getAllowedOrigins();
  const requestOrigin = req.headers?.origin || '';
  if (allowedOrigins.includes(requestOrigin)) {
    res.setHeader('Access-Control-Allow-Origin', requestOrigin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Max-Age', '86400');

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return true;
  }
  return false;
}

function getChallengeSecret() {
  const secret = process.env.PASSKEY_CHALLENGE_SECRET;
  if (!secret || secret.length < 16) {
    throw new Error('PASSKEY_CHALLENGE_SECRET must be at least 16 characters.');
  }
  return secret;
}

/**
 * Sign a short-lived (5 min) WebAuthn challenge token using HMAC-SHA256.
 */
export async function signChallengeToken(payload) {
  const body = Buffer.from(
    JSON.stringify({
      ...payload,
      exp: Date.now() + 5 * 60 * 1000
    })
  ).toString('base64url');
  const sig = createHmac('sha256', getChallengeSecret()).update(body).digest('base64url');
  return `${body}.${sig}`;
}

/**
 * Verify and decode an HMAC-SHA256 WebAuthn challenge token.
 */
export async function verifyChallengeToken(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 2) {
    throw new Error('Invalid challenge token format.');
  }
  const [body, sig] = parts;
  const expectedSig = createHmac('sha256', getChallengeSecret()).update(body).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length || !timingSafeEqual(sigBuf, expectedBuf)) {
    throw new Error('Invalid challenge token signature.');
  }
  const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  if (!payload?.exp || Date.now() > payload.exp) {
    throw new Error('Challenge token has expired. Please try again.');
  }
  return payload;
}

/**
 * Verify Firebase ID token from Authorization: Bearer <token>.
 */
export async function verifyFirebaseBearerToken(req) {
  const authHeader = req.headers?.authorization || '';
  if (!authHeader.startsWith('Bearer ')) {
    const err = new Error('Missing Authorization Bearer token.');
    err.statusCode = 401;
    throw err;
  }
  const idToken = authHeader.slice(7).trim();
  if (!idToken) {
    const err = new Error('Empty Authorization Bearer token.');
    err.statusCode = 401;
    throw err;
  }
  const decoded = await getAdminAuth().verifyIdToken(idToken);
  if (!decoded?.email || decoded.email_verified === false) {
    const err = new Error('Verified email account is required.');
    err.statusCode = 403;
    throw err;
  }
  return decoded;
}

function parseDoctorEmails() {
  const raw = process.env.DR_EMAIL_ID || process.env.VITE_DR_EMAIL_ID || '';
  if (!raw) return DEFAULT_DOCTOR_EMAILS;
  try {
    const normalized = raw.replace(/'/g, '"');
    const parsed = JSON.parse(normalized);
    if (Array.isArray(parsed) && parsed.length > 0) {
      return parsed.map((e) => String(e).trim().toLowerCase()).filter(Boolean);
    }
  } catch {
    const split = raw
      .split(',')
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean);
    if (split.length > 0) return split;
  }
  return DEFAULT_DOCTOR_EMAILS;
}

export function isAuthorizedDoctorEmail(email) {
  const clean = (email || '').trim().toLowerCase();
  if (!clean) return false;
  const doctors = parseDoctorEmails();
  return doctors.includes(clean) || clean.includes('@barmanhomeo');
}

/**
 * Check if an email is authorized for the requested portal ('doctor' | 'attendance').
 */
export async function isAuthorizedForPortal(email, portal = 'doctor') {
  const clean = (email || '').trim().toLowerCase();
  if (!clean) return false;
  if (isAuthorizedDoctorEmail(clean)) return true;
  if (portal === 'doctor') return false;

  async function readStaffEmails(db) {
    const [aclSnap, settingsSnap] = await Promise.all([
      db.collection('clinic_private').doc('staff_acl').get(),
      db.collection('clinic_config').doc('settings').get()
    ]);
    const aclEmails = aclSnap.exists ? (aclSnap.data()?.authorizedStaffEmails || []) : [];
    const settingsEmails = settingsSnap.exists
      ? (settingsSnap.data()?.clinicSettings?.authorizedStaffEmails || [])
      : [];
    return [...aclEmails, ...settingsEmails];
  }

  let emails;
  try {
    emails = await readStaffEmails(getAdminDb());
  } catch (err) {
    if (isQuotaExhaustedError(err) && isBackupDbConfigured()) {
      emails = await readStaffEmails(getBackupAdminDb());
    } else {
      throw err;
    }
  }

  return emails.some(
    (entry) => String(entry).trim().toLowerCase() === clean
  );
}

/**
 * Safely parse JSON body in Vercel Serverless Functions.
 */
export function parseJsonBody(req) {
  if (!req.body) return {};
  if (typeof req.body === 'string') {
    return JSON.parse(req.body);
  }
  return req.body;
}

export function sendError(res, err, fallbackMessage = 'Request failed.') {
  const status = err?.statusCode || 400;
  const message = err?.message || fallbackMessage;
  return res.status(status).json({ error: message });
}
