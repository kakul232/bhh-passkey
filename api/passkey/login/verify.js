import { verifyAuthenticationResponse } from '@simplewebauthn/server';
import {
  getAdminAuth,
  getAdminDb,
  getAllowedOrigins,
  getRpId,
  handleCors,
  isAuthorizedForPortal,
  parseJsonBody,
  sendError,
  verifyChallengeToken
} from '../../_lib/passkeyServer.js';

export default async function handler(req, res) {
  if (handleCors(req, res)) return;
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const { response, challengeToken, portal = 'doctor' } = parseJsonBody(req);
    if (!response?.id || !challengeToken) {
      return res.status(400).json({ error: 'Missing passkey assertion or challenge token.' });
    }

    const challengePayload = await verifyChallengeToken(challengeToken);
    if (challengePayload.type !== 'authentication') {
      return res.status(403).json({ error: 'Invalid or expired sign-in challenge.' });
    }

    const db = getAdminDb();
    const credRef = db.collection('passkey_credentials').doc(response.id);
    const credSnap = await credRef.get();
    if (!credSnap.exists) {
      return res.status(404).json({ error: 'This passkey is not registered or has been removed.' });
    }

    const cred = credSnap.data();
    const verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge: challengePayload.challenge,
      expectedOrigin: getAllowedOrigins(),
      expectedRPID: getRpId(req),
      credential: {
        id: cred.credentialId,
        publicKey: new Uint8Array(Buffer.from(cred.publicKey, 'base64url')),
        counter: cred.counter || 0,
        transports: Array.isArray(cred.transports) ? cred.transports : undefined
      },
      requireUserVerification: false
    });

    if (!verification.verified) {
      return res.status(401).json({ error: 'Passkey verification failed.' });
    }

    const adminAuth = getAdminAuth();
    const userRecord = await adminAuth.getUser(cred.uid);
    const email = (userRecord.email || cred.email || '').trim().toLowerCase();

    if (!email || !userRecord.emailVerified) {
      return res.status(403).json({ error: 'Associated account email is not verified.' });
    }

    const targetPortal = portal === 'attendance' ? 'attendance' : 'doctor';
    const allowed = await isAuthorizedForPortal(email, targetPortal);
    if (!allowed) {
      return res.status(403).json({
        error: `Signed in as ${email}. This account is not authorized for the ${targetPortal} portal.`
      });
    }

    await credRef.update({
      counter: verification.authenticationInfo.newCounter,
      lastUsedAt: new Date().toISOString()
    });

    const customToken = await adminAuth.createCustomToken(userRecord.uid, {
      authMethod: 'passkey'
    });

    return res.status(200).json({
      customToken,
      email,
      displayName: userRecord.displayName || email.split('@')[0],
      photoURL: userRecord.photoURL || ''
    });
  } catch (err) {
    return sendError(res, err, 'Could not verify passkey sign-in.');
  }
}
