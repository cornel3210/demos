# PlusOne NYC

Requires Docker Desktop with Compose 2.24.4 or newer. Run from this directory in PowerShell.

```powershell
docker compose up -d --build --wait
docker compose -p plusone-demo -f compose.yaml -f compose.demo.yaml up -d --build --wait
```

- **http://localhost:3000** — persistent application. Before operator enrollment it shows sample events. Email delivery is required for new accounts, not operator setup.
- **http://localhost:3001** — interactive, isolated demo. Click Jamie's avatar → **Admin console**. Other avatars in the profile menu switch sample identities. Try **Pasta night at Lilia → Ask before applying**, then switch to Sophie → **My plans → Hosting**. Switch back to Jamie → **My plans → Q&A & pitches** to apply or leave. The demo uses temporary memory-backed storage, no provider credentials, and no real payments. Never expose it via a proxy.

Stop with `docker compose down` and `docker compose -p plusone-demo -f compose.yaml -f compose.demo.yaml down`. Never use `down -v` to restart. Stop both services for a consistent snapshot and back up `plusone-data` and `identity-data` together, including their keys. Do not restore either database independently. The private socket volume is disposable.

## Upload storage

No configuration is required for local storage. `PHOTO_STORAGE=local` keeps approved portraits in PlusOne's SQLite database. `REVIEW_STORAGE=local` keeps the encrypted review package (ID, selfie, submitted photos, profile and challenge) in IdentityHub's SQLite database. The demo always uses temporary local storage. Accounts, messages, audit records, encryption keys, object references and the encrypted approval handoff stay on their existing Docker volumes in both modes. S3 does not replace the database or provide a database backup.

To move **new approved portraits only** to a private S3-compatible bucket, add the following to the untracked `.env` beside `compose.yaml`:

```dotenv
PHOTO_STORAGE=s3
PHOTO_S3_BUCKET=your-private-portraits-bucket
PHOTO_S3_REGION=us-east-1
PHOTO_S3_ACCESS_KEY_ID=replace-with-photo-access-key
PHOTO_S3_SECRET_ACCESS_KEY=replace-with-photo-secret
PHOTO_S3_PREFIX=plusone
PHOTO_S3_FORCE_PATH_STYLE=true
# For non-AWS storage, set the service endpoint, without a bucket name:
# PHOTO_S3_ENDPOINT=https://s3.example.org
REVIEW_STORAGE=local
```

For Amazon S3 use the actual bucket region and leave the endpoint unset. For Cloudflare R2 use `auto` and `https://<account-id>.r2.cloudflarestorage.com`. For MinIO use its HTTPS S3 API endpoint, not its admin console. Set `PHOTO_S3_FORCE_PATH_STYLE=false` for virtual-hosted addressing. If using temporary credentials also set `PHOTO_S3_SESSION_TOKEN` and rotate the credentials before expiry.

To store **new encrypted reviews** remotely, configure IdentityHub separately:

```dotenv
REVIEW_STORAGE=s3
REVIEW_S3_BUCKET=your-private-review-bucket
REVIEW_S3_REGION=us-east-1
REVIEW_S3_ACCESS_KEY_ID=replace-with-review-access-key
REVIEW_S3_SECRET_ACCESS_KEY=replace-with-review-secret
REVIEW_S3_PREFIX=plusone
# REVIEW_S3_ENDPOINT=https://s3.example.org
# REVIEW_S3_FORCE_PATH_STYLE=true
# REVIEW_S3_SESSION_TOKEN=replace-if-needed
```

1. Pre-create private buckets. Issue separate service credentials for each site, granting only `s3:GetObject`, `s3:PutObject` and `s3:DeleteObject` under `plusone/portraits/*` or `plusone/reviews/*` respectively. Override the `plusone` prefix with letters, digits, `_` or `-`. Do not grant public access. Clients never need bucket URLs or keys.
2. Run `docker compose up -d --build --wait`. Check a test submission, operator review, portrait display, export and removal before accepting members. Health checks do not contact the bucket. Failed operations do not silently fall back to local storage.
3. Switching back to `local` changes new writes only. **Keep the original S3 settings and credentials** for existing objects and queued deletions. Startup refuses missing or mismatched destinations while references remain. No existing uploads are automatically moved. Back up referenced objects together with both volumes.

Review decisions, expiry and account erasure retire the corresponding stored uploads. The services check for queued deletions every 30 seconds and retry failures. Monitor container logs for deferred deletions. Configure review buckets to avoid retaining old versions, replicas or locked copies beyond your privacy policy; deleting an object does not necessarily purge prior versions. Do not apply a review expiry rule to portraits.

