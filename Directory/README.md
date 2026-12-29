# Business Directory

A directory for **one kind of business** (dentists, veterinarians, lawyers… configurable). Businesses list themselves; signed-in users ask questions, leave reviews and message owners; owners reply on the public discussion. Runs as two containers.

- **Auth**: [IdentityHub](identityhub/README.md) (unmodified copy) — email → passkey signup, manual ID/selfie approval by an operator, MFA, device sessions.
- **Content**: upgraded copy of the configurable content library in [`content/`](content) (profiles, typed listings, photos, private messaging) plus a new public **discussion** module (questions, 1–5★ reviews, replies).
- Docs: [BRD](docs/BRD.md) · [Design](docs/DESIGN.md).

## Run

```powershell
docker compose -f compose.yaml -f compose.dev.yaml up --build   # dev: includes a mail sink
```

Open <http://localhost:3000> (set `PORT` / `PUBLIC_ORIGIN` together if you change it; passkeys need HTTPS or `localhost`). Signup emails appear at <http://localhost:8025>.

1. **Operator** (first run): sign in → *Set up the operator*. The one-time code is in `docker compose exec identityhub cat /var/lib/identityhub/operator-setup`. Choose a 12+ character password.
2. **Sign up**: email code → passkey → second email code → choose *regular user* or *business owner*, upload ID + selfie. The operator approves them in **Console**; then they can sign in.
3. Owners: **My businesses → Add a business**. Users: open a business to ask, review, or message.

Production: use `compose.yaml` only with `PUBLIC_ORIGIN=https://…`, a real `SMTP_URL` (`smtps://`, valid certificate) or SES, and optionally Turnstile and S3/Azure storage — see [`.env.example`](.env.example). Put a TLS reverse proxy in front (set `TRUST_PROXY=1` only if it overwrites `X-Real-IP`).
The identity volume is pinned to the first `PUBLIC_ORIGIN`; changing it requires a fresh volume.

## Choose the business type

Edit [`content.json`](content.json): the `category` options and the `business` fields drive the listing form, filters and cards. Field types: text, email, select, longtext (2000 chars), etc.

## Develop / test

```powershell
npm install
npm test
```

## Notes

- Upgrades to `content/` are additive; existing method signatures are unchanged. Its user-facing error messages were translated from Romanian to English.
- Not included in the UI: social login buttons and MFA/recovery management screens (the hub supports them; port from `identityhub/README.md` if needed). Sign-in rate limits are the hub's (15 attempts / 10 min per network).
- Dev mail sink disables certificate verification for itself only (`compose.dev.yaml`).

## Admin, impersonation and demo data

- **Admin** = the IdentityHub *operator* ("Administrator"). Create it with the setup code (`docker compose exec identityhub cat /var/lib/identityhub/operator-setup`) and sign in with "operator" + the operator password.
- **Impersonation** (`ALLOW_IMPERSONATION=1`; on in `compose.dev.yaml`, off by default): in the operator **Console**, press **View as** next to any member. A "Viewing as ..." label and **Stop viewing as** appear in the header. The choice is stored in a signed, HttpOnly, 1-hour cookie and every start/stop is written to the `audit` table in `app.sqlite`. Blocked members and operators cannot be impersonated.
- **Demo data** (`SEED_DEMO=1`; on in `compose.dev.yaml`): created once at startup - 6 owners (`demo-owner-1..6`), 6 users (`demo-user-1..6`), 9 listings across dentists, vets, lawyers, a doctor, an accountant and a physiotherapist, with reviews, questions, owner replies and message threads. Demo members have no passkey; use impersonation to act as them.

## MFA, recovery and social login

All provided by IdentityHub and exposed in the UI:
- **Security** (header button, any signed-in member or the operator): add/remove passkeys, authenticator-app (TOTP) and email MFA (policy via `MFA_POLICY`), ten single-use recovery codes, trusted browsers, active sessions with remote sign-out, and security alerts. Changes require a fresh passkey verification (five minutes).
- **Recover account** (on the sign-in dialog): recovery code + verified mailbox (or operator password) to enroll a replacement passkey.
- **Social login** (Google, Facebook, Apple, Microsoft): fill the matching `*_CLIENT_ID` / `*_CLIENT_SECRET` (see `.env.example`) and register `<PUBLIC_ORIGIN>/auth/<provider>/callback`. Buttons appear automatically; a passkey is still required, members connect a provider under Security, and operators cannot use social login. Apple does not support localhost.
