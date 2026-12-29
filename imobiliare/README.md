# HomeAtlas

A working, original real-estate marketplace demo for Romanian or U.S. sales and long-term rentals, including land. Built with Next.js, React, TypeScript, MapLibre GL JS and OpenFreeMap. Persistence supports local SQLite, native Azure Cosmos DB for NoSQL, or managed PostgreSQL on Azure, AWS and Google Cloud. The BRD and design-plan Word documents are preserved in this directory.

## Run locally

Use Node.js 22.13+ (Node.js 24 LTS recommended).

```powershell
npm ci
npm run photos:import-samples
npm run dev
```

Open **http://127.0.0.1:3000**. For a production-mode local preview:

```powershell
npm run build
npm start
```

The server binds to loopback by default. No API keys, Docker or cloud accounts are needed. The sample-photo import downloads 10 illustrative images once; all photos are then served from local files. Basemap tiles still require internet access; property lists remain usable without the map.

## Working journeys
 
Set `HOMEATLAS_MARKET=us` (default) or `HOMEATLAS_MARKET=ro` in `.env.local`, or the AKS ConfigMap, and restart. The same built container supports either runtime setting, independently of storage and authentication flags.

The US version retains **HomeAtlas**, Austin inventory, USD and square feet. The Romanian version uses **Atlas Imobiliar**, 18 fictional Bucharest/Ilfov samples, EUR, square metres, six-digit postal codes and a persistent **RO/EN** language selector. Public discovery selects the configured market; existing postings and private owned-property management are preserved. Listing content and messages are not automatically translated. Legacy listings without market metadata remain US; existing profile budgets remain USD unless explicitly changed.

Both versions support **houses, apartments/condos, studios, townhouses, land, offices, commercial premises and industrial/warehouse properties**. Posting, editing, details and filters adapt to the selected category. Romanian residential listings count **rooms including the living room**; US listings count **bedrooms**. Studios default to one Romanian room or zero US bedrooms, with an explicit override. Land has no residential/building facts; business categories have their own capacity, access, equipment and operational attributes. Optional values distinguish unknown, unavailable and reported utility connections. Intravilan designation is not proof of building permission.

### Property API v2 and migration

The listing API is intentionally replaced, not backward-compatible: requests require `schemaVersion: 2`, `market`, a category-specific strict `details` object and `terms`. All stored/API areas are now **square metres**, and lengths/heights **metres**, including US properties; US forms and filters convert square feet/feet at the boundary. Flat `beds`, `baths`, `sqft`, `lot`, `landDetails`, parking and cost fields are no longer accepted. Romanian listings require explicit `terms.vat.status` (`included`, `excluded`, `exempt`, `not-applicable`, or `unknown`); included/excluded TVA also requires a numeric rate. Prices remain EUR for Romania and USD for the US.

On first persistence access, existing SQLite, PostgreSQL and Cosmos listings are migrated and validated in place. IDs, owners, withdrawal status, timestamps, photos, descriptions and related favorites/conversations are preserved. Missing type-specific facts receive deterministic fictional values; `migration.generatedFields` and the UI identify details needing owner review. Saving a confirmed edit clears this marker. Assigned fictional samples use the same new schema. Invalid/unsupported records fail explicitly rather than being silently dropped. Back up persistent data before deployment; migrations are idempotent and compare the old payload before writing to avoid overwriting concurrent edits.

Search URLs use `rooms` (RO), `bedrooms` (US), `bathrooms`, `vat`, and type-specific `min.<field>`, `max.<field>` or `attr.<field>` parameters. Numeric attribute bounds use canonical SI units. Saved searches are normalized and market-tagged during startup; old `beds`/`baths` links remain readable (legacy RO bedrooms become rooms + 1). Unmarked old searches use the configured market unless their new room/bedroom parameter identifies it.

Location defaults follow **explicit query/map bounds → saved profile Location → remembered location → GeoJS → configured market**. GeoJS is enabled by default (`HOMEATLAS_GEOLOCATION=geojs`); use `off` and restart to disable external detection. The browser calls its fixed HTTPS endpoint directly, without an API key, GPS permission, account cookies or referrer. A four-second timeout keeps discovery available. Approximate city results can be wrong for VPNs, mobile networks or missing GeoJS data.

The first-party `homeatlas_location` cookie remembers city, region and country, or a manually submitted search location, for 30 days; it contains no IP address or GPS coordinates. Cookies are validated, market-scoped, SameSite=Lax and Secure over HTTPS. Profile Location overrides this anonymous preference without being copied into the cookie. Typing a search cancels an outstanding lookup. No local inventory means a clearly labelled fallback to the configured market, not a blank homepage; explicit searches retain their normal no-results behavior. Signed-in home keeps messages and postings first, followed by six local property recommendations. GeoJS currently advertises no rate limits, but its availability and terms remain external.

Existing browser regression tests disable external detection. To verify this feature with deterministic GeoJS mocks in either market:
```powershell
$env:HOMEATLAS_TEST_GEOLOCATION='geojs'
$env:HOMEATLAS_TEST_MARKET='ro' # or us
npm run test:e2e -- location.spec.ts
```

- Sale/rental discovery over 18 fictional Austin properties plus persistent community postings; location, ZIP, price, beds, baths, type, pet and viewport filters; sorting; shareable URLs and browser navigation.
- MapLibre/OpenFreeMap maps with price markers, selection and explicit search-this-area behavior. Small-screen list/map switching.
- Property details, photo galleries, rental-cost disclosures, clipboard sharing and related homes.
- Startup-selectable local login or Microsoft Entra External ID, with optional direct Google, Apple and Facebook sign-in alongside either option; verified external email and hashed, expiring HttpOnly application sessions.
- Three roles: **user**, **broker**, and **admin** can all discover, save, post and message about properties. Brokers also access the sample inquiry/report workspace; admins additionally manage accounts. Public sign-up always creates a user.
- Signed-in `/` is a personal home with messages first and editable **My postings**, including withdrawn properties. Conversations show newest activity first with unread counts, update every ten seconds while visible and refresh on focus. Select a conversation to reply, or edit and manage a posting directly. The header prioritizes My home, Messages and My properties. Guests still land on discovery; explicit search URLs such as `/?mode=buy` and `/?mode=rent` remain available to everyone.
- Expanded profiles with photo upload, headline, biography, website, languages, private contact preferences, housing goals, preferred areas, budget, bedrooms and target move date. Brokers/admins can also provide brokerage/company, license and region, service areas, specialties and experience. Credentials are self-reported, not verified.
- Admins can generate fictional profiles, use reserved `example.test` email addresses, and create user/broker accounts without inbox verification.
- Admin impersonation of users and brokers without their passwords, with an explicit banner, return-to-admin control, and audit records containing both the real admin and effective account.
- Account-backed favorites, saved searches and account deletion confirmed by a local password, fresh Entra authentication, or social sign-in plus a fresh email code.
- Durable demo contact/tour requests with idempotency keys; visible demo-only receipt; no false delivery or appointment confirmation.
- Signed-in listing reports and a protected broker inquiry/report workspace with audited status updates.
- Owner-controlled sale/rental publishing at `/post`, management at `/my-listings`, and editing at `/my-listings/<id>/edit`. Uploaded photos, description, highlights, costs and a manually selected map pin appear in discovery, maps, collections and property details. Withdrawing removes a posting from public discovery; republishing restores it.
- Participant-only conversations at `/messages` and `/messages/<id>`, started from a community property's poster card. Persistent replies, unread counts, read positions, paginated history and idempotent sending work across independent accounts. Active threads refresh every five seconds; inbox lists every ten seconds while visible. Existing conversations remain available after withdrawal.
- Responsive layouts, native modal dialogs, keyboard controls, reduced motion, explicit errors and missing/empty states.

