import test from 'node:test';
import assert from 'node:assert/strict';
import { isAuthorizedDoctorEmail } from '../api/_lib/passkeyServer.js';

test('isAuthorizedDoctorEmail matches exact allowlist only and rejects @barmanhomeo substrings', () => {
  const prevDr = process.env.DR_EMAIL_ID;
  const prevViteDr = process.env.VITE_DR_EMAIL_ID;
  try {
    process.env.DR_EMAIL_ID = "['dr.barmanhomeohall@gmail.com', 'kakul232@gmail.com']";
    delete process.env.VITE_DR_EMAIL_ID;

    assert.equal(isAuthorizedDoctorEmail('dr.barmanhomeohall@gmail.com'), true);
    assert.equal(isAuthorizedDoctorEmail('  DR.BARMANHOMEOHALL@GMAIL.COM  '), true);
    assert.equal(isAuthorizedDoctorEmail('kakul232@gmail.com'), true);

    assert.equal(isAuthorizedDoctorEmail('evil@barmanhomeo.attacker.com'), false);
    assert.equal(isAuthorizedDoctorEmail('dr@barmanhomeophish.com'), false);
    assert.equal(isAuthorizedDoctorEmail('user@barmanhomeo.org'), false);
    assert.equal(isAuthorizedDoctorEmail('anyone@barmanhomeohall.in'), false);
    assert.equal(isAuthorizedDoctorEmail(''), false);
  } finally {
    if (prevDr === undefined) delete process.env.DR_EMAIL_ID;
    else process.env.DR_EMAIL_ID = prevDr;
    if (prevViteDr === undefined) delete process.env.VITE_DR_EMAIL_ID;
    else process.env.VITE_DR_EMAIL_ID = prevViteDr;
  }
});
