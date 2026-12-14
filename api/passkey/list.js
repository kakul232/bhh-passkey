import {
  getAdminDb,
  handleCors,
  sendError,
  verifyFirebaseBearerToken
} from '../_lib/passkeyServer.js';

export default async function handler(req, res) {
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