## Admin and broker setup

The password bootstrap below is for **local accounts only**. In Entra mode, sign up with an unused email through the verified flow first, then an operator can grant the new account an application role as described below. Matching an admin email or returning an Entra `roles` claim never grants HomeAtlas administrator access.

There are **no default admin or broker credentials**. Copy `.env.example` to `.env.local`, set your own initial admin email and a unique password of 12 to 128 characters, and restart the server:

```dotenv
HOMEATLAS_ADMIN_EMAIL=admin@example.test
HOMEATLAS_ADMIN_PASSWORD=replace-with-your-own-unique-test-password
```

Sign in with those credentials and open **`/admin`**, or use the Admin navigation link. The initial account is created on first database access. Changing the environment password does not reset an existing account's password. Use an email not already registered with another role; bootstrap never promotes an existing user or broker.

In the admin screen, choose **Create account** and enter profile details, or choose **Generate fake profile**. Choose User or Broker. The optional login password can be left empty: a random, undisclosed password is stored, so no known password is needed or supplied for admin impersonation. No email is sent. Set a password only if you also want to sign into that account normally.

Choose **View as this account** to act as that user or broker. Their favorites, profile edits, properties, conversations, searches and inquiries belong to them, not the admin. Posting and message actions retain both identities in the audit trail without copying message bodies into it. **Return to admin** restores the original admin identity. Impersonation persists on refresh, is scoped to the current admin session, expires with that session, and is shared by tabs using the same session cookie. Other independently signed-in admin sessions are unaffected. Signing out while impersonating signs out the admin session completely.

Admin accounts cannot be impersonated or created through public/admin account-creation forms. Nested impersonation, admin management from an impersonated account, and account deletion during impersonation are rejected by the server. Identity changes reload the document to clear per-account client state.

Brokers and admins can open **`/workspace`**. Admins can create brokers in the admin screen; alternatively, set `HOMEATLAS_BROKER_EMAIL` and `HOMEATLAS_BROKER_PASSWORD` before starting the server. Legacy `HOMEATLAS_PARTNER_EMAIL`/`HOMEATLAS_PARTNER_PASSWORD` variables remain supported. Existing `consumer` accounts automatically migrate to `user`, and `partner` accounts to `broker`, preserving sessions, favorites and saved searches.

The broker workspace contains only sample-property requests submitted to this local server. It is intentionally a **single-organization demo**, not production multi-tenant routing. Community-property messages are separate: only their participants can access them, regardless of role. An admin must explicitly impersonate a participant to act as them; admin/broker status alone grants no access to another person's conversations or property editing.

## Importing Storia listings

Admins open **`/admin` → Import from storia.ro → Open browser control**. The app starts an ordinary installed **visible Chrome window**, opens Storia, then attaches locally for importing instead of launching the browser through Playwright. **The admin performs the search**, choosing location, property type and other filters on Storia itself. Return to the admin browser control, confirm authorization, and click **Import search results**. Automation imports that search's returned listings and follows its pagination; it never constructs or changes the search. There is no single-URL or preview form in this UI.

Chrome uses a dedicated persistent profile per application login: cookies and preferences survive closing and reopening the control within that login. Separate logins do not share profiles, even for the same admin account. Your personal browser profile is never reused. Profiles are stored outside `public` in `data\import-browser-profiles` (ignored by Git); protect this directory as browser session data. A new application login starts a separate profile. No User-Agent spoofing, automation-property patches or stealth plugins are applied. The local debugging connection is loopback-only, and its address is never returned to visitors.

Browser control belongs to the current authenticated admin login and is unavailable during impersonation. Keep one tab open; ambiguous tabs are rejected instead of guessed. The window opens **on the application server's desktop**, not on a remote visitor's computer. A graphical desktop/display and a single application process (or process affinity) are required. At most four visible browsers can be open per process, one per login. Idle browsers expire after 30 minutes; active imports may run for up to 12 hours. Browser windows are process-local, but run progress and review records are durable.

The importer reads the already-loaded search page, follows its public pagination links without changing the filters, and captures listings in the same browser tab. Storia imports up to **10,000 new properties per batch**, with no confirmation checkbox or per-property approval. Three listing-photo jobs run concurrently, each downloading up to three photos at a time; the fixed one-minute navigation delay is removed for Storia. Previously imported source IDs are skipped **before listing/photo downloads**, including renamed slugs, overlapping searches and withdrawn listings. A durable ledger and database lease prevent concurrent runs duplicating work. At the batch limit, **Continue with another 10,000** advances the cumulative target and resumes the saved queue/search position, repeatedly. Exhausted searches cannot continue. A block/challenge, download or transformation failure pauses the run without automatic retries. Pause/Stop drain in-flight jobs before releasing the worker. After restarting the app, reopen the browser and resume the saved run; a previous worker's lease can take ten minutes to expire. Legacy imobiliare endpoints retain their 500-property/sequential policy.

Both regular Storia result links and `/hpr/ro/oferta/` result links are recognized, with separate stable identity namespaces. A removed result returning HTTP 404/410 pauses explicitly at that URL instead of being silently omitted or counted as imported.

Storia properties publish automatically through import-specific validation, preserving photo ownership, transformation audits and source attribution. Missing addresses, postal codes, coordinates and required numerical details are stored as null and displayed as unknown, never invented; missing coordinates create no map pin, and missing photos create no replacement photo. Ordinary posting/editing validation stays strict. Descriptions are original factual summaries, not copied source marketing text. Imported photos have a **100 GB per-account allowance** (counting all owned image bytes); ordinary uploads retain their 100 MB check. On resume, previously transformed review drafts publish automatically, and failed photo jobs retry without double-counting listings. The batch limit is a maximum, not a promise that the source has that many available results.

The new workflow uses separate **`/api/admin/storia-imports`** browser, run, photo-upload and publication endpoints. Existing imobiliare.ro preview, saved-HTML, browser, run, photo-upload and publication **API contracts remain available** for compatibility; their old forms are no longer shown on Admin. Source IDs are namespaced by provider, while changed Storia URL slugs retain the same identity. The legacy individual URL API retains its serial 60-second interval and 15-minute block cooldown. Browser-based search imports use only rendered public pages, embedded factual listing data and public links, not direct private API requests.

On Windows the browser control defaults to installed **Google Chrome**; elsewhere it defaults to Chromium. The interactive browser is always visible; the separate legacy direct URL fallback keeps its previous defaults (Edge on Windows and headless Chromium elsewhere). Chrome and Edge both returned HTTP 403 in earlier automated-session checks; an ordinary window is **not a guaranteed solution to source access restrictions**. Provision Chromium with `npx playwright install --with-deps chromium`. The container includes Chromium and its system dependencies but no desktop. These server-only settings select the browser channel, control profile location, and the **direct URL fallback's** headless mode:

