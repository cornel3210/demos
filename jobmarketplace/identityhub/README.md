# IdentityHub v1

One private account service per site. This directory builds independently with `docker build -t identityhub:1 .` from inside it. Node 24, SQLite and a local Unix socket; no hosted identity provider is required. This is a server-to-server API, not an OIDC issuer or a shared login system.

## Connect another site

Copy this directory into the new project. Give each site a different hostname, `SITE_ID`, Compose project name, storage, socket and operator enrollment. Never share an Auth project between sites if using Supabase. A separate host is important because browser cookies and passkey RP IDs are scoped by hostname, not port.

```yaml
services:
  identityhub:
    build: ./identityhub
    restart: unless-stopped
    read_only: true
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    environment:
      SITE_ID: example
      SITE_NAME: Example
      PUBLIC_ORIGIN: https://members.example.org
      EMAIL_PROVIDER: off
      ACTION_LIMITS: '{"publish":6,"message":120}'
      REPEATED_TEXT_ACTIONS: publish,message
    volumes:
      - accounts:/var/lib/identityhub
      - private-api:/run/identityhub
  web:
    build: .
    depends_on:
      identityhub:
        condition: service_healthy
    volumes:
      - private-api:/run/identityhub:ro
volumes:
  accounts:
  private-api:
```

Run `docker compose -p example up -d --build --wait`. Only the trusted web backend (UID 1000, with a mount point owned by that UID) gets the socket. The socket is the authorization boundary; never publish it, proxy it directly to browsers or mount it in another site. No TCP listener. Do not mount `accounts` in the web backend. Use a single service replica and a single durable change consumer. Back up the complete identity volume, including the key, with the application database.

Use `docker compose -p example exec identityhub cat /var/lib/identityhub/operator-setup` privately for first enrollment. Operator setup requires the code, password and a passkey. Subsequent operator login uses handle `operator`, password and passkey. Save recovery codes immediately; recovery cannot reset the operator password.

`EMAIL_PROVIDER=off` disables new signup. Use `ses` with `SES_REGION`, `SES_SMTP_USER`, `SES_SMTP_PASSWORD`, `MAIL_FROM`, or `smtp` with `SMTP_URL` (SMTPS) and `MAIL_FROM`. `supabase` requires `SUPABASE_AUTH_URL` and `SUPABASE_PUBLISHABLE_KEY`; enable confirmed email signup and put `{{ .Token }}` in both signup and Magic Link templates with selfie instructions. Use custom mail for public delivery. `auto` selects configured SES, then direct SMTP, then Supabase, without switching on delivery errors. Optional: `ADMIN_EMAIL`, `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET`. The two Turnstile keys must be supplied together. Site-specific limits count actions per hour. Repeated-text rules use `body.text` or `body.pitch`.

## Server integration

`client.js` uses only Node built-ins. Any language can POST JSON to `/v1` on `/run/identityhub/api.sock`. Check the public Host and Origin, limit request sizes, and choose the operation and action in backend code. Never let a browser supply the site binding, IP, instance, operation, or sync cursor.

```js
import {hubClient} from './identityhub/client.js'
const call = hubClient({
  socketPath: '/run/identityhub/api.sock',
  origin: 'https://members.example.org',
  siteId: 'example'
})
const {instance} = await call({op:'info'})
// Pin instance in durable storage on first use and reject mismatches on restart.
async function identity(req, res, op, action, body) {
  const response = await call({
    instance, op, action, body, cookie:req.headers.cookie,
    ip:req.socket.remoteAddress, agent:req.headers['user-agent']
  })
  if (response.setCookie) res.setHeader('Set-Cookie',response.setCookie)
  return response
}
```

For proxied clients derive the IP only from an overwriting trusted proxy. Keep `session` server-side. Forward only the intended response `data` or public `info` fields. Use `Cache-Control: no-store`. Preserve HTTP errors; 428 means verify again and retry the original operation. On timeout or outage deny protected requests. See `integration.js` and `server.js` in the PlusOne project for the full adapter.

