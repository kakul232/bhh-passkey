# bhh-passkey

Vercel Serverless WebAuthn Passkey API for **Barman Homoeo Hall** (`barmanhomoeohall.in`).

## Endpoints
- `POST /api/passkey/register/options`
- `POST /api/passkey/register/verify`
- `POST /api/passkey/login/options`
- `POST /api/passkey/login/verify`
- `GET /api/passkey/list`
- `POST /api/passkey/revoke`

## Vercel Environment Variables
- `FIREBASE_SERVICE_ACCOUNT_JSON`
- `PASSKEY_CHALLENGE_SECRET`
- `WEBAUTHN_RP_ID` (`barmanhomoeohall.in`)
- `WEBAUTHN_ORIGIN` (`https://barmanhomoeohall.in,https://www.barmanhomoeohall.in,https://barmanhomoeohall-live.web.app,http://localhost:3000`)
- `DR_EMAIL_ID` (`['dr.barmanhomeohall@gmail.com', 'kakul232@gmail.com']`)
