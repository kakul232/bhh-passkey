import { verifyRegistrationResponse } from '@simplewebauthn/server';
import {
  getAdminDb,
  getAllowedOrigins,
  getRpId,
  handleCors,
  parseJsonBody,
  sendError,
  verifyChallengeToken,
  verifyFirebaseBearerToken
} from '../../_lib/passkeyServer.js';

export default async function handler(req, res) {
  if (handleCors(req, res)) return;
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const decoded = await verifyFirebaseBearerToken(req);
    const { response, challengeToken, deviceName } = parseJsonBody(req);
    if (!response || !challengeToken) {
      return res.status(400).json({ error: 'Missing registration response or challenge token.' });
    }

    const challengePayload = await verifyChallengeToken(challengeToken);
    if (challengePayload.type !== 'registration' || challengePayload.uid !== decoded.uid) {
      return res.status(403).json({ error: 'Invalid or expired registration challenge.' });
    }

    const verification = await verifyRegistrationResponse({
      response,
      expectedChallenge: challengePayload.challenge,
      expectedOrigin: getAllowedOrigins(),
      expectedRPID: getRpId(req),
      requireUserVerification: false
    });

    if (!verification.verified || !verification.registrationInfo) {
      return res.status(400).json({ error: 'Passkey verification failed.' });
    }

    const { credential } = verification.registrationInfo;
    const nowIso = new Date().toISOString();
    const cleanDeviceName = String(deviceName || 'Clinic Device').trim().slice(0, 64) || 'Clinic Device';

    const record = {
      credentialId: credential.id,
      uid: decoded.uid,
      email: decoded.email.trim().toLowerCase(),
      publicKey: Buffer.from(credential.publicKey).toString('base64url'),
      counter: credential.counter || 0,
      transports: Array.isArray(response?.response?.transports) ? response.response.transports : [],
      deviceName: cleanDeviceName,
      createdAt: nowIso,
      lastUsedAt: nowIso
    };

    const db = getAdminDb();
    await db.collection('passkey_credentials').doc(credential.id).set(record);

    return res.status(200).json({
      success: true,
      credential: {
        id: record.credentialId,
        deviceName: record.deviceName,
        createdAt: record.createdAt,
        lastUsedAt: record.lastUsedAt
      }
    });
  } catch (err) {
    return sendError(res, err, 'Could not complete passkey registration.');
  }
}
