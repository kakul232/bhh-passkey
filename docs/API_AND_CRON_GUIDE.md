# Barman Homoeo Hall — API & Cron Reference (`bhh-passkey`)

Base URL: `https://bhh-passkey-homoeo-tau.vercel.app`

> **Vercel Hobby limit:** 9 route files used out of 12. Consolidated routers (`[action].js`) group related endpoints together.
> **Never commit live secrets.** Replace `<WHATSAPP_CRON_SECRET>` and other `<PLACEHOLDER>` tokens with values from Vercel Environment Variables.

---

## 1. Endpoint Inventory

### WhatsApp (`/api/whatsapp/*`)

| Method | Endpoint | Auth | Used by | Purpose |
| --- | --- | --- | --- | --- |
| `POST` | `/api/whatsapp/booking-confirmation` | None (app trigger) / Doctor Bearer (test mode) | Frontend (`whatsappService.js`) | Auto booking confirmation + live template test send |
| `GET` | `/api/whatsapp/booking-confirmation?view=templates[&refresh=1]` | Doctor Bearer | Frontend (`WhatsAppTemplateSelectors.jsx`) | List Meta templates (`APPROVED` / `PENDING`) |
| `GET` | `/api/whatsapp/booking-confirmation?view=template-schema&name=...&lang=...&kind=...` | Doctor Bearer | Frontend (`whatsappService.js`) | Fetch live Meta template schema + suggested param mapping |
| `POST` | `/api/whatsapp/feedback-request` | None (app trigger) | Frontend (`whatsappService.js`) | Send immediate post-visit feedback template |
| `POST` / `GET` | `/api/whatsapp/cron` | Cron Secret | `cron-job.org` | Follow-up reminders, immediate feedback queue, or delayed feedback (`afterDays`) |
| `POST` | `/api/whatsapp/send` | Cron Secret or Doctor Bearer | External / Manual | Direct single send or batch override (`followup` / `feedback`) |
| `POST` / `GET` | `/api/whatsapp/process-feedback-queue` | Cron Secret | Cron (legacy/fallback) | Process missed immediate feedback queue (72h lookback) |
| `POST` | `/api/whatsapp/process-feedback-queue` (`{ "action": "reply", "to", "text" }`) | Doctor Bearer | Frontend (`WhatsAppChatInbox.jsx`) | Free-form reply within Meta's 24h customer service window |
| `GET` | `/api/whatsapp/process-feedback-queue?view=pricing-analytics&days=30&startAt=...` | Doctor Bearer | Frontend (`WhatsAppPricingAnalyticsCard.jsx`) | Meta WABA `pricing_analytics` (volume & spend) |
| `GET` | `/api/whatsapp/process-feedback-queue?mediaId=...` | Doctor Bearer | Frontend (`WhatsAppMediaBubble.jsx`) | Proxy inbound WhatsApp media previews |
| `GET` / `POST` | `/api/whatsapp/webhook` | Verify Token / `X-Hub-Signature-256` | Meta Cloud API | Delivery statuses, inbound WhatsApp replies, auto `STOP`/`UNSUBSCRIBE` opt-out, FB Messenger log-only |

### Booking Portal & Maintenance (`/api/booking/*`)

| Method | Endpoint | Auth | Used by | Purpose |
| --- | --- | --- | --- | --- |
| `POST` | `/api/booking/lookup` | None | Frontend (`store.js`) | Patient booking lookup (Booking ID + phone) |
| `POST` | `/api/booking/cancel` | Session Token | Frontend (`store.js`, `bookingService.js`) | Cancel appointment |
| `POST` | `/api/booking/reschedule` | Session Token | Frontend (`store.js`) | Reschedule appointment |
| `POST` | `/api/booking/otp-send` | None (rate-limited) | Frontend (`store.js`) | Send WhatsApp OTP login code |
| `POST` | `/api/booking/otp-verify` | None (lockout-protected) | Frontend (`store.js`) | Verify WhatsApp OTP code |
| `POST` / `GET` | `/api/booking/auto-maintenance?job=all\|no-show\|purge\|slots` | Cron Secret | `cron-job.org` | Pre-slot Walk-in Priority release, midnight cancel, >48h bin purge, rolling 8-day slot creation |

### Passkey (`/api/passkey/*`)

