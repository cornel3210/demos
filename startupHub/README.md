# Launchpad

A complete server-rendered startup community built with Django. Read [BRD.md](BRD.md)
for requirements, decisions, release boundaries, and acceptance criteria.

## Run locally (Windows PowerShell)

```powershell
Set-Location C:\temp\projects\startupHub
python -m venv .venv
.\.venv\Scripts\python -m pip install -r requirements.txt
.\.venv\Scripts\python manage.py migrate
.\.venv\Scripts\python manage.py seed_demo
.\.venv\Scripts\python manage.py createsuperuser
.\.venv\Scripts\python manage.py runserver 127.0.0.1:8000
```

Open `http://127.0.0.1:8000`. Register a real member from the site. Fictional demo
profiles have unusable passwords; there are no hard-coded login credentials.
Demo seeding is optional and idempotent. Omit it on a real production database.

To try founder workflows locally, run `manage.py seed_demo --login-demo` with the
virtual-environment Python. It prints randomly generated passwords for `alex_demo`,
`maya_demo`, `jordan_demo`, `sam_demo`, `lea_demo`, and `noah_demo` when first enabled. These verified fictional members own published
startups and have no admin privileges. Reruns retain existing passwords and data.
The option is rejected when `DEBUG=false`; do not use it on a public deployment.

Add `--admin-demo` to create `launchpad_admin_demo` and a pending fictional listing
for moderation. The command prints the initial random password. This fictional
staff account is email-verified but **must enroll MFA** on first login; no factor
or recovery codes are preconfigured. It is not a superuser. After enrollment, use
`/moderation/` to review listings or start read-only support impersonation of a demo
member. Reruns preserve its password, MFA, and moderation decisions. Existing
non-demo accounts are never promoted. This option is also development-only.

## Email verification and administrator MFA

### Optional member email MFA

Member accounts start with email MFA **disabled**, including existing and demo
accounts. After signing in and verifying email, select **Security** in the header
or visit `/accounts/security/`. Confirm your password to request an eight-digit
email code, then enter it to enable MFA. Merely requesting a code does not enable
the setting. Successful enrollment revokes other sessions.

Once enabled, each new password login sends a code to the verified email address.
Enter it at `/accounts/email-mfa/` to access authenticated application features.
Codes are session-bound, expire after ten minutes, work once, and are stored only
as keyed hashes. A resend invalidates the previous code in that session. Limits
allow three sends and five verification submissions per account/IP per 15 minutes;
each challenge also permits at most five attempts. Email-factor verification lasts
at most twelve hours in the session. Expiry requires requesting a new code.

To disable member email MFA, use **Security** in an email-MFA-verified session and
confirm your password. Disabling is audited and revokes other sessions. Email
or password changes invalidate the verified factor; password reset does not turn
the setting off. Administrator accounts cannot use this setting to disable or
replace their mandatory authenticator MFA.

For local testing, emailed codes appear in the server console, just like
verification links. Fictional `example.invalid` addresses cannot receive real
email. With real SMTP, use an account whose verified email you can access.
Email delivery failures never bypass enabled MFA or complete enrollment.

### Email verification and mandatory administrator MFA

New accounts must confirm their email before participating. Registration sends a
one-use link valid for 24 hours; opening it shows a confirmation page, and submitting
the CSRF-protected form verifies the address. Unverified users can sign in, resend
the email, reset their password, or sign out, but cannot publish or use authenticated
community features. Resends are limited to three per account/IP per 15 minutes.
Address changes revoke verification and existing sessions. Confirmation retains
only the current session; confirming anonymously does not sign the user in.

Local verification and password-reset emails appear in the server console.
Use the link there during development; configure real SMTP before public onboarding.
Keep email logs private because confirmation links grant proof of email ownership.

Every staff account and superuser must verify email, then enroll an authenticator
before accessing the application, moderation, support impersonation, or `/admin/`.
After `createsuperuser`, sign in and use **Resend verification email** first.
Reenter your password to begin enrollment, scan the private QR code or enter the
manual key in a TOTP authenticator, and confirm a fresh six-digit code. Enrollment
expires after ten minutes. Authenticator settings are SHA-1, six digits, 30 seconds;
keep the server and device clocks synchronized.

Save the ten one-time recovery codes offline: they are shown only in the successful
enrollment response, stored only as hashes, and consumed on use. Subsequent logins
require a fresh authenticator or recovery code. MFA verification expires after
twelve hours in the session; tokens cannot be replayed. Attempts are throttled
per account and IP, with an additional exponential device throttle.
At `/accounts/mfa/`, regenerate recovery codes using your password and a fresh
second factor; this replaces every old recovery code. Password reset does **not**
remove MFA. There is no web-based MFA disable/reset or admin-to-admin bypass.

**Upgrading:** run `migrate`. Existing accounts are deliberately unverified, not
grandfathered; owners' profiles/listings remain out of public discovery until they
confirm email. Existing administrators must verify email and enroll MFA. Existing
data is retained. Optional `seed_demo` verifies only the fictional, unusable-password
demo accounts.

## Features

Startup discovery with search and sector/stage/location filters; startup ownership
and moderation; mentoring/funding/cofounder/partnership/collaboration requests;
member profiles and directory; bookmarks; accepted-connection private messaging;
in-app notifications; reports; moderation console; suspension and reactivation;
password change and reset; verified-email onboarding; mandatory administrator MFA
with one-time recovery codes; audited, password-confirmed, 15-minute read-only admin
impersonation. All data persists in the database.
Members can optionally enable email-code MFA from account security settings.

