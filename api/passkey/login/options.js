import { generateAuthenticationOptions } from '@simplewebauthn/server';
import {
  getRpId,
  handleCors,
  sendError,
  signChallengeToken
} from '../../_lib/passkeyServer.js';

export default async function handler(req, res) {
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