| Operation | Behavior |
| --- | --- |
| `info` | Returns `instance`, setup status, email readiness and optional Turnstile site key. |
| `check` | `state` allows guests (`session:null`). Other actions require an active session. Apply site authorization separately. |
| `account` | `email`, `options`, `finish`, `factor`, `mfa`, `recovery`, `register`, `logout`, `devices`, `revoke`, `export`, `erase`, `admin`, `review`, `decision`, `block`, `release`, `terminate`. Privileged operations check operator status. |
| `sync` | Send `instance` and the last committed `ack` (initially 0). Apply `event` and persist its `seq` in one local transaction, then repeat until empty. Acknowledging removes delivered changes. Drain on startup and whenever `changed` is true. Events are `operator`, `approved`, `block`, `release`, `erase`, `terminate`; `approved` contains email, age, name, processed profile photos and site profile metadata, never ID or selfie. |
| `notify` | Send `instance` and `{ref,uid,kind}` in `body` for a site-generated alert. Use a stable 64-character lowercase hex reference for deduplication and a fixed descriptive label, not user-generated text. |

### Account sequence

1. `email` accepts `{email,response}` (optional Turnstile response); `options` with `{mode:'join',code}` returns WebAuthn `options` and `enroll`. Use a standard WebAuthn browser client. Send the resulting credential as `finish` `{response}`.
2. `activationRequired` means an inactive account exists. Submit the second emailed code to `options` with mode `activate`. Display the returned handwritten challenge. Send `register` with `name`, `consent:true`, private `document` and `selfie`, separate `photos` (0-6), and site-defined `profile`. Images are base64 strings, not data URLs. Enforce site field rules before forwarding. Inactive accounts and review submissions each expire after 72 hours.
3. `admin` lists pending records. `review` takes `{uid}`. `decision` takes `{uid,result:'reject'}` or an approval with `result:'approve'`, `confirm:true`, `first`, `last`, `dob` (YYYY-MM-DD), `type`, `number`, `country`. Adult verification is required. Only set `distinct:true` after manually resolving a possible name/date collision. Exact document duplicates cannot be overridden.
4. Use `options` with `{mode:'login',handle}`. If `emailRequired`, follow with mode `linkedLogin` and the emailed code. Use mode `setup` for initial enrollment or `verify` for step-up. Submit `finish` with the WebAuthn response and, for operators, `password` and initial `bootstrap`. Inactive login resends activation mail. `revoke` takes `{ref}` from `devices`. Block/release/terminate take `{uid}`; termination requires `confirm:'TERMINATE'`, self-erasure requires `confirm:'DELETE'`.

### MFA configuration and API

Set `MFA_POLICY` independently for each site. `optional` lets members add TOTP, email or both. `required` requires email unless TOTP is enabled; explicit email enrollment remains in force alongside TOTP. `email` requires member email regardless of TOTP. An active Supabase link always requires email. Operators always use password plus passkey and may add TOTP. No policy removes the passkey requirement. Verify delivery first: no email provider means no member recovery or required email login. Initial policy installation and policy changes invalidate existing sessions. Previously enrolled credentials and counters are migrated.

After `finish` for login or verification, check `factorRequired`. If true, send `factor` with `emailCode` when `email` is true and `totp` when `totp` is true. Do not treat `finish` alone as sign-in. Five attempts per challenge, five-minute local expiry, with account throttling. TOTP uses six digits, 30-second SHA-1 time steps with one adjacent step allowed each way. Keep clocks synchronized. A successful time step cannot be reused. The QR image is generated locally; never log its contents, shared secrets, one-time codes or recovery codes.

Use `mfa` with `body.action=list` for safe metadata. Other actions require a successful `verify` ceremony (including extra factors) within five minutes. Always forward the returned Set-Cookie header.

- `add` returns registration options. Submit `finish` with WebAuthn `response` and `label`. `remove` takes a key `ref`; retain 1–10 keys.
- `beginTotp` returns `qr` and `secret`; `enableTotp` takes `code`. `beginEmail` sends a code; `enableEmail` takes `code`. `disableTotp` / `disableEmail` respect site policy. Linked Supabase login verifies email before the passkey; step-up uses a fresh code.
- `codes` replaces all ten offline codes. Display once. Only keyed digests are stored. Regenerating codes, changing factors or deleting a key signs out other sessions and clears browser trust.
- `trust` takes `label`; `forget` takes the trusted browser `ref` and signs out other linked sessions. `TRUSTED_DEVICE_DAYS` is 0–90 (default 30; 0 disables). A separate HttpOnly cookie recognizes the browser and raises an alert on unfamiliar sign-ins when a trusted browser exists. It never bypasses MFA.

