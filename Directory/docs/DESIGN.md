# Design Plan

## Architecture
```
Browser ──HTTP──> web (server.js, Node 24)  ──unix socket──> identityhub (accounts, passkeys, MFA, review)
                    │  content lib (SQLite/Postgres + object store)
                    └─ app.sqlite (accounts: uid→role, identity cursor)
```
Two containers. `web` mounts the identity socket read-only; only it can talk to IdentityHub. Browsers never supply site binding, role or user ID.

## Modules
| File | Responsibility |
| --- | --- |
| `identityhub/` | Unchanged supplied service. |
| `content/` | Upgraded content library: postings, profiles, photos, messages, **discussion**. |
| `members.js` | `app.sqlite`: `accounts(uid, role, name, blocked)`, identity sync cursor. |
| `integration.js` | IdentityHub client wrapper: `info`, `sync` loop, `request` (account vs check ops). |
| `directory.js` | Domain rules: registration validation, role enforcement, browse/search, discussion and messaging actions, identity event handlers. |
| `server.js` | HTTP: static assets, `/api/*`, `/photo/:id`, social callback, security headers. |
| `public/` | Vanilla JS SPA: browse, business page, owner dashboard, messages, auth/security/operator UI. |

## Identity flow
1. `email` → code by mail → `options(join)` → WebAuthn → `finish` → activation code.
2. `activate` → handwritten challenge → `register` {name, profile:{role}, document, selfie}.
3. Operator reviews → `approved` event → `sync` creates content profile (`hub:<uid>`) and `accounts` row with role.
4. Login: `options(login)` → WebAuthn → `finish` (+ `factor` if MFA). Session cookie is forwarded from the hub.
5. Events `block/release/terminate/erase` are applied idempotently (content and member DBs are separate).

## Request pipeline
- Reads: hub `check/state` (resolves session, guest allowed) → handler.
- Writes: Origin check → hub `check/<action>` (auth, rate limit, repeat detection, 428 step-up) → local account must exist and not be blocked → role check → content call.
- Hub actions: `publish, retire, post, reply, unpost, message` with limits in `ACTION_LIMITS`.

## Data model (content library)
`users, profiles, members(subject, blocked), postings(kind='business'), threads, messages, discussion(id, posting, author, parent, kind, rating, body, posted), retired_media`.
`discussion.kind`: `question | review | reply`. Replies have `parent` (cascade delete). Unique review enforced transactionally.

## API (JSON)
GET `/api/state`, `/api/browse?q&category&city&sort&page`, `/api/business/:id`; GET `/photo/:id`.
POST `/api/{publish,retire,post,reply,unpost,message,inbox,thread,mine}` plus identity actions (`email, options, finish, register, factor, mfa, recovery, devices, revoke, export, erase, admin, review, decision, block, release, terminate, logout, social`).

## Authorization matrix
| Action | Guest | User | Owner | Operator |
| --- | --- | --- | --- | --- |
| Read | ✓ | ✓ | ✓ | ✓ |
| Post question/review | – | ✓ | ✓ (not own) | – |
| Reply | – | own entries | on own business and own entries | – |
| Publish/retire listing | – | – | own | – |
| Message | – | ✓ | ✓ | – |
| Delete entry | – | own | own | any |
| Review signups, block | – | – | – | ✓ |

## Upgrade summary to content library
Added `discussion.js`, `posting()`, `mine()`, `setBlocked()`, `ownerName`/`rating`/`reviews`/`closed` on listings, `longtext` fields, English errors. Existing method signatures unchanged.

## Deployment
`compose.yaml`: `web` (port 127.0.0.1:3000) and `identityhub`, volumes `directory-data`, `identity-data`, shared socket volume. `compose.dev.yaml` adds a local TLS mail sink. Config via `.env`.

## Testing
- Content tests (node:test, in-memory SQLite): discussion rules, ownership, blocking, erasure, messaging.
- Directory tests: role enforcement, registration validation, identity event idempotency, browse filters.
- Server test with a fake hub client: guest 401, origin checks, role gating.
- Docker smoke test: build, health, operator enrollment, signup with mail sink.

## Implementation order
content lib → members/directory/integration → server → UI → Docker/compose → tests → README.
