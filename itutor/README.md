# Tutorly

A tutoring marketplace for Romania, with prices in RON. The approved scope and workflows are in [BRD.md](BRD.md).

## IdentityHub (Tutorly edition)

`identityhub\hub.js` is an in-process adaptation of IdentityHub v1 from `intalniri\identityhub`, not a connection to that site's service. It uses Tutorly's existing SQLite accounts, scrypt password hashes, verification and reset links, session cookies and encrypted administrator TOTP secrets. No shared login, passkey, identity document or selfie is required. Optional tutor qualification PDFs remain separate from sign-up.

Startup adds device references to existing sessions without changing login credentials. Account settings list signed-in devices and allow revoking another session individually. Sign-ins and remote sign-outs generate security notices. The device record stores a coarse platform label and a keyed network fingerprint, not a raw IP address; it expires with the session. Administrator codes are single-use across login, account changes and administrative actions. Wait for the next code after signing in.

## Run locally

Requires Node.js 24 or newer.

```powershell
npm install
$env:PORT = '4317'
$env:APP_URL = 'http://localhost:4317'
npm start
```

Open **http://localhost:4317**. Alternatively, copy `.env.example` to `.env` and configure it. The default port is 3000; use another port if an existing service occupies it.

SQLite data is stored in `data\itutor.sqlite` and survives restarts. With demo data enabled, startup adds any missing sample tutors. The 18 labeled profiles span 10 subjects, five levels and 45–200 RON/hour. Their qualifications are illustrative, and they cannot receive real requests. Set `DEMO_DATA=0` for a fresh database without samples. Development verification/reset emails appear in the server console; configure SMTP for actual email delivery.

## Included

- Learner, tutor, and privately provisioned administrator accounts.
- Email verification and password reset, secure sessions, sign-out-all-devices, role/ownership enforcement, request-origin/CSRF protection, throttling, and administrator TOTP MFA.
- Tutor profiles, multiple teaching offers, weekly availability, date exceptions, human application review, and private qualification evidence.
- Combined subject/exam/curriculum/class/level/price/city/format/qualification/availability filters; saved tutors and shareable searches.
- Request-to-book lessons, conflict protection, agreed offer/price snapshots, expiration, cancellation, consensual rescheduling, private messages, and notifications.
- Completed-booking reviews, non-delivery disputes, abuse reports, account suspension/restoration, audit records, metrics exports, and configurable scheduling rules.
- Account export/deactivation/anonymization and optional email preferences.

There are no platform payments, paid tutor subscriptions, or child logins.

## Online lessons

Set `VIDEO_PROVIDER=off` (default), `daily` or `jitsi` in `.env` and restart Tutorly. See the [video setup and integration PDF](docs/Video.pdf) or the [reusable classroom module](classroom/README.md) for credentials, Docker deployment and integration in other sites.

Both participants open **Lessons → lesson details → Join classroom**. The button is available for accepted online lessons from 10 minutes before start until 10 minutes after end. The tutor moderates. Neither person needs a provider account. Use private messages if the service is unavailable. Leaving the call does not mark a lesson complete.

## Provision an administrator

Administrators cannot register publicly. Provision on the trusted application host:

```powershell
$env:ADMIN_EMAIL = 'your-admin-address@example.com'
$env:ADMIN_NAME = 'Marketplace administrator'
$credential = Get-Credential -Message 'Choose the administrator password'
$env:ADMIN_PASSWORD = $credential.GetNetworkCredential().Password
npm run admin
Remove-Item Env:\ADMIN_PASSWORD
```

The command prints a newly generated TOTP secret and `otpauth` URI once. Add it to an authenticator app and keep an encrypted, access-controlled recovery copy. Sign in using email, password, and a current six-digit code. Administrative changes require another current code; an action code cannot be reused.

Existing accounts are never silently elevated or overwritten by provisioning. The last active administrator cannot be suspended or deactivated.

For lost MFA enrollment, recover using the securely retained secret or another administrator account. If all administrators lose access, a trusted host operator may provision a new administrator with a new email using this command. This is a host-only recovery procedure, not a public password-reset bypass. Preserve and investigate the audit history.

## Production configuration

See the [production email setup PDF](docs/SMTP.pdf) for Amazon SES and Azure Communication Services Email, including DNS, SMTP settings and delivery checks.

For self-hosted mail, see [Postal: Docker setup, website integration and incoming replies](postal/README.md). The stack runs independently and does not change Tutorly’s mail settings.

Configure:

- `NODE_ENV=production`
- HTTPS `APP_URL`
- `SMTP_URL`, `MAIL_FROM`
- `OPERATOR_NAME`, `SUPPORT_EMAIL`
- A durable 64-character hex `MFA_ENCRYPTION_KEY`
- A durable `DATABASE_PATH`
- `TRUST_PROXY=1` only behind an appropriately configured trusted proxy

Generate the encryption key locally:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Keep the same key across restarts and recovery; changing it makes existing encrypted MFA enrollments unreadable. In development a key is generated in `data\mfa.key`; do not lose or publish it.

Production startup refuses missing required account/mail/operator configuration. Serve the loopback-bound Node service behind an HTTPS reverse proxy. Limit access to the database, its WAL files, private evidence, encryption keys, and backups using host permissions and encrypted storage. Do not expose the `data` directory as public assets.

Before public launch, supply final operator/legal/contact information, reviewed Romanian/EU policy text, approved business-data retention periods, and external support/appeal procedures. The supplied policy pages deliberately identify draft legal disclosures rather than invent an operator identity. Validate the real SMTP provider, deployment, backup/restore, and expected load; local tests do not establish production availability.

## Tests

```powershell
npm run check
npm test
npm run test:e2e
npm audit
```

Integration tests use isolated in-memory databases. Browser tests start an isolated server, exercise all three roles, check a 390px mobile viewport, and run axe accessibility checks on discovery/account screens.

Browser tests default to installed Microsoft Edge:

```powershell
$env:BROWSER_CHANNEL = 'chrome'
npm run test:e2e
```

For Playwright's bundled Chromium, set `BROWSER_CHANNEL=chromium` and install it with `npx playwright install chromium`.

## Backup and operations

Create a consistent SQLite backup with:

```powershell
npm run backup
```

Backups are written under `data\backups`. Back up the MFA encryption key separately in a secure vault; never include it in public artifacts. To restore, stop this application instance, restore a specific backup to the configured database path, restore the same encryption key, and restart. Validate the restored accounts and records in an isolated environment first.

The background worker runs every 30 seconds to expire unanswered requests, expire reschedule proposals, remove expired sessions/tokens, queue reminders, and retry failed emails with bounded exponential delay. Administrative metrics show queued email count. Essential security/booking email stays enabled; optional message/reminder email can be disabled without losing in-app notifications.

Scheduling defaults are 12-hour request lead time and a 24-hour response deadline. Administrators can change these; existing requests keep their original deadlines. Times use exact UTC instants with named time-zone display, including Romanian daylight-saving transitions.

Credential PDFs are limited to 2 MB, private, and download-only with sandbox headers. They are not publicly embedded. Administrators must independently inspect evidence using an appropriate document-review environment; an uploaded document is not automatically trusted.
