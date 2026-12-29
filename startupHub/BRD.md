# Launchpad — Business Requirements Document

## 1. Purpose and outcomes
Launchpad is an online community where founders showcase startups and find mentors,
funding introductions, cofounders, partners, and collaborators. The initial release
is a complete, independently deployable community application, not an investment
execution platform. Success measures: published startups, open requests, accepted
connections, repeat participation, and moderator response time.

## 2. Personas
Visitors discover approved startups and opportunities. Members maintain profiles,
publish startups, post requests, bookmark startups, connect, and exchange messages.
Administrators moderate content, suspend accounts, inspect audit trails, and
temporarily impersonate members for support.

## 3. Scope and user journeys
1. A visitor searches or filters startups by sector, stage, and location, reads a
   startup's profile, registers, and confirms email to participate.
2. A member provides a name, bio, location, skills, and interests, publishes a
   startup with its pitch, description, website, sector, stage, and current needs,
   and manages their listings from a dashboard.
3. A founder posts a mentoring, funding, cofounder, partnership, or collaboration
   opportunity with expectations and an optional budget. Members browse by type
   and respond with a connection request. Closed requests remain readable.
4. A member sends a personalized connection request. The recipient accepts or
   declines; accepted participants exchange private messages. In-app notifications
   surface incoming connections and messages.
5. Members bookmark startups and report inappropriate startups or requests.
6. Administrators approve or hide listings, close or restore requests, process reports, and
   suspend/reactivate non-admin accounts. The Django admin supports detailed
   read-only operational inspection alongside the application moderation console.
7. An administrator starts support impersonation with a mandatory reason.
   Impersonation lasts at most 15 minutes, is prominently displayed, and can be
   stopped at any time. It is read-only, cannot target administrators, cannot
   access private conversations, and cannot alter passwords or account settings.
   The original actor is preserved and start/stop/expiry events are audited.
   Expired or revoked support sessions reject pending mutations rather than
   executing them under the original administrator's identity.
8. All accounts verify email through an expiring, one-use link and a protected
   confirmation form. Administrators additionally reauthenticate with their
   password, enroll an authenticator, and save one-time recovery codes. Each
   subsequent administrator login requires a second factor before application
   access; password reset cannot remove this requirement.
9. Member email MFA is optional and initially disabled. From account security,
   the member confirms their password and an emailed code to enable it. Enabled
   accounts require an email code after password login. Disabling requires the
   password and an MFA-verified session; administrator MFA is unaffected.

## 4. Functional requirements and release acceptance
| ID | Requirement | Acceptance |
| --- | --- | --- |
| AUTH | Registration, login, logout, password change and email reset | Validated passwords; CSRF-protected POST mutations; no plaintext passwords |
| EMAIL | Verified-email onboarding and resend | One-use 24-hour link; POST-only confirmation; bounded resend; unverified participation denied; address changes revoke verification/sessions |
| MFA | Mandatory MFA for staff and superusers | Encrypted TOTP secrets; private ten-minute enrollment; replay/throttle protection; hashed one-time recovery; twelve-hour session limit; no password-reset bypass |
| EMAIL-MFA | Optional email-code MFA for members | Off by default; password/code-confirmed opt-in; session-bound single-use eight-digit codes; ten-minute expiry; send/attempt limits; audited enable/disable; no admin bypass |
| PROF | Member profile and directory | Member can edit only their own profile; email never appears publicly |
| START | Startup CRUD, search, filtering, bookmarks | Ownership enforced server-side; new listings require approval |
| OPP | Opportunity CRUD and filtering | Only startup owner may publish; closed requests cannot receive responses |
| CONN | Request, accept, decline and messaging | Only recipient decides; only accepted participants read/send messages |
| NOTIF | In-app notifications | Only recipient can read or mark their notifications as read |
| MOD | Reports, moderation, suspension | Staff-only actions; reason required; actor and target audited |
| IMP | Support impersonation | Reauthenticated admin, time limit, read-only restrictions and audit trail |
| UX | Responsive, accessible interface | Keyboard-operable controls, labels, focus states, empty states, mobile layout |
| OPS | Persistent storage, tests and deployment documentation | Database migrations; backup guidance; production configuration checks |

## 5. Data and business rules
Entities: User, Profile, Startup, Opportunity, Bookmark, Connection, Message,
Notification, Report, AuditEvent, AdminMFADevice, and MFARecoveryCode. A startup has one accountable owner. Multiple
startups per founder are supported. Approved startups are public; pending and
hidden startups are visible only to their owner and administrators. Opportunities
inherit startup visibility. Connections are unique per pair regardless of
direction; declined requests can be resubmitted. Suspension revokes application
access on the next request and invalidates prior sessions permanently; reactivation
requires a new login. Admin-closed opportunities cannot be reopened by owners.
Reports retain captured content and target references after deletion, and remain
resolvable. Funding requests are introductions only: no payments,
escrow, securities issuance, investment recommendations, or guaranteed outcomes.
Public discovery requires verified, active owners. Upgrades retain all account and
listing data but do not grandfather existing users as verified or enroll their MFA.
Only the fictional, unusable-password seed accounts are explicitly marked verified.