```dotenv
HOMEATLAS_IMPORT_BROWSER_CHANNEL=chrome
HOMEATLAS_IMPORT_BROWSER_HEADLESS=false
HOMEATLAS_IMPORT_BROWSER_PROFILE_DIR=data\import-browser-profiles
# Optional full path if Chrome is not installed in a standard location:
# HOMEATLAS_IMPORT_BROWSER_EXECUTABLE=C:\Program Files\Google\Chrome\Application\chrome.exe
```

Channels are `msedge`, `chrome`, or `chromium`; Edge/Chrome must be installed separately, and visible mode requires an interactive desktop/display. Storia's homepage, public search and individual listing loaded during discovery; this does not guarantee future access or successful large-batch imports. Earlier imobiliare.ro results returned HTTP 403. The importer reports blocks explicitly and does not bypass restrictions or challenges. Storia photo downloads remain bounded HTTPS requests to the verified `ireland.apollo.olxcdn.com/v1/files/` image paths; redirects are checked against the same allowlist. If photos fail, upload authorized copies through the incomplete property's review form.

**Every imported photo**, including copies uploaded through the import review form, is processed by the existing sibling **`..\imagetranform\transform.py`** tool with **yaw +15 degrees and pitch -4 degrees**. Only resulting transparent PNGs are stored; failed downloads or transformations never fall back to originals. The importer uses up to 12 images declared in the selected listing's public data, with an explicit warning when the source has more. It does not discover images hidden behind private source APIs.

Python with the tool's Pillow, NumPy and OpenCV dependencies must be available to the server process. To configure a different location or virtual environment, set:

```dotenv
HOMEATLAS_IMAGE_TRANSFORM_SCRIPT=C:\temp\projects\imagetranform\transform.py
HOMEATLAS_IMAGE_TRANSFORM_PYTHON=python
```

These settings are server-only. Other deployments, including containers, must provision Python and those dependencies and make the existing tool available at the configured path; it is not bundled into this application's container. A missing tool/dependency is an explicit import error. Images must be 2x2 pixels to 40 megapixels and up to 5 MB both before and after transformation. Standard per-account storage limits still apply. The actual transformer integration tests require this tool and Python setup.

## Profiles, photos and posting properties

Open `/profile` to edit your introduction, upload or replace a photo, and set private contact/housing preferences. Name, photo, introduction, website, languages and professional details appear with your postings. Email, phone, budget and housing preferences are not included in public listing data. Contact preferences are stored only; they do not enable outbound email/SMS or change search filters.

Use **Post a property** to choose sale or rental, complete the property facts, upload at least one photo and pin its location. No geocoding service is called: click the map, drag the pin, or enter latitude/longitude. The first photo is the cover; use **Make cover** to reorder. Publishing requires confirmation that you can post the property and use its images. The creator is always the effective authenticated account, never an owner supplied by the browser.

Images accept JPG, PNG and WebP up to 5 MB each, at most 12 per property, with a 100 MB total storage limit per account. Photo bytes are files outside `public/` in local mode, or private Azure Blob objects in AKS mode; the database stores only their IDs, owners, content types, relative paths/object keys, sizes and timestamps. Uploaded URLs remain `/api/media/<id>` in both modes: the app retrieves bytes server-side, without exposing Blob credentials or SAS URLs. Photo URLs are public, so upload only images intended for publication. Removing a photo from a profile or listing removes that reference; its image remains until account deletion or operator cleanup. Admin-created profiles receive an independent copy of the selected admin photo, so deleting one account cannot remove another account's photo.

The default root is `data\media`, configurable with `HOMEATLAS_MEDIA_DIR`:

```text
data\media\
  samples\                         shared illustrative sample photos
    photo-<source-id>.jpg
  <account-UUID>\
    <first-two-photo-ID-characters>\
      <photo-UUID>.jpg              or .png / .webp
```

Run `npm run photos:import-samples` on a fresh installation or copy the `samples` folder with your deployment. It validates downloaded JPEGs and reuses existing files. Old stored sample-photo references are accepted and resolved to the local sample endpoints; owner edits, sample provenance and illustrative-photo disclosures are preserved. There is no runtime external-image fallback.

On first database access, existing SQLite BLOB or PostgreSQL BYTEA uploads are exported to this tree, preserving IDs, URLs and ownership. Only after successful export does the database transaction remove the old `media` table. Stop the app and back up before upgrading; a missing/unwritable directory or conflicting photo file stops migration and preserves the original database bytes. Deleting the old SQLite table makes pages reusable but does not automatically shrink its database file; an operator can run SQLite `VACUUM` after a verified backup/export with the app stopped.

**Local runtime mode requires a persistent writable filesystem**, even with a cloud database. Mount a durable shared volume at `HOMEATLAS_MEDIA_DIR` for multiple local-mode instances; ephemeral disk is unsuitable. **AKS mode instead uses Azure Blob Storage**, so no photo volume is needed. Back up and restore the database **and photos together** with application writes stopped. Filesystem/Blob writes and database commits are not one atomic transaction: failed transactions can leave unreferenced images. Keep the app stopped while investigating failed migrations; identical images can be reused on retry, but do not blindly delete an entire account directory/container. Storage/quota errors are reported rather than hidden.

Unassigned sample properties retain their clearly labeled one-way demo inquiry/tour forms. An admin can associate the seeded inventory with an existing account using `POST /api/admin/sample-properties` with `{ "ownerId": "<account UUID>" }`. Assignment preserves the sample URLs, favorites and original photos; repeating it does not overwrite edits or publication status, and properties already owned by another account are not transferred. Assigned samples appear in the owner's **My properties**, expose **Edit posting** on their detail pages, and use private messaging. Their sample origin and illustrative original photos remain disclosed. Withdrawn or deleted samples do not reappear from the static inventory.

All account-owned postings use private messaging rather than sending contact details into the shared sample broker workspace. Owners can retain their sample's original photos or upload replacements; other accounts cannot reuse those photos for a new posting. No email, SMS, deposits, actual tour booking or rental applications are connected.

## Containers and AKS

`HOMEATLAS_RUNTIME=local|aks` selects the photo backend at startup. The default `local` preserves SQLite and file-backed photos, as well as the existing option to use a cloud database with local files. `aks` selects Azure Blob photos and requires an explicitly configured cloud database; it rejects SQLite rather than writing accounts onto disposable pod disk. Database selection remains `HOMEATLAS_STORAGE_PROVIDER`, and authentication selection remains `HOMEATLAS_AUTH_PROVIDER`. Both local and Entra authentication work in either runtime.

```dotenv
HOMEATLAS_RUNTIME=aks
HOMEATLAS_APP_URL=https://homeatlas.example.com
HOMEATLAS_STORAGE_PROVIDER=cosmos
HOMEATLAS_COSMOS_ENDPOINT=https://YOUR-COSMOS-ACCOUNT.documents.azure.com
HOMEATLAS_COSMOS_KEY=SUPPLY-THROUGH-A-SECRET
HOMEATLAS_COSMOS_DATABASE=homeatlas
HOMEATLAS_COSMOS_CONTAINER=records
HOMEATLAS_BLOB_ENDPOINT=https://YOUR-STORAGE-ACCOUNT.blob.core.windows.net
HOMEATLAS_BLOB_CONTAINER=photos
HOMEATLAS_AUTH_PROVIDER=local
```

