# Motorlane | Business requirements

## Purpose and scope

Help a buyer find a suitable nearby car and contact its owner. Help a private
seller publish and manage a listing without a dealer account. Success means a
visitor can reach a relevant listing without registering, a seller can publish
without assistance, and a returning buyer can discover new matches without
rebuilding a search.

The site serves Romania in Romanian (`ro-RO`) under the Motorlane brand.
Prices are whole Romanian lei (RON), odometers and distance filters use
kilometers, and the seller supplies the year of manufacture. The API uses
`price` in RON, `km`, `kmMin`, `kmMax`, and `radius` and `distance` in km.
`zip` is a six-digit postal code string, preserving leading zeros.
The site estimates straight-line distance between postal coordinates, not
driving distance. Localities are identified by name and county, except
`București`. Search accepts names without Romanian diacritics. If a name is
ambiguous, select the locality and county from the list.

The offline index `postal-ro.json` is adapted from the [GeoNames Romania
postal data](https://download.geonames.org/export/zip/RO.zip)
([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)). It normalizes
Romanian diacritics and groups Bucharest postal districts under București.
The default Romanian database is `data\motorlane-ro.sqlite`, separate from
the previous US demo data.

One account can buy and sell. Notifications are in-app, not email or push.
The site facilitates introductions; payments, financing, title transfers,
identity verification, and dealer inventory feeds are outside this release.

## Journeys and business rules

| ID | Entry and workflow | Required outcome |
| --- | --- | --- |
| B1 | Guest opens Mașini, searches make/model, optionally enters postal code and radius, combines price, odometer and manufacture-year ranges with body type, fuel and transmission. | Show matching active listings, count, location and distance when applicable. Support newest, price, kilometers, year and distance ordering. Invalid ranges and unknown postal codes are explained. Zero results offer a reset. |
| B2 | Open a result, inspect photo, specifications, description and seller, then contact the seller. | Show a seller-supplied public contact email separately from login details. Returning to results preserves the search. Sample listings identify themselves and do not solicit contact. |
| M1 | Choose **Scrie vânzătorului** on a listing, sign in if needed, send a message, and return via account → **Mesaje**. | One conversation per buyer and car. Only participants can read or reply. Show unread counts, mark opened messages read, isolate demo users, close on sale and remove on listing or participant deletion. |
| C1 | Configure profile, seller and posting fields in `content.json`, then restart. | Validate required values and field types server-side. Keep profiles private. Additional types have separate APIs and never appear in car search or alerts. |
| C2 | Select the content provider before startup. | Store content records and images using that provider, independently of email verification. Do not fall back silently to local storage. |
| A1 | Choose Sign in, Sell, Save search or a heart. Enter a name and email, verify an email code, enroll a passkey and confirm a second activation code. | No member password, ID document or selfie. Supabase-linked members confirm email before returning with their passkey. Guests can browse. Resume the requested action after authentication. Sign-out hides private data. Duplicate registrations cannot overwrite accounts. |
| S1 | Seller enters make, model, manufacture year, odometer, asking price, postal code, body, fuel, transmission, description and public contact email, and uploads a photo. | Validate on the server. Publish a complete listing into Mașini and Anunțurile mele. Explain errors without losing input. |
| S2 | Owner opens My listings, edits details or replaces the photo, marks a sale complete, or removes a listing. | Only the owner can change it. Sold listings stay in the owner's history but leave search. Confirm removal. |
| B3 | Buyer hearts a car or saves a named search, then returns to Saved. | Favorites and search preferences persist per account. Reapply a search, remove a favorite, delete a search or change its alert preference. Unavailable cars are not offered for sale. |
| N1 | Buyer enables alerts on a saved search. Another user publishes a matching listing. | Create one unread in-app notification per buyer and new car, even for overlapping searches. Show unread count, open matches and mark alerts read. Muted searches, existing inventory and the buyer's own posts do not generate alerts. |
| L1 | Buyer selects Județ, then optionally Localitate and Sector. | Default to Toate localitățile within a county. Changing county resets both narrower filters. Without a county, allow nationwide locality search. Combine with B1 filters and preserve selections in B3 and N1. |
| L2 | Seller enters or edits a postal code. | Show the locality derived from the code. Require a sector from that locality only when configured. Existing unassigned listings remain visible citywide until edited. |
| L3 | Administrator opens Administrare sectoare, selects a city, adds, renames or removes sectors. | Restrict writes to administrators. Preserve listing and saved-search associations on rename. Reject duplicate names and removal of referenced sectors. A city with no sectors needs no extra input. |
| D1 | Administrator opens Încearcă un cont demo and chooses a seller or buyer. | Only demo identities are available. Show active identity and Înapoi la administrare. Keep demo changes across visits, suppress public contact and separate demo alerts from real alerts. |
| A2 | Activate the IdentityHub operator at `/admin` with a local setup code, password and passkey. | Remove the code after enrollment. Require the password and passkey on return. Reject configuration changes by non-admins. |
| A3 | Administrator configures Anunț auto, Date vânzător and Profil. | Edit labels and options; add text, number, email or selection fields; hide or require nonessential fields. Validate on the server. Car and seller data are public per listing. Custom profile data is private, collected on registration and editable under Editează profilul. |
| L4 | Administrator opens Județe și localități. | Add and rename counties and their localities. New localities require an unused six-digit postal code and coordinates for radius searches. Renames retain stable internal keys for existing searches and listings. |

## Completed workflows and test coverage

The table distinguishes what each test verifies from
acceptance checks it does not cover. An untested case is not a known defect.

Run `npm test` from the project directory with Node.js 24 or later, project
dependencies installed, and Google Chrome available. The browser tests start
isolated servers with temporary SQLite databases, virtual WebAuthn authenticators
and simulated Supabase OTP delivery. They do not send live email.

| Test | Name in [marketplace.test.js](marketplace.test.js) | Method |
| --- | --- | --- |
| T1 | `combined filters include boundaries and reject invalid criteria` | Unit test of filter validation and matching |
| T2 | `guest, buyer and seller journeys` | Chrome with separate guest, mobile buyer and desktop seller sessions, plus API checks |
| T3 | `admin configures sectors and tests both sides of a demo sale` | Chrome, registration disabled, operator logout and API checks |
| T4 | `first admin configures fields and county-wide searches` | Isolated admin setup, two browser sessions and API checks |
| T5 | `automatic delivery prefers Supabase and rejects incomplete settings` | Provider precedence, SMTP fallback, incomplete configuration and off mode |
| T6 | `operator can return and Supabase signup codes are single use` | Operator re-login, cookie flags, no-store, wrong and reused codes, incomplete enrollment |

Six additional [IdentityHub tests](identityhub/mfa.test.js) cover credential migration,
passkey management, email and authenticator MFA, policy enforcement and recovery.
The [content tests](content/content.test.js) exercise SQLite, an embedded PostgreSQL
engine, and simulated cloud object clients. No production credentials are needed.

| Completed workflow | Automated verification | Not directly tested |
| --- | --- | --- |
| B1 — Browse and filter | T1 checks inclusive price, year and kilometer limits, make/model matching, distance exclusions, invalid postal codes and a reversed price range. T2 checks Romanian language, RON and km formatting, price sorting, mobile filters, zero results, count and reset. | Other sort orders, body/fuel/transmission filters and displayed validation messages. |
| B2 — Inspect and contact | T2 opens a sample, checks the real seller's public email link from an alert, and confirms the search text and result count survive closing details after sign-in. | Every displayed specification and absence of contact links on samples. |
| M1 — Private messages | T2 sends and replies in Chrome, denies a third-party administrator and closes replies on sale. Content lifecycle tests cover read state, demo isolation and erasure. | Concurrent browser updates; refresh the inbox to fetch new messages. |
| C1 — Configurable content | T2 creates a parts listing and rejects deletion by a different owner. Content tests cover validation, hidden private data, existing records and restart overrides. | Every combination of field types. |
| C2 — Storage | Content tests exercise both SQL dialects, image replacement and cleanup, all three cloud clients with test doubles, and invalid startup settings. | Live cloud credentials, permissions, networking and backups. |
| A1 — Resume after authentication | T2 saves from details through registration and returning-user sign-in. It checks that the same car reopens, an existing favorite stays saved exactly once, Sell resumes after registration, and sign-out clears private profile data. | Duplicate registration and starting Save search while signed out. |
| S1 — Publish | T2 submits seller details and a photo, retrieves the photo, and finds the listing in My listings and buyer results. | Preserving form input after rejected submissions. |
| S2 — Manage availability | T2 rejects another user's edit and removal, confirms a sale, retains Sold in the owner's history, and verifies that open guest results and buyer details update without a reload. It also removes another listing through the API while a guest views it. | Successful owner edits, photo replacement and the removal confirmation dialog. |
| B3 — Favorites and searches | T2 checks favorite persistence, saves and reruns a filtered search, and verifies that a sale removes the saved car, contact link and save action without clearing the query. T3 reruns a saved sector search after a rename. | Manual favorite removal, search deletion and toggling alerts on an existing search. |
| N1 — Match alerts | T2 checks one unread alert for overlapping searches, no extra alerts from muted or nonmatching cases, opening the match, read status and cleanup after sale. T3 checks sector matching and demo alert isolation. | Explicit self-post and pre-existing inventory exclusions. |
| L1 — Search by county, city and sector | T1 combines city and radius. T2 checks București sectors. T3 reruns a search after a sector rename. T4 checks county-wide results and saving, then resets city and sector on county change. | Including unassigned cars in citywide results. |
| L2 — Assign a sector | T2 publishes without a configured sector in Voluntari. T3 selects a sector for a Cluj-Napoca postal code, verifies its stored ID and rejects an edit carrying it to another city. | Missing required sector and editing an older unassigned listing. |
| L3 — Configure sectors | T3 denies non-admin and demo writes, adds a sector, blocks deletion while a saved search references it and verifies the search survives a rename. | Duplicate names, deleting an unused sector and renaming one with existing listings. |
| D1 — Test as a demo user | T3 blocks non-admin switching and real-account targets, checks six seller listings, publishes as a demo seller, returns to admin, opens the buyer alert and verifies that operator logout ends demo access on reload. | Disabling samples at startup and persistence across server restarts. |
| A2 — Administrator access | T4 activates the operator, rejects repeat setup and denies seller configuration writes. T6 signs back in. | Physical authenticator compatibility. |
| A3 — Field configuration | T4 adds fields in all three scopes, checks required and list validation, confirms private data stays out of listings and hides a public field. | All field types and profile edits. |
| L4 — Location configuration | T4 adds a county and locality and publishes a listing using its new postal code. | Renaming a county with existing listings. |

Cross-workflow checks still requiring separate verification include keyboard-only
navigation, visual layout across screen sizes, live email delivery, HTTPS cookie
attributes and persistence of all record types across a server restart.

## User content module

The [PDF integration guide](user_content_management.pdf) is generated from
[make-guide.mjs](make-guide.mjs). Edit the `page()` sections for changes to
workflows or APIs. The generator reads the version from `content/package.json`
and embeds the configuration files from `content/examples/` at build time.
From the project root, run `npm run docs:content` with project dependencies
and Google Chrome installed. If a page overflows, shorten or split it before
rebuilding. Keep the source and regenerated PDF together.

The [standalone content package](content/README.md) provides the shared storage,
profiles, posts, images and messages. `motorlane-content.js` adds car validation,
demo data, saved searches and alerts; `content/index.js` retains the server's
`openContent()` entry point. IdentityHub still
owns sign-in and credentials. Registration and erasure update content records
and the identity sync cursor in one database transaction. Profiles, postings,
conversations, searches, alerts, favorites and admin configuration use the
selected database. Images are served through `/api/photos/:id` after access
checks; cloud objects must be private. Built-in demo images remain database
fixtures. Sold photos are owner-only. Replaced and deleted cloud images are
queued for removal; failed removals are retried at startup or later cleanup.

### Startup configuration

Edit `content.json` or point `CONTENT_CONFIG` at a separate JSON file.
`CONTENT_STORAGE` overrides `storage.provider` for the process. Restart with
`npm start` after changes. Never put credentials in JSON or in the browser.

| Provider | Records | Image configuration |
| --- | --- | --- |
| `local` (default) | SQLite `storage.file`, overridden by `DB_FILE` | JPEG bytes in SQLite; no credentials |
| `supabase` | `SUPABASE_DATABASE_URL` (Supabase Postgres) | `CONTENT_BUCKET`, `SUPABASE_STORAGE_URL` (HTTPS project origin, no trailing slash), `SUPABASE_STORAGE_KEY` (server-only secret or service role, not the email publishable key) |
| `azure` | `AZURE_DATABASE_URL` (Azure Database for PostgreSQL) | `CONTENT_BUCKET` (container), `AZURE_STORAGE_CONNECTION_STRING` (Blob Storage) |
| `amazon` | `AMAZON_DATABASE_URL` (Amazon RDS for PostgreSQL) | `CONTENT_BUCKET` (S3), `AWS_REGION`, AWS SDK credential chain such as an IAM role |

For cloud use, provision a private bucket or container with read, write and
delete permissions. Use a direct or session-mode PostgreSQL connection URL
(`postgresql://user:password@host:5432/database`, URL-encoded, no query string).
TLS verification is mandatory; `CONTENT_CA_FILE` optionally supplies a PEM CA
bundle. The database role needs permission to create/use the `motorlane` schema
and its tables. Keep that schema outside public data APIs.

Changing provider selects a store; **it does not transfer records or images**.
Use a fresh `MOTORLANE_IDENTITY_DIR` for a separate installation. For an existing
deployment, migrate the database, identity mappings and media together before
switching, and keep the original IdentityHub directory and origin. Run one
Motorlane server per installation. Local startup upgrades existing listings in place.

### Fields and content APIs

`profile`, `seller` and `postings.car` supply the site's fields. Keep built-in
keys; change labels, choice lists and optional-field flags. Additional fields
in those three scopes need globally unique `custom_` keys. For example:
`{"key":"custom_phone","label":"Telefon","type":"text","required":false}`.
Use `text`, `number`, `email`, or `select` with a nonempty `options` array.
Custom fields default to enabled and optional. Admin edits persist as overrides
for the edited keys. Keep keys stable; use `enabled:false` to hide a field.
Profile fields are private; seller fields on car postings are public.

Additional posting types use their own arrays under `postings`, like `parts`.
The UI and `/api/cars` remain car-specific. For the other types:

- `GET /api/postings/parts` returns enabled field definitions and active postings.
- `POST /api/postings/parts` with `{"fields":{"title":"Oglindă","condition":"Nouă","amount":150}}` creates a listing. Include `id` to replace its fields. Optional `photo` is a JPEG, PNG or WebP data URL (8 MB, 50 MP maximum); omit it to retain the current image.
- `POST /api/postings/parts/:id` marks it sold, or deletes it with `{"remove":true}`. Changes require the owner.
- `POST /api/messages` accepts `{"car":123,"text":"Salut!"}` or `{"thread":42,"text":"Da"}` and returns the thread ID. The server determines the recipient. Messages are plain text up to 2,000 characters.
- `GET /api/messages` lists the current user's conversations. `GET /api/messages/:id` reads one; `POST /api/messages/:id/read` with `{}` also marks received messages read.

Use authenticated same-origin JSON requests for writes. Neither profiles nor
messages are part of public listing responses.

To rebuild [Motorlane-Setup.pdf](Motorlane-Setup.pdf), run `npm run docs:setup`
from the project root with dependencies and Google Chrome installed.
[make-setup.mjs](make-setup.mjs) uses the two sections below as the editable
source, stopping before **Deployment notes**. Edit the script for layout changes.

## Administrator setup

[Download the administrator and registration setup guide (PDF)](Motorlane-Setup.pdf)

### 1. Start Motorlane

Use Node.js 24 or newer and a browser with passkey support. In PowerShell, open the project directory. Install dependencies with `npm ci` on a new installation, then run `npm start`. If Motorlane is running, use the existing server. No email provider is needed for administrator activation.

Open `http://localhost:4187/admin`. Use `localhost`, not `127.0.0.1`. For a custom deployment, choose `PUBLIC_ORIGIN` before first startup and use that origin with `/admin`. HTTPS is required outside localhost. IdentityHub pins the origin to the installation.

### 2. Locate the one-time code

On the server, use the Windows account that started Motorlane. Open the setup file privately in a text editor:

```powershell
notepad "$env:LOCALAPPDATA\Motorlane\identityhub\operator-setup"
```

On other systems the default file is `data/identityhub/operator-setup`. If `MOTORLANE_IDENTITY_DIR` is set, use `operator-setup` in that directory instead. Do not share the code or put it in source control.

### 3. Activate and verify

Under **Activează contul de administrator**, enter the code in **Cod de configurare IdentityHub**. Choose a password of 12–128 characters, select **Activează contul** and follow the browser prompt to create a passkey.

Confirm the admin panel shows **Anunț auto**, **Date vânzător**, **Profil** and **Județe și localități**. IdentityHub removes the setup file. Sign out and return to `/admin` to verify that the password and passkey work together.

### If the setup file is missing

If **Autentificare administrator** appears, setup is complete. Use the existing credentials or the recovery flow. If setup is still pending, check the server account and directory. To replace a lost code before enrollment, stop Motorlane, remove only `operator-setup` if present and restart. Never delete `identity.key` or `accounts.sqlite` to reset access.

## IdentityHub and email configuration

Registration opens only after administrator activation and email configuration. Stop the current server, choose one provider below and replace placeholders with your own settings. Run `npm start` in the same PowerShell session. For persistent deployment, set variables in the server environment or secret manager.

### Supabase Auth

Enable email signup in Supabase Auth. Include `{{ .Token }}` in both the **Confirm signup** and **Magic Link** templates so recipients get a numeric code. Configure Supabase SMTP for delivery to public users. Use the project origin without a trailing slash and a publishable key, not a service-role key.

```powershell
$env:EMAIL_PROVIDER = 'auto'
$env:SUPABASE_AUTH_URL = 'https://PROJECT_REF.supabase.co'
$env:SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_REPLACE_ME'
```

### Alternative: SMTP or Amazon SES

For SMTP, supply a verified sender and an `smtps://` URL. URL-encode special characters in the username and password.

```powershell
$env:EMAIL_PROVIDER = 'smtp'
$env:MAIL_FROM = 'no-reply@example.org'
$env:SMTP_URL = 'smtps://USER:PASSWORD@smtp.example.org:465'
```

For Amazon SES, verify the sender and use regional SMTP credentials, not AWS API keys. In the SES sandbox, verify the test recipient too.

```powershell
$env:EMAIL_PROVIDER = 'ses'
$env:MAIL_FROM = 'no-reply@example.org'
$env:SES_REGION = 'eu-west-1'
$env:SES_SMTP_USER = 'REPLACE_ME'
$env:SES_SMTP_PASSWORD = 'REPLACE_ME'
```

### Verify registration

In a private browser window, open `http://localhost:4187` and choose **Intră în cont** → **Nu ai cont? Creează unul**. Enter the requested profile details and email. Verify the first code, create a passkey, then enter the second activation code. Supabase may take a minute to send it. Sign out and sign back in.

If signup is unavailable, check admin activation and restart with the settings above. `auto` prefers Supabase, then SES, then SMTP. Partial Supabase settings stop startup. `EMAIL_PROVIDER=off` disables delivery. Linked accounts require the original Supabase project. Email selection does not change content storage.

### Deployment notes

This Motorlane-specific IdentityHub worker uses private parent/child IPC, not
a separately permissioned service. Keep the local server and data under a
trusted account. The default identity folder on non-Windows systems is
`data/identityhub`. Set `MOTORLANE_IDENTITY_DIR` for a dedicated private folder.
Keep `accounts.sqlite` and `identity.key` together and back them up with the
marketplace database. The installation pins its origin and instance. Choose
`PUBLIC_ORIGIN` before first startup (HTTPS outside localhost). Existing real
password accounts require explicit migration.

## Demo flow

With samples enabled, Maia and Alex own six listings each. Andrei has a favorite
and a saved search for cars below 100,000 RON. Switch to Maia, publish a car under
that price, return to admin and switch to Andrei to see the notification. Demo
accounts have no passwords and cannot be used to administer the site. Changes
apply to shared demo data. Set `$env:SAMPLES='off'` before `npm start` to hide
demo inventory and disable switching. No administrator is granted by default.

## Quality and release acceptance

- Support keyboard navigation, labeled fields and readable layouts on phone
  and desktop. Keep search and filtering available on both.
- Store account, listing, image, search and alert data across server restarts.
  Hash passwords, use HTTP-only sessions, and isolate private account records.
- Exercise a two-account scenario: save a narrow search, publish a matching car
  from another account, verify visibility and alert, then mark sold and verify
  it disappears. Check nonmatching, out-of-radius and muted cases.
- Verify a guest can browse, sort, reset and inspect a listing; verify sign-in
  resumes a gated action. Check invalid inputs and ownership enforcement.
- Provide representative sample inventory for local evaluation, separable from
  real listings. Public hosting, moderation operations and outbound mail setup
  are separate launch decisions.
