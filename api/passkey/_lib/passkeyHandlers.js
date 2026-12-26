import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse
} from '@simplewebauthn/server';
import {
  getAdminAuth,
  getAdminDb,
  getAllowedOrigins,
  getRpId,
  handleCors,
  isAuthorizedForPortal,
  parseJsonBody,
  sendError,
  signChallengeToken,
  verifyChallengeToken,
  verifyFirebaseBearerToken
} from '../../_lib/passkeyServer.js';

export async function handlePasskeyList(req, res) {
  if (handleCors(req, res)) return;
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const decoded = await verifyFirebaseBearerToken(req);
    const db = getAdminDb();
    const snap = await db
      .collection('passkey_credentials')
      .where('uid', '==', decoded.uid)
      .get();

    const credentials = snap.docs
      .map((doc) => {
        const d = doc.data();
        return {
          id: d.credentialId || doc.id,
          deviceName: d.deviceName || 'Clinic Device',
          createdAt: d.createdAt || '',
          lastUsedAt: d.lastUsedAt || ''
        };
      })
      .sort((a, b) => (b.lastUsedAt || b.createdAt).localeCompare(a.lastUsedAt || a.createdAt));

    return res.status(200).json({ credentials });
  } catch (err) {
    return sendError(res, err, 'Could not load registered passkeys.');
  }
}

export async function handlePasskeyRevoke(req, res) {
  if (handleCors(req, res)) return;
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const decoded = await verifyFirebaseBearerToken(req);
    const { credentialId } = parseJsonBody(req);
    if (!credentialId) {
      return res.status(400).json({ error: 'Missing credentialId.' });
    }

    const db = getAdminDb();
    const credRef = db.collection('passkey_credentials').doc(String(credentialId));
    const credSnap = await credRef.get();
    if (!credSnap.exists) {
      return res.status(404).json({ error: 'Passkey not found.' });
    }
    if (credSnap.data()?.uid !== decoded.uid) {
      return res.status(403).json({ error: 'You can only remove your own passkeys.' });
    }

    await credRef.delete();
    return res.status(200).json({ success: true });
  } catch (err) {
    return sendError(res, err, 'Could not remove passkey.');
  }
}

export async function handlePasskeyLoginOptions(req, res) {
  if (handleCors(req, res)) return;
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const options = await generateAuthenticationOptions({
      rpID: getRpId(req),
      userVerification: 'preferred'
    });

    const challengeToken = await signChallengeToken({
      challenge: options.challenge,
      type: 'authentication'
    });

    return res.status(200).json({ options, challengeToken });
  } catch (err) {
    return sendError(res, err, 'Could not start passkey sign-in.');
  }
}

export async function handlePasskeyLoginVerify(req, res) {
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

export async function handlePasskeyRegisterOptions(req, res) {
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

export async function handlePasskeyRegisterVerify(req, res) {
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
