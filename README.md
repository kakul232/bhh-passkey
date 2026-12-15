# bhh-passkey

Vercel Serverless WebAuthn Passkey API for **Barman Homoeo Hall** (`barmanhomoeohall.in`).

## Endpoints
- `POST /api/passkey/register/options`
- `POST /api/passkey/register/verify`
- `POST /api/passkey/login/options`
- `POST /api/passkey/login/verify`
- `GET /api/passkey/list`
- `POST /api/passkey/revoke`
- `POST /api/whatsapp/booking-confirmation`
- `POST /api/whatsapp/feedback-request`
- `POST /api/whatsapp/process-feedback-queue`
- `GET/POST /api/whatsapp/webhook`

## Vercel Environment Variables
- `FIREBASE_SERVICE_ACCOUNT_JSON`
- `PASSKEY_CHALLENGE_SECRET`
- `WEBAUTHN_RP_ID` (`barmanhomoeohall.in`)
- `WEBAUTHN_ORIGIN` (`https://barmanhomoeohall.in,https://www.barmanhomoeohall.in,https://barmanhomoeohall-live.web.app,http://localhost:3000`)
- `DR_EMAIL_ID` (`['dr.barmanhomeohall@gmail.com', 'kakul232@gmail.com']`)
- `WHATSAPP_PHONE_NUMBER_ID`
- `WHATSAPP_ACCESS_TOKEN`
- `WHATSAPP_WEBHOOK_VERIFY_TOKEN`
- `WHATSAPP_CRON_SECRET`
- `WHATSAPP_BOOKING_TEMPLATE` (default: `bhh_booking_confirmation`)
- `WHATSAPP_FEEDBACK_TEMPLATE` (default: `bhh_visit_feedback`)