## IdentityHub

Live PlusOne uses a dedicated [IdentityHub service](identityhub/README.md) over a private Unix socket. Only the PlusOne web port is published. IdentityHub owns login, passkeys, email, private verification evidence, approval, device sessions, account restrictions and authentication logs. PlusOne stores a local profile including the email, public photos and account ID, plus marketplace and sandbox data. Its admin console combines the two services. The demo does not start or connect to IdentityHub.

The first connection binds the two databases to each other. An existing installation with account data from before the split must be migrated offline before switching; startup refuses to link a populated legacy account store automatically. The old PlusOne `operator-setup` file is ignored. A new site needs its own Compose project, origin, site ID and identity volumes. Do not change an initialized origin in place.

## Configuration

Set variables in the shell or an ignored `.env` alongside `compose.yaml`, then run `docker compose up -d --wait`. For a registry mirror use `NPM_REGISTRY` at build time; the default is the public npm registry. Do not include credentials in the registry URL.

| Variable | Meaning |
| --- | --- |
| `REQUEST_LIMIT` | Positive integer; defaults to 2. |
| `REQUEST_PERIOD` | `week` (rolling 7 days) or `month` (previous calendar month at the same UTC day/time, clamped to its final day). |
| `PORT`, `PUBLIC_ORIGIN` | Host port and exact browser origin, e.g. `3000` and `https://dates.example.org` without a trailing slash. Local port changes require a matching origin. |
| `TRUST_PROXY` | Default `0`. Set `1` only behind a trusted reverse proxy that **overwrites** `X-Real-IP` with the actual client address. Preserve the public `Host`. Terminate TLS 1.3 at this proxy, limit request rates and body sizes, and expose only the proxy. |
| `ADMIN_EMAIL` | Operator notification mailbox, not a login or grant of authority. |
| `MFA_POLICY` | `optional` (default), `required` (member authenticator or email), or `email` (member email always required). Passkeys remain mandatory. Changing this policy signs everyone out. |
| `TRUSTED_DEVICE_DAYS` | Browser recognition lifetime, 0–90 days; default 30. Set 0 to disable. Never skips verification. |
| `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET` | Optional production pair for signup. Verification checks hostname and action. |
| `EMAIL_PROVIDER` | `auto` (default), `ses`, `smtp`, `supabase` or `off`. Auto uses SES when `SES_REGION` is set, then `SMTP_URL`, then a dedicated Supabase project, otherwise off. Misconfiguration or a failed delivery does not trigger runtime failover. |
| `SES_REGION`, `SES_SMTP_USER`, `SES_SMTP_PASSWORD`, `MAIL_FROM` | Amazon SES regional SMTP credentials and verified sender. |
| `SMTP_URL`, `MAIL_FROM` | Alternative relay: authenticated `smtps://` URL and verified sender. |
| `SUPABASE_AUTH_URL`, `SUPABASE_PUBLISHABLE_KEY` | Dedicated HTTPS project origin without trailing slash and `sb_publishable_...` key. Never use a service-role key. |

### First run and activation

Use HTTPS or localhost and keep the origin stable for passkeys. On a trusted terminal run `docker compose exec identityhub cat /var/lib/identityhub/operator-setup` once. In **Sign in**, enter the private code, choose a password and enroll the operator passkey. Future logins use `operator`, password and passkey. Immediately save recovery codes. There is no operator password reset.

### MFA and account recovery

In **Profile → Security & sessions → Manage MFA & recovery**, verify again to unlock changes for five minutes. Add a spare passkey on a different authenticator, save the ten single-use recovery codes offline, and optionally add an authenticator app. Members can enable email MFA by confirming an emailed code. Enabling both requires both at login. Linked Supabase accounts already require email while that provider is active. Email MFA and member recovery require working delivery. Test delivery before enforcing `required` or `email`.

**Sign in → Recover account** requires a saved code plus mailbox access (members) or the existing password (operator). Enroll a new passkey, then sign in again. Recovery removes previous keys, authenticator, sessions, browser trust and all old recovery codes. Email MFA remains enabled if selected. Generate new codes and re-enroll the authenticator. Without a saved code and the second proof there is no self-service bypass. See [IdentityHub](identityhub/README.md) for policy and API details.