While signed out call `recovery` with `{action:'start',handle,backup}`. If `emailRequired`, use `{action:'confirm',code}`. With the returned registration options enroll a fresh passkey and call `finish` with `response` and, for an operator, the existing `password`. A `recovered` result is not a login. All old passkeys, sessions, browser trust, TOTP and remaining backup codes are revoked. Email requirements remain in effect. Sign in again, generate new codes and re-enroll TOTP. Without the two proofs, self-service recovery is unavailable.

The host site supplies its own browser UI, application permissions, profile editor, and any impersonation sandbox. Cross-site SSO, external immutable auditing and automatic identity verification are not included.

## Review storage

Leave `STORAGE_BACKEND=local` (default) for encrypted SQLite review packages. For `s3`, provide `S3_BUCKET`, `S3_REGION`, `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY`. Optional settings are `S3_ENDPOINT` (HTTPS), `S3_PREFIX` (default `plusone`), `S3_FORCE_PATH_STYLE` (default `true`) and `S3_SESSION_TOKEN`. The PlusOne Compose file maps `REVIEW_STORAGE` and `REVIEW_S3_*` to these service settings. Use a private, per-site destination limited to read, write and delete on `<prefix>/reviews/*`. No portrait bucket permissions are needed.

Review packages are encrypted before upload. Local account data, the encryption key, the approval queue and deletion records still require the persistent identity volume. Switching to local affects only new submissions; keep remote settings until pending objects and deletions are gone. Decisions and expiry queue remote deletion. Avoid bucket version retention for private evidence.

## Social login

Register a separate web application per site and provider. Use the site's exact `PUBLIC_ORIGIN` followed by the callback path below, with no trailing slash. For example: `https://members.example.org/auth/google/callback`. Use the public site, not the private socket or Supabase URL. The identity volume is bound to its original site and origin: provision a separate deployment for a new domain.

| Provider | Web registration and IdentityHub settings | Callback |
| --- | --- | --- |
| [Google](https://console.cloud.google.com/auth/clients) | Configure the consent screen and Web application client. Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`. | `/auth/google/callback` |
| [Facebook](https://developers.facebook.com/apps/) | Enable Facebook Login for Web, add the valid OAuth redirect URI, and set `FACEBOOK_CLIENT_ID` (App ID) and `FACEBOOK_CLIENT_SECRET` (App Secret). | `/auth/facebook/callback` |
| [Apple](https://developer.apple.com/account/resources/identifiers/list) | Associate a Services ID with a primary App ID enabled for Sign in with Apple. Register the public HTTPS domain and return URL. Set `APPLE_CLIENT_ID` (Services ID), `APPLE_TEAM_ID`, `APPLE_KEY_ID`, and `APPLE_PRIVATE_KEY_BASE64` (single-line base64 of the complete Sign in with Apple `.p8` PEM file). Localhost is not supported. | `/auth/apple/callback` |
| [Microsoft](https://entra.microsoft.com/) | Add a Web redirect URI and select any organizational directory and personal Microsoft accounts (`common` v2). Set `MICROSOFT_CLIENT_ID` (Application ID) and `MICROSOFT_CLIENT_SECRET` (secret value, not ID). | `/auth/microsoft/callback` |

Supply settings only to IdentityHub via deployment secrets or an untracked local `.env`. Leave every field blank for a disabled provider; partial settings stop startup. Run `docker compose up -d --build --wait` from the PlusOne project. Keep callback query strings out of proxy and analytics logs. Before publishing, test registration, approval, linking, cancellation, MFA, disconnect and recovery with provider test accounts. Complete provider consent, domain verification and publishing requirements.

PlusOne posts `social` actions to IdentityHub. `start` takes `provider` and optional `link:true` after member verification. Forward Set-Cookie and navigate to the returned URL. Only the registered GET callback should forward `callback` with the path's provider, code and state. Redirect immediately to a clean site URL. For sign-in, `continue` returns login options, an email challenge or `signup`. For a new account, send `signup` with the returned provider, member email and human-check response, then follow the normal join flow. `unlink` takes a provider and requires fresh verification. Recovery removes all social links. Operator accounts cannot use social login.

State is browser-bound, single-use and expires after ten minutes. Google and Microsoft use PKCE. OIDC tokens require a valid signature, issuer, audience, lifetime and nonce. Apple uses a code-only query callback without profile scopes. Facebook uses the app's server-side code exchange and Graph `/me` with app secret proof. Only a site-keyed digest of the provider identity is linked; provider email never links accounts. Changing client IDs can require members to disconnect and reconnect using their original sign-in method.