Restart to change settings. Unknown/incomplete settings fail startup; failed Blob calls never fall back to local disk. `HOMEATLAS_MEDIA_DIR` is ignored for photo operations in AKS mode. Blob keys retain the existing `<account>/<prefix>/<photo>.<extension>` and `samples/<filename>` layout, and HTTP photo URLs/ownership rules do not change. Switching modes **does not copy data**.

### Image and local container

The multi-stage `Dockerfile` uses Node.js 24, a production-only Next.js standalone server, a non-root user, and a startup preflight before binding. Docker build context excludes `.env*` secrets, databases, photos and local build artifacts. Configuration is supplied at **container startup**, not baked into the image.

```powershell
docker build -t homeatlas:1 .
# For local mode, populate data\media\samples first; bind-mount your persistent data.
# Stop any other local preview using port 3000 before this command.
docker run --rm --name homeatlas-local -p 127.0.0.1:3000:3000 --mount "type=bind,source=$($PWD.Path)\data,target=/app/data" homeatlas:1
```

On Linux, the mounted local data directory must be writable by UID/GID 1000. The same image switches to AKS mode through runtime environment variables. It listens on `0.0.0.0:3000` inside the container; ordinary `npm start` still binds to loopback.

### AKS prerequisites and deployment

`deploy\aks` contains a Kustomize namespace, service account, ConfigMap, single-replica Deployment, ClusterIP Service and TLS Ingress template. These files **do not provision an AKS cluster, storage account, database, registry or paid resources**.

Before deployment, enable the AKS OIDC issuer and Microsoft Entra Workload ID. Create a user-assigned managed identity and federate it to `system:serviceaccount:homeatlas:homeatlas` with the cluster's issuer and audience `api://AzureADTokenExchange`. Pre-create a **private** Blob container, disable public access on the storage account, and grant the identity **Storage Blob Data Contributor** scoped to that container. The pod label and service-account client-ID annotation enable identity injection. The SDK uses `DefaultAzureCredential`; the manifest restricts it to `WorkloadIdentityCredential`. No Blob account key is used. This workload identity is independent of end-user Entra External ID authentication.

Pre-create the Cosmos resources using the settings above, or select a supported managed PostgreSQL provider. Cosmos still uses its existing account-key setting, supplied as a deployment Secret. Allow the pod's network access to the database, Blob endpoint and Microsoft identity endpoints. Attach ACR pull access to the AKS kubelet identity or configure an image pull secret.

Replace the image/registry, identity client ID, endpoints, ingress class, host and TLS secret in the templates. Use your cluster's supported ingress controller, configure **HTTPS-only access** and an upload body limit of at least 6 MB, and provision DNS/certificates separately. `HOMEATLAS_APP_URL`, ingress host and any Entra callback registration must describe the same public origin. Mutation-origin validation uses this configured HTTPS origin in AKS, not untrusted Host/forwarded headers, including with local authentication.

Create a protected `homeatlas-secrets` Secret in the `homeatlas` namespace containing `HOMEATLAS_COSMOS_KEY` (or `HOMEATLAS_DATABASE_URL` for PostgreSQL), optional local bootstrap settings, and optional Entra credentials. Use your organization's Secret/Key Vault process; do not commit secret values. For an operator-managed protected env file:

```powershell
kubectl apply -f deploy\aks\namespace.yaml
kubectl -n homeatlas create secret generic homeatlas-secrets --from-env-file="C:\secrets\homeatlas.env"
docker tag homeatlas:1 YOUR-REGISTRY.azurecr.io/homeatlas:1
docker push YOUR-REGISTRY.azurecr.io/homeatlas:1
# Complete any database/photo import BEFORE starting the target application.
kubectl apply -k deploy\aks
kubectl -n homeatlas rollout status deployment/homeatlas
```

The pod has a read-only root filesystem; only `/tmp` and the disposable Next image cache are writable. Application data resides in the cloud database and Blob container. `/api/health/live` checks the process independently of storage outages; `/api/health/ready` checks the database and private Blob container and returns 503 on failure. Readiness may initialize/upgrade the database and bootstrap configured accounts; it is not a read-only setup command. Probes do not establish write permissions or sample-photo presence: validate a real upload/read/delete and load sample photos before public use. The sample starts with one replica; shared database/Blob storage permits additional replicas, but this is not production load/HA validation.

### Moving existing photos

Stop application writes and keep a consistent database/photo backup. Run operator commands from a checkout with `npm ci`, your target `HOMEATLAS_RUNTIME=aks`/database/Blob/public-origin settings, and Azure credentials with Blob data permissions. Outside AKS, `az login` and `$env:AZURE_TOKEN_CREDENTIALS="AzureCliCredential"` allow the import through the SDK; in AKS use the projected workload identity.

If migrating SQLite into a **new** Cosmos/PostgreSQL target, the existing `storage:migrate -- --from <SQLite> --media-from <photo root>` command now writes uploaded photo bytes to Blob in AKS mode. Follow its empty-target and no-bootstrap rules below. If the database already lives in the cloud and only photos need moving:

```powershell
npm run photos:import-blob -- --from "C:\temp\projects\imobiliare\data\media"
```

This explicitly copies and byte-verifies local images, including samples, without changing the database or source files. It rejects symlinks, invalid images and differing destination objects. It is safe to resume an interrupted copy; identical immutable keys are reused. For a fresh site, `npm run photos:import-samples` uploads sample images to the selected backend. No runtime external-image fallback exists.

Only switch the deployed application after import succeeds. Azure soft delete/versioning/retention, coordinated restore, lifecycle cleanup and CDN invalidation remain operator configuration. Application deletion removes live objects and snapshots, not retained soft-deleted versions or backups.

