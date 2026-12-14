import {
  getAdminDb,
  handleCors,
  parseJsonBody,
  sendError,
  verifyFirebaseBearerToken
} from '../_lib/passkeyServer.js';

export default async function handler(req, res) {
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