| Method | Endpoint | Used by | Purpose |
| --- | --- | --- | --- |
| `GET` | `/api/passkey/list` | Frontend (`passkeyService.js`) | List registered WebAuthn passkeys |
| `POST` | `/api/passkey/revoke` | Frontend (`passkeyService.js`) | Revoke a passkey |
| `GET` / `POST` | `/api/passkey/register/[action]` | Frontend (`passkeyService.js`) | Passkey registration flow |
| `GET` / `POST` | `/api/passkey/login/[action]` | Frontend (`passkeyService.js`) | Passkey login flow |

### Push, Telemetry & Backup

| Method | Endpoint | Auth | Used by | Purpose |
| --- | --- | --- | --- | --- |
| `POST` | `/api/push/send` | None (app trigger) | Frontend (`pushNotificationService.js`, `patientPushService.js`) | Send FCM push notifications (`patient` / `doctor` / `attendance`) |
| `POST` / `GET` | `/api/push/process-reminders` | `PUSH_CRON_SECRET` or `WHATSAPP_CRON_SECRET` | `cron-job.org` | Send 2h & 1h patient FCM appointment reminders |
| `GET` | `/api/telemetry/firebase?days=1\|7\|30&force=1` | Doctor Bearer | Frontend (`FirebaseTelemetryView.jsx`) | Firebase quota & usage telemetry |
| `POST` / `GET` | `/api/backup/run` | `BACKUP_CRON_SECRET`, `WHATSAPP_CRON_SECRET`, or `CRON_SECRET` | `cron-job.org` | Encrypted nightly Firestore backup (`BHBAK1`) to `BACKUP_REPO` |

---

## 2. `cron-job.org` Schedules

All scheduled jobs run on **`cron-job.org`** (free tier; **0 GitHub Actions minutes**).
- **Method:** `POST`
- **Timezone:** `Asia/Kolkata` (IST)
- **Header:** `Authorization: Bearer <WHATSAPP_CRON_SECRET>` *(add `Content-Type: application/json` when sending a JSON body)*

| # | Job Title | URL / Body | Time (IST) | Cron (IST) | Cron (UTC) |
| --- | --- | --- | --- | --- | --- |
| 1 | Create 8-Day Slots | `.../api/booking/auto-maintenance?job=slots` | **12:05 AM** daily | `5 0 * * *` | `35 18 * * *` |
| 2 | 48h Recycle Bin Purge | `.../api/booking/auto-maintenance?job=purge` | **12:10 AM** daily | `10 0 * * *` | `40 18 * * *` |
| 3 | No Show & Pre-Slot Release (9–6) | `.../api/booking/auto-maintenance?job=no-show` | Every **15 min**, 9 AM–6 PM | `*/15 9-18 * * *` | `*/15 3-13 * * *` |
| 4 | WhatsApp Follow-Up | `.../api/whatsapp/cron?job=followup` | **9:00 AM** daily | `0 9 * * *` | `30 3 * * *` |
| 5 | WhatsApp 20-Day Feedback | `.../api/whatsapp/cron` + JSON body below | **10:00 AM** daily | `0 10 * * *` | `30 4 * * *` |
| 6 | Nightly DB Backup | `.../api/backup/run` | **11:15 PM** daily | `15 23 * * *` | `45 17 * * *` |
| 7 | *(Optional)* Patient Push Reminders (2h/1h) | `.../api/push/process-reminders` | Every **15 min**, 8 AM–5 PM | `*/15 8-17 * * *` | `*/15 2-12 * * *` |

> **Why no separate Midnight Auto-Cancel job?** The 9:00 AM run of `?job=no-show` automatically cancels any unarrived `Confirmed` appointments from past dates (`apt.date < todayIst`) while never cancelling `In-Waiting` records.
>
> **Why `8 AM–5 PM` for Push Reminders?** Earliest clinic slot is `10:00 AM IST` (so its 2h reminder fires at `8:00 AM IST`); latest slot is `5:10 PM IST`.

### Shared Secret Behavior
Using **`WHATSAPP_CRON_SECRET`** works across all cron endpoints as long as `MAINTENANCE_CRON_SECRET`, `PUSH_CRON_SECRET`, and `BACKUP_CRON_SECRET` are not set to different values in Vercel. *(Note: `/api/push/process-reminders` checks `PUSH_CRON_SECRET` → `WHATSAPP_CRON_SECRET` only, not `CRON_SECRET`.)*

---

## 3. WhatsApp Templates & Auto-Generated Parameters

`WHATSAPP_TEMPLATES` (and old `WHATSAPP_*_HAS_*` env flags) are no longer required.