References: [Blob upload SDK](https://learn.microsoft.com/en-us/azure/storage/blobs/storage-blob-upload-javascript), [AKS workload identity](https://learn.microsoft.com/en-us/azure/aks/workload-identity-deploy-cluster).

## Database persistence

By default, the database is created at `data\homeatlas.sqlite`, excluded from source control. Set `HOMEATLAS_DB` to change the local path. Existing SQLite databases upgrade automatically without replacing accounts, passwords, sessions or collections. Back up SQLite consistently, including its write-ahead log when applicable. Cloud storage is live persistence, not a backup or synchronization service: exactly one database is authoritative per deployment. There is no automated retention scheduler or separate field-level encryption.

Password-confirmed user account deletion also removes their uploads, property postings and conversations, including the other participant's access to those conversations. Reports and audit metadata remain for the operator. Admin/broker deletion still requires the operator, and deletion is unavailable during impersonation.

### Azure, Amazon AWS and Google Cloud

Select the provider through server-side deployment settings or `.env.local`, then restart. There is no storage selector in the admin UI. Use PostgreSQL 16 or newer, an empty dedicated database, and a database account with schema/table/index/sequence creation and normal data-access privileges. Provision the database in your own cloud account, enable the necessary private networking/firewall access from the application, and configure provider backups and at-rest encryption. This project does not create billable resources.

| `HOMEATLAS_STORAGE_PROVIDER` | Managed service | Example `HOMEATLAS_DATABASE_URL` |
| --- | --- | --- |
| `sqlite` | Local file (default) | Not used; `HOMEATLAS_DB` selects the file |
| `azure` | Azure Database for PostgreSQL Flexible Server | `postgresql://homeatlas_app:ENCODED_PASSWORD@YOUR-SERVER.postgres.database.azure.com:5432/homeatlas` |
| `aws` | Amazon RDS for PostgreSQL | `postgresql://homeatlas_app:ENCODED_PASSWORD@YOUR-ENDPOINT.rds.amazonaws.com:5432/homeatlas` |
| `gcp` | Google Cloud SQL for PostgreSQL, through its Auth Proxy | `postgresql://homeatlas_app:ENCODED_PASSWORD@127.0.0.1:5432/homeatlas` |

Keep the URL in deployment secrets, never `NEXT_PUBLIC_*` variables or source control. Percent-encode username/password characters such as `@`, `:`, `/` and `#`. Cloud connections never silently fall back to the local database. The existing HTTP APIs, accounts, ownership and participant-only messaging rules are unchanged.

For **Azure**, the default `HOMEATLAS_DATABASE_TRANSPORT=tls` verifies the server certificate and hostname using trusted roots. For **AWS**, use the same transport and set `HOMEATLAS_DATABASE_CA_FILE` to an absolute path to the appropriate RDS root CA PEM bundle from [AWS's official trust store](https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem). For a custom/private CA on either service, provide its trusted PEM bundle through that variable. Certificate verification cannot be disabled; connection URL query parameters such as `sslmode` are rejected so they cannot override these settings.

For **Google Cloud SQL**, run the official Cloud SQL Auth Proxy on the same host/network namespace as the application, authenticate it with an authorized workload identity or Application Default Credentials, and set `HOMEATLAS_DATABASE_TRANSPORT=gcp-proxy`. For example:

```powershell
cloud-sql-proxy.exe --address 127.0.0.1 --port 5432 PROJECT:REGION:INSTANCE
```

Only the local app-to-proxy connection is plaintext; the proxy authenticates and encrypts the upstream Cloud SQL connection. This opt-in transport is rejected for other providers and non-loopback hosts. Leave `HOMEATLAS_DATABASE_CA_FILE` empty for the proxy. Direct Google Cloud SQL connections may instead use `tls`, but require a configured server DNS identity and trusted CA that pass normal hostname verification; do not disable verification to work around an IP/certificate mismatch.

`HOMEATLAS_DATABASE_POOL_SIZE` defaults to 5 connections per application process (1-50 supported). Budget the total across all instances against the managed database's connection limit. Profiles, password hashes, sessions, favorites, searches, listings, photo metadata, conversations, read positions and audit records use the selected database. Photo bytes stay in the selected runtime's filesystem or Blob container, independent of the database provider. Unassigned fictional sample templates remain in source; their ownership/tombstone records persist in the database.

### Azure Cosmos DB for NoSQL

Set `HOMEATLAS_STORAGE_PROVIDER=cosmos` to select native documents instead of SQLite or PostgreSQL. Selection is cached on first storage access; restart to change it. Invalid configuration, failed connectivity and unfinished imports stop storage initialization; there is **no SQLite fallback**. The existing `azure` setting still means PostgreSQL, not Cosmos.

Pre-create a Cosmos DB **for NoSQL** account, database and container in your Azure subscription. To use the [lifetime free tier](https://learn.microsoft.com/en-us/azure/cosmos-db/free-tier), enable it when creating the account, use provisioned throughput (not serverless), and keep the account's combined resources within its 1,000 RU/s and 25 GB allowance. One account per subscription can receive that discount. The application does not provision resources or guarantee a zero bill.

Choose **Session consistency**, container partition key **`/partition`**, default automatic indexing, and **TTL on with no default expiry** (`defaultTtl: -1`). Startup verifies the partition key and TTL setting. Do not enable a positive default expiry: accounts, properties and messages must not expire. Sessions and rate-limit documents receive their own TTL; the application also checks expiry immediately rather than waiting for asynchronous TTL deletion.

```dotenv
HOMEATLAS_STORAGE_PROVIDER=cosmos
HOMEATLAS_COSMOS_ENDPOINT=https://YOUR-ACCOUNT.documents.azure.com
HOMEATLAS_COSMOS_KEY=YOUR-ACCOUNT-KEY
HOMEATLAS_COSMOS_DATABASE=homeatlas
HOMEATLAS_COSMOS_CONTAINER=records
```

Put the key in deployment secrets, not source control or `NEXT_PUBLIC_*`. Cosmos account-key authentication is currently supported; Cosmos managed identity is not yet connected. Use a persistent `HOMEATLAS_MEDIA_DIR` in local runtime, or the private Blob container in AKS runtime. For a fresh installation, run `npm run storage:check` to verify connectivity and bootstrap configured initial accounts. Do not run it before importing existing data.

The adapter stores separate JSON documents for the existing record types in one application partition, `homeatlas`. Normal account/property/conversation IDs remain UUIDs. Tiny native counter documents preserve existing **numeric message and audit IDs**; unique-key documents protect email addresses, message request IDs and conversation/inquiry deduplication. There is no arbitrary SQL translator or SQL `BEGIN`/`COMMIT` machinery in the Cosmos backend. Small, ETag-conditional native batches protect related writes, read positions, parent existence and photo quotas, retrying conflicts without silently swallowing service errors.

**First-version limits:** the single logical partition has a **20 GB ceiling**, independently of the free account's 25 GB storage allowance. General batches are limited to 100 operations and a conservative 1.8 MB serialized size; oversized operations fail without committing. Single-field bounded queries paginate at the service; multi-field sorting, inbox merging, inventory searches and some aggregates still load matching records into the application. This is a small-site design, not a horizontally partitioned or production-load-tested search system. Monitor RU usage, throttling and storage before growing the inventory or message history.

Account deletion does not put an entire history into one huge batch. It first disables the account and retains a durable cleanup marker, then removes messages, conversations, owned records and photo files in bounded batches. The email remains reserved until cleanup completes; sample tombstones, reports, audit records and other accounts survive. The API reports success only after cleanup. If a service/storage failure interrupts deletion, the account remains disabled and the next startup or `storage:check` resumes cleanup using the selected photo backend. This is recoverable multi-step cleanup, **not an all-or-nothing SQL transaction**.

Authentication is selected separately from persistence. Local authentication and its existing HTTP contracts remain available; Entra uses the same database-backed application sessions with additional hosted-flow endpoints. Sessions, rate limits and short-lived Entra authorization requests use item-level TTL in Cosmos.

## Authentication selection and verified Entra signup

`HOMEATLAS_AUTH_PROVIDER=local` is the default and preserves the existing email/password form, password-confirmed deletion and admin/broker bootstrap. **Local signup still does not verify email or offer password recovery.** Set `HOMEATLAS_AUTH_PROVIDER=entra` to replace that form with Microsoft-hosted signup/sign-in. Provider selection is cached at Node server startup: restart after changing it. Incomplete or invalid Entra configuration fails startup, without a local-login fallback. Either option works with SQLite, Cosmos or PostgreSQL.

Configure an **Entra External ID external/customer tenant**, not a workforce tenant or Azure AD B2C:

1. Register a confidential **Web** application in that external tenant. Add the exact redirect URI `https://YOUR-SITE/api/auth/entra/callback` (HTTP `localhost`/`127.0.0.1` is allowed only for development). Create a client secret and supply its **value**, not its ID, as a deployment secret.
2. Create and attach a signup/sign-in user flow with **Email with password** or **Email one-time passcode**. Keep this application **email-account-only**: do not enable social or federated identity providers in this first implementation. Collect display name and configure the `email` ID-token claim. Also ensure ID tokens include [`auth_time`](https://learn.microsoft.com/en-us/entra/identity-platform/optional-claims-reference), adding that optional ID-token claim where needed for fresh-authenticated deletion. The app requests `openid profile email` and requires a real `email` claim; `preferred_username` is not a substitute.
3. Copy the exact `issuer` from that tenant's OpenID Connect discovery metadata. It must be an HTTPS `*.ciamlogin.com` issuer with `/TENANT-UUID/v2.0`, with no trailing slash. Do not substitute a tenant-name authority alias, `common`, a workforce endpoint or a B2C endpoint.
4. Set these server-only variables, restart, and test a real fresh signup before deployment:

```dotenv
HOMEATLAS_AUTH_PROVIDER=entra
HOMEATLAS_ENTRA_ISSUER=https://TENANT-ID.ciamlogin.com/TENANT-ID/v2.0
HOMEATLAS_ENTRA_CLIENT_ID=APPLICATION-UUID
HOMEATLAS_ENTRA_CLIENT_SECRET=CLIENT-SECRET-VALUE
HOMEATLAS_APP_URL=https://YOUR-SITE
HOMEATLAS_ENTRA_EMAIL_FLOW=email-password
# Or email-otp, matching the attached user flow.
```

Microsoft's [email-account signup methods](https://learn.microsoft.com/en-us/entra/external-id/customers/concept-authentication-methods-customers) verify the new signup email using an emailed code **before account creation**. HomeAtlas creates its account only after the validated authorization-code callback. It checks signed RS256 ID tokens/JWKS, issuer, audience, nonce and PKCE, and uses a ten-minute single-use state request bound to the browser and its previous application-session cookie.

**Verification depends on the attached tenant flow.** Entra normally omits `email_verified`; the app trusts the configured email-only verification flow, requires an email, and rejects an explicitly false verification claim. `HOMEATLAS_ENTRA_EMAIL_FLOW` declares the required setup; it does not provision or inspect tenant policy. Social/federated email claims are not covered by this guarantee. Confirm that a fresh signup cannot finish without the email code, that the email claim is returned, and that the exact production callback works. No live tenant or email-delivery test is included.

**Accounts remain separate, with no email reuse or automatic linking.** An email already registered to a local or different Entra identity is rejected. Existing IDs, passwords, roles and profiles are not reassigned based on an email match. External accounts are identified by issuer plus subject and start with the `user` role; changed emails require operator intervention. A provider switch rejects sessions from the inactive provider but preserves those accounts. Switching back does not migrate or synchronize identities.

For an Entra admin/broker, first complete verified signup using an unused email. Then an operator can find its HomeAtlas UUID in the selected database and run:

```powershell
npm run auth:set-role -- --user HOMEATLAS-USER-UUID --role admin
# Roles: user, broker, admin
```

Supply the deployment's database/photo variables in the operator shell; this CLI does not automatically load `.env.local`. It accepts only an existing verified external account (Entra or social), updates the application role with an audit, and refuses local accounts. Entra token role claims and local bootstrap-email settings never grant external privileges. Admin-created fictional profiles remain local, unverified accounts; impersonation is still available to an authenticated application admin.

HomeAtlas logout removes its own session, **not Microsoft's browser session**; new login requests ask Microsoft for fresh authentication. Password management/recovery for email-password accounts is configured in the hosted Microsoft flow, not implemented by HomeAtlas. Regular-user deletion requires explicit permanent-deletion confirmation plus fresh authentication for the same Entra subject (`max_age=0` and a fresh signed `auth_time`). Verify that the actual tenant returns a fresh timestamp on reauthentication; a missing/stale timestamp fails closed. It deletes HomeAtlas data, not the external directory identity. Admin/broker deletion still requires the operator; impersonation never permits deletion.

Entra uses the configured `HOMEATLAS_APP_URL` as the trusted mutation and callback origin, suitable for an HTTPS reverse proxy. Do not put credentials in `NEXT_PUBLIC_*`. Only the provider name is exposed by `GET /api/auth/config`; existing local login and password-deletion request/response contracts are unchanged.

## Direct Google, Apple and Facebook sign-in

Set `HOMEATLAS_SOCIAL_PROVIDERS` to a comma-separated subset of `google,apple,facebook` and restart. Empty disables all social options and preserves the existing behavior. These providers work with **either** `HOMEATLAS_AUTH_PROVIDER=local` or `entra`, on SQLite, PostgreSQL or Cosmos, in local or AKS runtime. Do not add federated providers to the Entra email-only flow: direct social sign-in is a separate integration.

Configure `HOMEATLAS_APP_URL` as the trusted root HTTPS public origin. Google/Facebook can use HTTP `localhost` or `127.0.0.1` during development; Apple requires a public HTTPS domain. Register the exact enabled callbacks:

| Provider | Web registration and credentials | Redirect URI |
| --- | --- | --- |
| Google | Google Cloud OAuth consent screen and **Web application** OAuth client; `HOMEATLAS_GOOGLE_CLIENT_ID`, `HOMEATLAS_GOOGLE_CLIENT_SECRET`. Enable test users or publish the consent screen as required. | `<origin>/api/auth/social/google/callback` |
| Apple | Apple Developer account, Sign in with Apple-enabled primary App ID and configured **Services ID**; `HOMEATLAS_APPLE_CLIENT_ID` is the Services ID. Register its domain/return URL, and set `HOMEATLAS_APPLE_TEAM_ID`, `HOMEATLAS_APPLE_KEY_ID`, `HOMEATLAS_APPLE_PRIVATE_KEY` from the `.p8` P-256 signing key. | `<origin>/api/auth/social/apple/callback` |
| Facebook | Meta developer app with Facebook Login for websites; valid OAuth redirect, app ID/secret in `HOMEATLAS_FACEBOOK_CLIENT_ID`, `HOMEATLAS_FACEBOOK_CLIENT_SECRET`, and a supported pinned `HOMEATLAS_FACEBOOK_API_VERSION` such as `v27.0`. Configure privacy policy and user-data deletion **instructions URL** (`<origin>/privacy`); complete Meta's live-mode requirements. This app does not implement a Meta deletion-callback endpoint. | `<origin>/api/auth/social/facebook/callback` |

Google uses authorization code, PKCE, state, nonce and signed RS256 ID tokens. Apple uses its supported `email` scope, nonce, state, an ES256 developer-signed client-secret JWT, and signed RS256 ID tokens; its cross-site form POST is browser-bound and bridged to a same-site GET before checking the application session. Facebook codes are exchanged server-side, tokens are checked against the app and user, and profile requests use `appsecret_proof`. Provider passwords, access tokens and refresh tokens are not retained by HomeAtlas.

**Verified email is mandatory.** A signed Google/Apple `email_verified=true` (boolean or the documented string) satisfies verification. Otherwise, including all Facebook logins, the user completes `/auth-verify` with an application-delivered email code. If the provider omits email, the user supplies one and proves ownership. No external account or new session is created before verification. Accounts remain separate, with globally unique emails and no automatic linking, role promotion or silent email changes. Provider roles are ignored. Disabling a social provider or changing its client ID invalidates that provider's sessions.

### Configure authentication email delivery

All enabled social deployments require transactional SMTP, including Google/Apple: **social account deletion always requires a fresh emailed code**. Supply these settings as deployment secrets, not `NEXT_PUBLIC_*`:

```dotenv
HOMEATLAS_SOCIAL_PROVIDERS=google,apple,facebook
HOMEATLAS_SMTP_HOST=smtp.example.com
HOMEATLAS_SMTP_PORT=587
HOMEATLAS_SMTP_USER=SUPPLY-SMTP-USERNAME
HOMEATLAS_SMTP_PASSWORD=SUPPLY-SMTP-PASSWORD
HOMEATLAS_SMTP_FROM=verified-sender@example.com
```

Port 587 requires STARTTLS; 465 uses implicit TLS. TLS 1.2+ and certificate validation are mandatory; plaintext port 25 is rejected. Use a verified sender and the provider's SPF/DKIM/domain setup. **Azure Communication Services Email SMTP** is an Azure-compatible option: provision an Email Communication Services domain, link it to a Communication Services resource, configure an Entra application/role and SMTP username, then use `smtp.azurecomm.net`, port 587, that SMTP username, its Entra client-secret **value** as password, and the verified MailFrom address. This service has usage charges, not a promised free tier. Any compatible transactional SMTP provider can be substituted.

For Apple private-relay addresses, register your sending domain/email source with Apple and configure its required domain authentication; otherwise deletion emails may not reach relay users. Test delivery to an actual relay address. An SMTP acceptance response does not prove inbox delivery; send failures are explicit and do not leave a usable code.

Codes expire with their ten-minute pending request, are hashed with the browser's random secret, and are single-use. Limits: five guesses total, three sends per request, one-minute resend interval, and five sends per email per hour, plus shared-IP start/send limits. Resending does not reset guesses. Requests bind the identity, provider, email and previous application session; changing sessions/tabs invalidates stale flows. Short-lived requests/counters reuse the existing database schema/TTL and work across replicas.

Regular users choose **Delete account** in `/saved`, confirm permanent deletion, sign in with their actual social provider, and verify a fresh code to the account's verified email. Provider sign-in alone never deletes data. Deletion/role changes/impersonation are checked again before cleanup. This removes HomeAtlas data, not the external provider account or provider's browser session/authorization grant. Use provider settings to revoke the app grant separately. Admin/broker removal remains an operator operation.

For AKS, add non-secret enabled-provider/client-ID/Graph-version/SMTP-host/port settings to your ConfigMap and put Google/Facebook client secrets, the Apple PEM key and SMTP credentials in `homeatlas-secrets`. The existing Deployment consumes both with `envFrom`; no pod disk or new database tables are required. Keep `<origin>`, ingress TLS host and all callback registrations aligned. Allow outbound HTTPS to provider token/JWKS/Graph endpoints and TCP 587 or 465 to SMTP; permit Apple's browser form callback through ingress. After changing configuration or secrets, restart pods. Startup rejects incomplete enabled-provider settings, but deliberately does not make external network calls.

New endpoints are under `/api/auth/social` (`config`, `session`, `start`, provider `callback`, `pending`, `send-code`, `verify-code`). The existing `/api/auth/config`, `/api/me`, local login and local password-deletion contracts remain unchanged.

References: [Google OIDC](https://developers.google.com/identity/openid-connect/openid-connect), [Apple web setup](https://developer.apple.com/documentation/signinwithapple/configuring-your-environment-for-sign-in-with-apple), [Apple private relay](https://developer.apple.com/documentation/signinwithapple/communicating-using-the-private-email-relay-service), [Facebook server login](https://developers.facebook.com/documentation/facebook-login/guides/advanced/manual-flow), [ACS SMTP authentication](https://learn.microsoft.com/en-us/azure/communication-services/quickstarts/email/send-email-smtp/smtp-authentication), [ACS SMTP sending](https://learn.microsoft.com/en-us/azure/communication-services/quickstarts/email/send-email-smtp/send-email-smtp).

### Moving existing SQLite data to Cosmos

Stop the application, back up SQLite and its photo tree, and keep the source unchanged until verification finishes. Use a **fresh empty container** with the settings above; do not start the app or run `storage:check` against it before importing. Configure the Cosmos variables in the operator shell, then:

```powershell
$env:HOMEATLAS_STORAGE_PROVIDER = "cosmos"
$env:HOMEATLAS_COSMOS_ENDPOINT = "https://YOUR-ACCOUNT.documents.azure.com"
$env:HOMEATLAS_COSMOS_KEY = "YOUR-ACCOUNT-KEY" # Supply securely in a real deployment.
$env:HOMEATLAS_MEDIA_DIR = "C:\mounted-photos\homeatlas"
npm run storage:migrate -- --from "C:\temp\projects\imobiliare\data\homeatlas.sqlite" --media-from "C:\temp\projects\imobiliare\data\media"
npm run photos:import-samples
npm run storage:check
```

The importer takes a read-only SQLite snapshot, validates rows, foreign keys and source photos before writing, rejects a nonempty target, and marks the destination unpublished while importing. It preserves IDs, password hashes, profiles, photo bytes/paths, sessions, ownership, collections, sample tombstones, messages/read positions and audits. Legacy SQLite photo BLOBs are also accepted. It imports bounded native operations, advances message/audit counters, compares every imported record and count with the snapshot, and only then publishes the completed import.

There is **no whole-import rollback or automatic resume**: a later outage can leave a partial destination and copied photo files. The durable incomplete marker prevents application startup against that destination. Investigate the failure and retry into a fresh empty container; do not remove the marker to bypass verification. The source database and files are never edited or deleted. Switching settings never automatically migrates or synchronizes data. Returning to the original SQLite configuration is safe only before accepting new Cosmos writes; later rollback requires a reviewed data transfer.

### Moving existing SQLite data to PostgreSQL

Run operator commands from a checkout with `npm ci` including development dependencies. Stop the application first and keep a consistent backup of the SQLite source. Do **not** start the app against the cloud target, or run `storage:check`, before importing: initial account bootstrap would make the target nonempty.

Set the target configuration in the operator shell (these examples are placeholders, not actual credentials):

```powershell
$env:HOMEATLAS_STORAGE_PROVIDER = "azure" # Or aws or gcp
$env:HOMEATLAS_DATABASE_URL = "postgresql://homeatlas_app:ENCODED_PASSWORD@YOUR-SERVER.postgres.database.azure.com:5432/homeatlas"
$env:HOMEATLAS_DATABASE_TRANSPORT = "tls" # gcp-proxy only for a local Cloud SQL Auth Proxy
# For RDS/custom CA:
# $env:HOMEATLAS_DATABASE_CA_FILE = "C:\certificates\rds-global-bundle.pem"
$env:HOMEATLAS_MEDIA_DIR = "C:\mounted-photos\homeatlas"
npm run storage:migrate -- --from "C:\temp\projects\imobiliare\data\homeatlas.sqlite" --media-from "C:\temp\projects\imobiliare\data\media"
npm run photos:import-samples
npm run storage:check
```

Migration initializes the target schema **without** bootstrapping accounts, takes a consistent read-only source snapshot, rejects any nonempty application table, and imports in one transaction with target-table locks. It preserves IDs, salted password hashes, profiles, uploaded image bytes, sessions/impersonation, active/withdrawn postings, sample ownership markers, favorites, searches, inquiries, reports, rate limits, conversations, messages/read positions and audits. Both legacy database photo bytes and file-backed sources are supported: uploaded images are copied to `HOMEATLAS_MEDIA_DIR` in local runtime or Blob in AKS runtime, while metadata goes into PostgreSQL. `--media-from` selects the source photo root (default: `media` beside the source SQLite file); always specify it for a custom source layout. Shared samples are populated separately by the import command above. Message/audit sequences are advanced past imported IDs. Missing or corrupt source files abort migration. Failures roll back the imported rows, but may leave unreferenced destination files; the source database and files are never edited or removed. It does not merge databases or overwrite conflicting destination files. A successful import cannot be repeated against the populated target.

Only after success, persist the same settings in the application deployment and restart it. For a fresh installation with no data to import, skip migration and use `npm run storage:check` to initialize the schema and bootstrap configured initial accounts. This command is **not read-only**. The site remains on its current SQLite file until you explicitly configure a cloud provider; changing provider settings does not automatically copy data. No actual cloud deployment or cloud credentials are included here.

## Validation

```powershell
npm run lint
npm run typecheck
npm test
npm run build
npx playwright install chromium
npm run test:e2e
npm run test:e2e:postgres
```

Browser tests start and stop their own server on port 3100 using a separate generated database, isolated photo directory and randomly generated admin/broker passwords. They cover map anchoring across zoom levels, filters, URL persistence, mobile reflow, accounts/favorites, saved searches, deletion, durable inquiry retries, origin checks, invalid tour dates, role restrictions, fictional profiles, impersonation, audits and broker updates. Additional journeys cover personal homes for users and brokers, newest-message ordering and unread updates, dashboard replies/editing and account isolation, empty/error states, photo settings, richer profiles, property publishing/editing/withdrawal, all-role posting, public/private data separation, two-account replies, participant isolation, idempotent messages and deletion cascades. Unit tests cover migrations, validation, photo ownership, conversation pagination and read positions. Generated browser-test databases remain under ignored `data\` paths.

The PostgreSQL browser command runs the same journeys through the production `pg` adapter against an isolated local PGlite engine over TCP. PGlite has a single backend and its connection multiplexer has concurrency limitations, so this harness uses a one-connection application pool; production pooling is unchanged. SQL integration tests cover migration comparisons, nonempty-target protection, transaction rollback, audit writes, message retries, sequence continuity and TLS fail-closed behavior. These tests do not prove real managed-PostgreSQL connectivity or multi-connection production concurrency. Test services stop automatically.

Cosmos tests use an explicit in-memory transport with native document queries, ETags and atomic batches. They cover configuration/no fallback, uniqueness, guarded conflicts, batch rollback/limits, expiry, message deduplication/read positions, quota races, recoverable large-account deletion, SQLite imports and existing HTTP response contracts. They do **not** establish live Azure connectivity, RU consumption, throttling behavior or service-side TTL scheduling.

Entra tests exercise the real OIDC client with generated RSA-signed tokens and synthetic discovery/token/JWKS responses on SQLite and Cosmos, covering replay, PKCE/state/nonce, invalid signatures/claims, email collisions, provider-bound sessions, role preservation, pending favorites and fresh-authenticated deletion. The role CLI is exercised against an isolated SQLite fixture. Browser tests simulate the hosted navigation and configuration failures; the existing full local-auth journeys run against SQLite and PostgreSQL. These are not live Azure tenant, email-delivery or production-network tests.

Blob tests use the real Azure SDK pipeline with a synthetic HTTP transport and the native Cosmos test transport. They cover immutable concurrent writes, checksums, bounded downloads, metadata/ownership, copies and deletion, missing-object versus service errors, SQLite-to-Cosmos/Blob imports, sample routes, trusted HTTPS ingress origins and readiness/liveness. They do not prove live workload federation, RBAC, Azure connectivity or Linux image execution; test those in the target deployment.

Direct social tests exercise generated Google/Apple signed tokens with the real OIDC/JWKS validation, Apple ES256 client-secret signing and form-post bridge, Facebook app/user-token checks, single-use email codes, SMTP failure/rejection, attempt/resend limits, identity/email conflicts, provider disabling, roles/impersonation and fresh-code deletion on SQLite and Cosmos. Browser tests simulate provider navigation, delivery failures, verification and selection of the current session's deletion provider on SQLite and PostgreSQL. Provider registration, actual consent/login and inbox/Apple-relay delivery still require live acceptance testing with your credentials.

## Deliberate production gaps

This is a functioning local demo, **not fulfillment of every production BRD acceptance gate**.

- Sample inventory and facts are fictional; community postings and images are supplied by account holders and are unverified. No licensed MLS/RESO feeds are connected. Illustrative Unsplash photos do not depict the demo addresses. No Zillow content was scraped.
- No marketing, alerts, SMS or local-account verification/recovery service. Transactional email codes for enabled social authentication require the SMTP setup above. Entra email verification and hosted account recovery require the tenant setup above. Real tour scheduling, applications, payments, valuations, sponsored ranking and demographic filters are not connected.
- Saved searches persist filters but do not subscribe users to email alerts.
- SQLite, Cosmos DB or managed PostgreSQL stores accounts, community properties, photo metadata and conversations alongside the static sample inventory. Local-runtime photos require a durable volume; AKS-runtime photos use Azure Blob. Coordinated backups, managed high availability, PostGIS, operational recovery and data-retention processes remain deployment work.
- Blob workload identity is supported; Cosmos managed identity, end-user MFA policy, real broker verification and tenant-scoped routing, feed provenance/revocation, durable external delivery, CDN/media removal and operational alerting remain production integrations.
- OpenFreeMap's public service offers no SLA; retain required on-map attribution. Location suggestions are local, not the public Nominatim API.
- Automated tests do not establish WCAG AA conformance, penetration-test clearance, legal compliance or production load/recovery targets. Those gates still need evidence.

Outside AKS, local-auth mutation requests' `Origin` must match their `Host` and protocol; Entra or enabled social auth uses the configured `HOMEATLAS_APP_URL`. In AKS, every authentication mode requires that configured public HTTPS origin. Apple's form-post callback is the only cross-site mutation exception and requires its browser-bound, single-use state; do not disable normal origin checks.
