import { generateRegistrationOptions } from '@simplewebauthn/server';
import {
  getAdminDb,
  getRpId,
  handleCors,
  isAuthorizedForPortal,
  sendError,
  signChallengeToken,
  verifyFirebaseBearerToken
} from '../../_lib/passkeyServer.js';

export default async function handler(req, res) {
  if (handleCors(req, res)) return;
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const decoded = await verifyFirebaseBearerToken(req);
    const email = decoded.email.trim().toLowerCase();
    const allowed = await isAuthorizedForPortal(email, 'attendance');
    if (!allowed) {
      return res.status(403).json({ error: 'Only authorized clinic physicians and staff can register passkeys.' });
    }

    const db = getAdminDb();
    const existingSnap = await db
      .collection('passkey_credentials')
      .where('uid', '==', decoded.uid)
      .get();

    const excludeCredentials = existingSnap.docs.map((doc) => {
      const data = doc.data();
      return {
        id: data.credentialId,
        transports: Array.isArray(data.transports) ? data.transports : undefined
      };
    });

    const rpID = getRpId(req);
    const options = await generateRegistrationOptions({
      rpName: 'Barman Homoeo Hall',
      rpID,
      userID: new TextEncoder().encode(decoded.uid),
      userName: email,
      userDisplayName: decoded.name || email.split('@')[0],
      attestationType: 'none',
      excludeCredentials,
      authenticatorSelection: {
        residentKey: 'preferred',
        userVerification: 'preferred'
      }
    });

    const challengeToken = await signChallengeToken({
      challenge: options.challenge,
      uid: decoded.uid,
      email,
      type: 'registration'
    });

    return res.status(200).json({ options, challengeToken });
  } catch (err) {
    return sendError(res, err, 'Could not start passkey registration.');
  }
}