Members verify their email and enroll a passkey. This creates a disabled account. The second email requests a selfie; enter its code in PlusOne to unlock the upload form. Never email photos. Close the form or miss the email? Sign in with the passkey within 72 hours to request another code. Codes last ten minutes with five attempts per challenge. Submit the selfie holding the handwritten challenge, ID and separate profile photos. Only operator approval enables access. Inactive accounts and unreviewed submissions each have a 72-hour window. Decisions remove private evidence from the active queue; protect backups separately.

### Email setup

**SES:** In an AWS account verify the sender/domain, request production access outside the SES sandbox, and create SMTP credentials in the same region (not AWS API keys). Set the four SES variables above; the app uses TLS on port 465. No paid add-ons are required.

**Supabase fallback:** Use a separate Auth project with email signup and email confirmation enabled. Set the two Supabase variables and leave SES and direct SMTP unset. Set OTP expiry to 600 seconds. Configure both **Confirm signup** and **Magic Link** templates with `{{ .Token }}` rather than a link. In Magic Link include: “Your PlusOne code is {{ .Token }}. If activating your account, enter it in PlusOne and submit your selfie and ID there. Never reply with photos. If signing in, continue with your passkey.” Allow at least 90 seconds for proxy responses: activation retries a rate-limited OTP once after 61 seconds.

[Built-in Supabase mail](https://supabase.com/docs/guides/auth/auth-smtp) is for project team addresses only, currently two messages/hour. Configure custom SMTP or a Send Email hook for the public. Supabase creates an Auth record when requesting signup; that alone grants no PlusOne access. Linked members use email OTP plus passkey while that project is selected. Switching to SES uses local passkeys for approved members. Supabase Auth is not a general security-alert mailer; alerts remain in-app without SMTP. Manage orphaned or terminated Auth records separately in Supabase. Do not store evidence in Supabase.

### Optional social login

[Configure Google, Facebook, Apple or Microsoft in IdentityHub](identityhub/README.md#social-login). Each provider is off by default, independent of SES or Supabase. After operator setup, configured providers appear under **Sign in**. Existing members sign in normally, then use **Security & sessions > Manage MFA & recovery > Connected accounts**. Connecting or disconnecting requires fresh verification. A provider replaces entering the account email at sign-in, not the passkey or MFA. New members still verify their mailbox, enroll a passkey and complete private ID and selfie review.

Activity monitoring uses action timestamps, keyed network identifiers and duplicate-text fingerprints, not keystrokes. Activity expires after seven days; admin actions are logged separately. Network changes, repeated text, rapid actions and session age trigger re-verification. These are risk signals, not proof of continuous human presence.

An inquiry allows three questions per side and one reply per question. It is optional and does not consume a request. Submission closes questions and uses one request even if later declined or withdrawn. Free accounts also have a three-pending cap. Only Pass removes these quotas; safety rate limits still apply.

Admin **View as** previews the selected user's interface, not their login session. Private conversations, pitches and street addresses are hidden. Admin-created test profiles cannot authenticate or contact real members. Custom field responses are optional and public. Blocking revokes sessions. Termination deletes local account data and retains a keyed email fingerprint to prevent reuse. External provider retention is separate.

### Audited workflow testing

In **Profile → Admin console**, choose **Test as** next to an active account. Unlike **View as**, this opens a working copy in a shared test marketplace. Create two test accounts to try both sides: host an event as the first, **Return to admin**, apply as the second, then return as the first to accept. You can also open separate tabs before starting each run. Changes persist across runs in `app-testing.sqlite` (the demo uses temporary storage). No real login, conversations, payments or private plans are copied. Test purchases are simulated. Export, deletion, live billing, external sharing and administrative operations are unavailable while testing.

Runs are scoped to the administrator's browser session, expire after 30 minutes, and recheck the admin and selected account on each request. **Impersonation audit** shows starts, exits, expiry, UI actions, server reads, successes and failures. Choose **Include refreshes** for background reads. Expand entries for UTC time, full IDs, run, resource and participant. Records are append-only through the app; successful writes and audit entries commit together. The log does not store request bodies, messages, credentials or GPS coordinates. Protect the testing database alongside the main database.

## Development and deployment scope

Node 24+; `npm ci`, `npm test`, `npm run demo` (localhost:3000 if not already in use). The single-instance SQLite pilot uses browser polling. Browser-local OCR screens reservation screenshots, not issuer validity. Live billing, deposit holds, payouts, continuous GPS sharing, native push and multi-region scaling are not implemented. Safety sharing sends a location snapshot. Validate live integrations, retention, privacy requirements and load targets before public deployment.