Visit `/moderation/` as an administrator to approve new or edited startup listings,
review reports, manage member access, or start support impersonation. `/admin/`
is a read-only operational inspector; account permissions and private conversations
are intentionally not editable/viewable there. Provision administrators through
`createsuperuser`. Exit impersonation with the banner's **End impersonation** button.
All active staff administrators can inspect operational records without granting
model-edit permissions. The console paginates every queue and supports listing,
opportunity, member, and audit searches. Administrators can close and reopen
opportunities; owners cannot bypass an administrative closure.

Suspension invalidates all prior member sessions, even after reactivation.
Support sessions deny mutations on expiry/revocation rather than falling back to
administrator privileges. Reports retain content snapshots after listings are
deleted. Password changes and email resets produce credential-free audit events.
Run `migrate` when upgrading: migrations retain existing report content and
previous administrative opportunity closures.

## Verify

```powershell
.\.venv\Scripts\python manage.py check
.\.venv\Scripts\python manage.py test
.\.venv\Scripts\python manage.py makemigrations --check --dry-run
.\.venv\Scripts\python manage.py collectstatic --noinput
```

## Production deployment

Use PostgreSQL for multi-worker production. Set environment variables in the host's
secret configuration, not committed files:

| Variable | Meaning |
| --- | --- |
| `DEBUG` | `false` in production |
| `SECRET_KEY` | A random deployment-specific secret of at least 50 characters |
| `ALLOWED_HOSTS` | Explicitly supplied comma-separated hostnames, no wildcards |
| `MFA_ENCRYPTION_KEYS` | Comma-separated Fernet keys; first encrypts, all can decrypt |
| `DB_HOST`, `DB_NAME`, `DB_USER`, `DB_PASSWORD` | PostgreSQL connection |
| `DB_PORT`, `DB_SSLMODE` | Defaults: `5432`, `require` |
| `EMAIL_BACKEND` | `django.core.mail.backends.smtp.EmailBackend` |
| `EMAIL_HOST`, `EMAIL_PORT`, `EMAIL_HOST_USER`, `EMAIL_HOST_PASSWORD` | SMTP settings; STARTTLS enabled |
| `DEFAULT_FROM_EMAIL` | A verified sender address |

Then run migrations, collect static files, and provision an administrator. The
application fails to boot in production with a missing/weak secret or missing/wildcard
host allowlist, or missing/invalid MFA encryption keys. Deployment checks require a real email backend and a configured
SMTP host when using SMTP. HTTPS is
mandatory: secure cookies, redirect, HSTS, CSP, and frame protection are enabled.
Terminate TLS at an HTTPS reverse proxy. Ensure the proxy sets the WSGI HTTPS
scheme correctly and never accepts client-supplied scheme headers. Do not blindly
trust forwarded headers. The development server is not a production server.

Example Windows WSGI serving behind a local TLS proxy:

```powershell
.\.venv\Scripts\waitress-serve --listen=127.0.0.1:8000 --url-scheme=https config.wsgi:application
.\.venv\Scripts\python manage.py check --deploy
```

Only expose the HTTPS proxy publicly; bind Waitress to loopback. Configure request
size limits and connection limits at the proxy. Rate limits use database rows shared
by workers and the trusted `REMOTE_ADDR`, with additional account-level limits that
apply across client addresses. Configure proxy-to-WSGI client addressing
securely if per-client limits are required behind a proxy. Otherwise all proxy
traffic shares one limit. Use a dedicated database role with least privileges.
Take encrypted database backups and test restoration. Periodically prune obsolete
rate-limit rows and old read notifications according to your retention policy.
Restrict operational database access: audit events are immutable through the
application, not cryptographically tamper-proof against database administrators.

### Authenticator encryption and operator recovery

Generate a Fernet key and store it in your deployment secret manager as
`MFA_ENCRYPTION_KEYS`, separately from `SECRET_KEY`:

```powershell
.\.venv\Scripts\python -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode('ascii'))"
```

All workers must share the same keys. Development generates an ignored `.mfa-key`
file when no environment key is configured; do not commit or discard it while
retaining enrolled devices. Restrict key-file access with operating-system
permissions. Back up encryption keys securely alongside encrypted database
backups; database contents alone cannot restore authenticator secrets.

To rotate, configure `MFA_ENCRYPTION_KEYS` as `new-key,old-key` on all workers,
restart them, then run:

```powershell
.\.venv\Scripts\python manage.py rotate_mfa_keys --reason "Scheduled authenticator encryption key rotation."
```

The command atomically reencrypts devices and records audit events. After success
and deployment-wide verification, remove old keys and restart every worker.
Retain the keys needed to restore older backups. Missing decryption keys fail
closed for authenticator verification; never resolve this by disabling enforcement.

If an administrator loses both authenticator and recovery codes, an authorized
deployment operator must verify their identity out of band, then run:

```powershell
.\.venv\Scripts\python manage.py reset_admin_mfa <username> --reason "Identity verified through the established operator recovery procedure."
```

This audited command deletes that account's device/recovery codes, revokes all
sessions, and requires a fresh login and enrollment. It does not grant application
access or bypass email verification. Limit command-line/database access to trusted
operators; recovery and key-rotation audit events have no web actor.

Hosting, domain registration, TLS, and SMTP provisioning
are not included; this repository does not claim a public deployment.

No payments or securities transactions are implemented. SSO, member authenticator MFA,
uploads, team roles, calendar scheduling, and self-service data
export/deletion are roadmap items, not present-release features.