### Configuration Flow
1. Open **Doctor Portal → Config → WhatsApp Settings → Language & Templates → Edit**.
2. Enter each approved **Template Name** and **Language Code** (e.g. `en` or `en_US`).
3. Click **Load Params** (or **Save**): backend calls Meta's `/{wabaId}/message_templates` API (`whatsapp_business_management` scope), detects `HEADER`, `BODY` (`POSITIONAL` or `NAMED`), and `BUTTONS`, and pre-fills suggested dropdowns.
4. Review/adjust mappings (including `"Custom static text..."` stored as `custom:<text>`) and click **Save**.
5. Stored in Firestore `clinic_config/settings`:
   - `whatsappSelectedTemplates`
   - `whatsappSelectedTemplateLangs`
   - `whatsappTemplateParamMaps`

### Parameter Catalog

| Kind | Available Keys | Default Body Order | Default Button Mapping |
| --- | --- | --- | --- |
| `booking` | `patientName`, `dateAndTime`, `date`, `time`, `visitType`, `bookingId`, `doctorName`, `clinicName`, `patientPhone`, `bookingPassUrlSuffix` | `patientName`, `dateAndTime`, `visitType`, `bookingId` | `bookingPassUrlSuffix` (`bookingId/phone10`) |
| `feedback` | `patientName`, `bookingId`, `visitDateTime`, `date`, `time`, `doctorName`, `clinicName`, `feedbackUrlSuffix` | `patientName`, `bookingId`, `visitDateTime` | `feedbackUrlSuffix` (`bookingId^rxToken`) |
| `followup` | `patientName`, `statusLabel`, `targetDate`, `bookingId`, `lastVisitDate`, `doctorName`, `clinicName`, `followupUrlSuffix`, `followupBookingIdOnly`, `feedbackUrlSuffix` | `patientName`, `statusLabel`, `targetDate`, `bookingId` | `followupUrlSuffix` (`followup/bookingId`) |
| `otp` | `otpCode`, `purpose`, `clinicName` | `otpCode`, `purpose` | `otpCode` (URL or `COPY_CODE`) |

### Safety Guarantees
- **Strict validation:** fails cleanly with `TEMPLATE_MAPPING_ERROR` if any required placeholder is unmapped, unknown, resolves empty, or uses an unsupported header (`VIDEO` / `DOCUMENT` / `LOCATION`). Never sends `"-"` to patients.
- **Sanitization:** strips `\r`, `\n`, `\t` and collapses 4+ consecutive spaces (avoids Meta `#132018`).
- **Two-tier schema cache:** in-memory + Firestore `whatsapp_template_cache` (3-day TTL) with in-flight deduplication. Legacy body-only cache docs automatically refresh once.
- **Self-healing retry:** if Meta returns `#132018` on a cached schema, refreshes once (`forceRefresh: true`), rebuilds `components`, and retries once.
- **15-day log TTL:** all `whatsapp_logs` writes set `expiresAt` as a Firestore `Timestamp` (+15 days); TTL is enabled in `homeo/firestore.indexes.json`.

---

## 4. Delayed Feedback Cron (`afterDays` Mode)

Supports sending a separate feedback/check-in template **N days after a completed visit** (`1–180` days), independent from the immediate post-visit feedback message.

### Request Payload (`POST /api/whatsapp/cron`)
```json
{
  "job": "feedback",
  "afterDays": 20,
  "template": "bhh_feedback_20d_as",
  "lang": "en"
}
```
Optional flags:
- `"dryRun": true` — returns `{ matched, preview }` without sending or writing logs
- `"force": true` — bypasses the once-per-IST-day guard and `whatsappAutoFeedbackEnabled: false`

### Behavior
- Queries `appointments` where `status == 'Completed'` and `date == (todayIst - afterDays)` using the existing **`(status ASC, date ASC)`** composite index.
- Skips `whatsappOptIn === false`, `hasFeedback`/`patientFeedback`, numbers in `clinic_private/whatsapp_opt_outs`, and records already stamped with `whatsappFeedbackDelayedSent.<N>d`.
- Uses its own daily guard (`clinic_private/whatsapp_feedback_delayed_state_<N>d`).
- Clears any mismatched saved `whatsappTemplateParamMaps.feedback` when `template` overrides the Clinic Settings template.
- Logs entries with `type: 'feedback_delayed'`, `afterDays`, and `targetDate`.
- To add another cadence (e.g., **30 days**), create a second `cron-job.org` job with `"afterDays": 30` and `"template": "<30d_template>"` — zero code changes required.

