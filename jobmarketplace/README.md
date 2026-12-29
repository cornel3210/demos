# Worklane

A containerized job marketplace built on the supplied **IdentityHub** and
**@site-kit/content**. Both components are vendored into this project; the
original `intalniri` and `carsales` projects are unchanged.

Browse and search jobs without an account. Approved members can publish and
edit one-off tasks, small/medium/large contracts, full-time, part-time,
temporary roles and internships; message posters; reply in private threads;
edit private profiles; and close postings. Closed conversations remain
readable. Saved opportunities are browser-local, not an account feature.

## Run

Requires Docker with Linux containers and Compose:

```powershell
Copy-Item .env.example .env
docker compose -p worklane up -d --build --wait
```

Open **http://localhost:3000**. Port 3000 binds only to loopback by default.
Use a different `PORT` together with a matching `PUBLIC_ORIGIN` if occupied.
Do not change an existing identity volume's site or origin.

Select **Sign in > Operator setup**. Retrieve the initial setup code privately:

```powershell
docker compose -p worklane exec identityhub cat /var/lib/identityhub/operator-setup
```

Choose an operator password and enroll a passkey. After setup, verify your
session and generate offline recovery codes in **Account > Security & MFA**.
Operator login requires handle `operator`, password and passkey.

**New member signup requires configured email delivery.** The initial
`EMAIL_PROVIDER=off` intentionally disables signup; it does not bypass
IdentityHub. Configure `EMAIL_PROVIDER=smtp`, a valid **SMTPS** `SMTP_URL`, and
`MAIL_FROM` in your untracked `.env`, or use the SES/Supabase settings supported
by IdentityHub. Restart Compose after changing settings. See
`identityhub/README.md` for mail setup, MFA policy and recovery details.
The UI supports email codes, passkey enrollment, activation, private ID/selfie
submission, approval, login and additional email/TOTP factors.

The operator approves submissions through **Account > Operator review**.
Profiles are provisioned only after approval. Private review evidence is
never copied into the marketplace. Members can then sign in and post/message.
There is no alternate demo-auth or password-only member login.

## Configuration

Edit `content.json` and restart `web`. `jobFields` supplies common field
definitions to every posting type. Each `postings[type]` array adds or
overrides fields by key. Remove a posting type to disable it, or add a custom
type. Existing disabled types stop appearing in public search.

Fields support `label`, `type`, `required`, `enabled`, select `options`, and
`maxLength` (1–10,000, default 250). Keep fields with `enabled:false` to preserve
stored values while hiding them. Forms are generated from the enabled schema.
Posting fields are public; `profile` fields are private. Pay range validation
applies to enabled `payMin`/`payMax`; `deadline` uses YYYY-MM-DD. Compensation
is descriptive: this app does not take payments, administer employment
contracts, or provide escrow.

Local storage defaults to persistent SQLite. The content library also supports
Supabase, Azure and Amazon PostgreSQL/object storage: configure `storage` as
documented in `vendor/content/README.md`, and pass the provider's environment
settings to `web` using a Compose override. Provider changes do not migrate data.

## Architecture

- `web`: Node 24 HTTP backend and bundled, responsive browser UI.
- `identityhub`: separate Node 24 service, available only through its private
  Unix socket. Only the backend mounts this socket; no TCP identity endpoint.
- `marketplace-data`: content database, profiles, postings, JPEG images and
  participant-only messages. `identity-data`: account database and encrypted
  review packages. The web container cannot access this volume.
- Identity events and the committed sync cursor update in one content
  transaction. Instance pinning detects mismatched restores. Blocking hides
  postings and conversations; erasure cascades through marketplace content.
- Protected operations fail closed during identity outages. Public browsing
  still works. Host/Origin validation, JSON limits, server-chosen actions and
  escaped rendering enforce the integration boundary.

Back up **both complete data volumes together**, including IdentityHub's key.
Run one web replica and one identity replica: the sync consumer is single-writer.
For production, set the final HTTPS `PUBLIC_ORIGIN`, create fresh site-specific
volumes, and place a TLS reverse proxy in front of `web`, preserving Host and
Origin. The application does not trust forwarded client IP headers.

## Development and checks

```powershell
npm ci
npm run build
npm run check
npm test
docker compose -p worklane exec identityhub node --test mfa.test.js providers.test.js
```

`npm start` needs a reachable IdentityHub Unix socket; Docker Compose is the
supported Windows runtime. The tests use in-memory content stores and an
injected identity adapter only inside tests. They cover job types, search,
pagination, ownership, messaging, unread state, retirement, field validation,
account lifecycle sync, instance pinning, request boundaries and outages,
plus the original content library suite.

An optional disposable browser fixture uses the **real** IdentityHub with
synthetic test mail and temporary storage, without enrolling your live operator:

```powershell
docker build --build-context browser-tests=./test -f test\Dockerfile.browser -t worklane-browser-test .
docker run --rm --name worklane-browser-tests -p 127.0.0.1:3018:3018 worklane-browser-test
```

Use Chromium's virtual WebAuthn authenticator for automated tests. The fixture's
`/test/setup` and `/test/mail` endpoints exist only in this test image; never
deploy it as the marketplace. Stop it with `docker stop worklane-browser-tests`.

Vendored extensions are additive: configurable text lengths in `fields.js`
and transactional IdentityHub binding/sync in `site.js`. No existing upstream
API contract was changed.

## Administrator: view as a member

The operator account (created with the IdentityHub setup code) is the administrator. In the account menu, **View as a member** lists approved members; choosing one makes the app act as that member for one hour. A banner shows who you are acting as, with a Stop button. Only operator sessions can do this (the cookie is HMAC-bound to the operator and target), other operators cannot be impersonated, account-security actions are blocked while impersonating, and every impersonated write is logged as a JSON line (`impersonation-start`, `impersonated-request`).

## Demo data

`demo\` is a disposable demo with 37 listings, 7 personas and sample conversations. It has **no real authentication**; never deploy it.

```powershell
docker build --build-context demo-files=./demo -f demo\Dockerfile -t worklane-demo .
docker run -d --name worklane-demo -p 127.0.0.1:3019:3019 worklane-demo
```

Open http://localhost:3019/demo, pick a persona, then stop with `docker rm -f worklane-demo`.