## 6. Security and privacy
Use Django's password hashing, password policy, session authentication, CSRF
protection, autoescaping, and parameterized ORM queries. Authorization is checked
on every resource access, including private messages. Login and registration have
bounded, persistent IP and account rate limits. Production requires HTTPS, secure cookies, HSTS,
an explicit host allowlist and a secret supplied through the environment. Reject
non-HTTP(S) external URLs. Do not accept file uploads or executable rich text in
this release. Public profiles omit email addresses. Password reset is email-based
and avoids account enumeration. Support impersonation never bypasses privacy.
Administrative edits and moderation use protected POSTs and durable audit events.
Admin accounts are provisioned from the command line, never from registration.
Password changes and resets are audited without logging credentials. Sensitive
pages and support responses are non-cacheable, including denied requests.
GET requests do not create or change account data.
Email links are purpose-bound and invalidate after confirmation, password changes,
or address changes. Email confirmation preserves only the confirming user's current
session and never logs in an anonymous user. Staff/superusers require verified email
and a valid second factor throughout authenticated application access, including
support impersonation and the read-only admin inspector. Recovery codes are random,
stored only as hashes, and consumed once. TOTP secrets are encrypted with separately
managed Fernet keys; enrollment secrets and recovery codes are never exposed in
the admin inspector. Sensitive views mask posted credentials and local enrollment/
recovery values in production exception reports. Enrollment requires password
reauthentication, and confirmed devices cannot be replaced through enrollment.
There is no web MFA removal or administrator-to-administrator reset.
The no-removal rule applies to administrator authenticator MFA. Members may disable
their optional email MFA with password confirmation in a verified session.
Member email codes are stored as keyed hashes, bound to the requesting session
and account authentication state, and consumed atomically. Other sessions are
revoked on enabling or disabling. Delivery failure does not grant access or
complete enrollment. Password reset does not disable member email MFA.

## 7. Operations and deployment
Local development uses SQLite and console email; production supports PostgreSQL
and SMTP through environment configuration. Serve static assets with WhiteNoise.
Use a production WSGI server behind an HTTPS reverse proxy, collect static assets,
run migrations, create an administrator, and back up the database regularly.
The release does not provision hosting, DNS, email delivery, or TLS certificates.
Deployments must configure those external services before public onboarding.
Authentication rate limits must use shared storage across workers.
Production configuration rejects missing/weak secrets and wildcard host allowlists.
Deployment checks reject non-delivering email backends or unconfigured SMTP.
Production requires valid shared MFA encryption keys, securely backed up and rotated
with the audited operator command. An operator-only, reason-required MFA recovery
command revokes all sessions and requires reenrollment without bypassing verified
email. Operators must verify identity outside the application before recovery.

## 8. Prioritization and future roadmap
Included now: discovery, profiles, startups, opportunities, connection workflows,
private messaging, notifications, bookmarks, reports, moderation, support
impersonation, verified-email onboarding, optional member email MFA, mandatory administrator MFA, recovery
codes, audited operator recovery/key rotation, seed data, and security regression tests.
Future releases: SSO, member authenticator MFA, team roles and invitations,
calendar booking, events, incubator pages, recommendation ranking, attachments,
digest emails, blocking, account export/deletion workflows, and paid plans.
These are explicitly not represented as implemented features.

## 9. Validation strategy
Automated tests cover ownership boundaries, moderation visibility, private
messaging, connection transitions, suspension, CSRF, rate limits and
impersonation restrictions. Run Django checks, migrations, and the full project
test suite. Smoke-test public pages and authenticated core journeys through a
real HTTP server, including verification, first MFA enrollment, and recovery login.
Verify expired/tampered links, CSRF, session revocation, replay rejection,
foreign/unconfirmed devices, MFA expiry, encrypted storage, key rotation, operator
recovery, and password-reset non-bypass. Check production settings with Django's deployment checks.

## 10. Implementation traceability
| Requirement | Implementation | Regression coverage |
| --- | --- | --- |
| AUTH | Django authentication, normalized login, IP/account limits, audited password workflows | `hub.tests`, `BRDTests.test_account_login_limit_applies_across_client_addresses`, password reset/change tests |
| EMAIL | Purpose-bound signed confirmation, email delivery/resend, verification middleware, owner visibility, session revocation | `EmailVerificationTests` in `hub.test_account_security`; `hub.test_http`; migration upgrade assertions |
| MFA | Encrypted django-otp TOTP device, atomic recovery consumption, middleware/admin permission gates, operator commands | `AdminMFATests` in `hub.test_account_security`; `hub.test_http`; encryption-key production settings tests |
| EMAIL-MFA | Member security settings, keyed challenge hashes, atomic consumption, session gating and revocation | `hub.test_email_mfa`; optional member MFA real-HTTP journey; migration default-off assertion |
| PROF | Owner-only profile form; no writes on GET; public email omitted | Profile ownership/privacy tests; `test_profile_get_never_creates_data` |
| START | Owner CRUD, pending-review edits, public visibility filters, bookmarks | Startup CRUD/search/visibility tests in `hub.tests` |
| OPP | Owner-scoped form, open-request response checks, protected admin closures | Opportunity CRUD tests; admin-close/reopen regression |
| CONN | Pair uniqueness, recipient decisions, accepted-participant messaging, inherited listing visibility | Connection/message boundary tests; hidden-opportunity inbox regression |
| NOTIF | Recipient-scoped updates and POST-only read markers | Notification privacy tests |
| MOD | Staff-only actions, mandatory reasons, retained reports, independently paginated/searchable queues, read-only inspector | Report retention, queue pagination, inspector permission tests |
| IMP | Password reauthentication, actor-level limits, 15-minute expiry, read-only restrictions, CSRF, original-actor audit | Support expiry/revocation/privacy/CSRF tests in `hub.test_brd` |
| UX | Responsive templates, labeled forms, focus states, native controls and empty states | Browser verification plus page-render tests |
| OPS | Persistent schema/data migrations, PostgreSQL/SMTP configuration, production checks and backup guidance | `hub.test_migrations`, `hub.test_settings`, `hub.test_http` |

Existing reports are backfilled with the content available at upgrade time;
new reports capture content at submission. Previously deleted evidence cannot
be reconstructed. The future roadmap in section 8 remains outside this release.