### Approved Template Reference: `bhh_feedback_20d_as`
- **Category:** `UTILITY`
- **Language:** `en` *(Assamese text, matching existing `*_as` templates in Meta)*
- **Header:** None
- **Body:**
  ```text
  নমস্কাৰ {{1}}, আপুনি কেনে আছে? আশা কৰোঁ আপোনাৰ স্বাস্থ্য এতিয়া বহুত ভাল।

  আপোনাৰ বিগত ভিজিট (বুকিং নং: {{2}}, তাৰিখ: {{3}}) ৰ পৰা ২০ দিন হ'ল। আপোনাৰ ক্লিনিক ভিজিটৰ অভিজ্ঞতা শ্বেয়াৰ কৰিবলৈ অথবা নতুন এপইণ্টমেণ্ট ল'বলৈ তলৰ বুটামত ক্লিক কৰক।

  ধন্যবাদ,
  বৰ্মন হোমিঅ' হল, জাজিয়াবাৰী, নলবাৰী
  ```
- **Footer:** `বাৰ্তা বন্ধ কৰিবলৈ STOP লিখি পঠাওক।`
- **Buttons:**
  1. Dynamic URL — `অভিজ্ঞতা শ্বেয়াৰ কৰক` → `https://barmanhomoeohall.in/feedback/{{1}}`
  2. Static URL — `নতুন এপইণ্টমেণ্ট লওক` → `https://barmanhomoeohall.in/booking` *(omitted from runtime `components` automatically)*

### Resulting Meta Graph API Payload
```json
{
  "messaging_product": "whatsapp",
  "recipient_type": "individual",
  "to": "918011912300",
  "type": "template",
  "template": {
    "name": "bhh_feedback_20d_as",
    "language": { "code": "en" },
    "components": [
      {
        "type": "body",
        "parameters": [
          { "type": "text", "text": "Latika Das" },
          { "type": "text", "text": "BHH-1226-21356" },
          { "type": "text", "text": "11/12/2026 at 10:30 AM" }
        ]
      },
      {
        "type": "button",
        "sub_type": "url",
        "index": "0",
        "parameters": [
          { "type": "text", "text": "BHH-1226-21356^AbCdEf123456" }
        ]
      }
    ]
  }
}
```

---

## 5. Firestore Indexes & TTL (`homeo/firestore.indexes.json`)

- `appointments`:
  - `(status ASC, date ASC)` — covers `no-show` and delayed feedback (`afterDays`)
  - `(status ASC, binnedAt ASC)` — covers `purge`
  - `(status ASC, completedAt ASC)` — covers immediate feedback queue
  - Single-field `date` index — covers follow-up reminders (`date >= cutoffIso`)
- **TTL Policies (`ttl: true`):**
  - `audit_logs.expiresAt`
  - `whatsapp_logs.expiresAt` (15 days)

---

## 6. GitHub Actions (`homeo/.github/workflows/`)

Only Firebase deployment workflows remain; all cron jobs run on `cron-job.org`:
- `firebase-hosting-merge.yml` — production deploy (`firestore:rules,firestore:indexes,hosting:live` on merge to `master`)
- `firebase-hosting-pull-request.yml` — PR preview deploy
- `firestore-deploy.yml` — manual Firestore rules/indexes deploy

---

## 7. Quick `curl` Commands

> On Windows PowerShell, use `curl.exe` instead of `curl`.

```bash
# Preview 20-day delayed feedback (dry run)
curl -sS -X POST \
  -H "Authorization: Bearer <WHATSAPP_CRON_SECRET>" \
  -H "Content-Type: application/json" \
  -d '{"job":"feedback","afterDays":20,"template":"bhh_feedback_20d_as","lang":"en","dryRun":true}' \
  "https://bhh-passkey-homoeo-tau.vercel.app/api/whatsapp/cron"

# Preview rolling 8-day slot provisioning (dry run)
curl -sS -X POST \
  -H "Authorization: Bearer <WHATSAPP_CRON_SECRET>" \
  "https://bhh-passkey-homoeo-tau.vercel.app/api/booking/auto-maintenance?job=slots&dryRun=true"

# Preview follow-up reminders (dry run)
curl -sS -X POST \
  -H "Authorization: Bearer <WHATSAPP_CRON_SECRET>" \
  -H "Content-Type: application/json" \
  -d '{"job":"followup","dryRun":true}' \
  "https://bhh-passkey-homoeo-tau.vercel.app/api/whatsapp/cron"

# Run automated backend tests locally
cd c:\project7\bhh-passkey
node --test tests/*.test.js
```
