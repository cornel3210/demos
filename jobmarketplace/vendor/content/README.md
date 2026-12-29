# @site-kit/content

A server-side Node.js library for private profiles, typed public postings, JPEG
images and private conversations about a posting. It does not run an HTTP
server or authenticate users. Bring your own sessions, routes and UI. No
Motorlane, IdentityHub, Express, browser or geographic data is required.

## Try it

Use Node.js 24 or newer and ES modules. From this directory:

```powershell
npm install
npm run example
npm test
```

The [example](examples/run.js) runs a library exchange in memory, with no
credentials, disk database or external calls. The package is private; to use
it in another project, run `npm pack` here and install the resulting archive
in that project:

```powershell
npm install C:\path\to\site-kit-content-1.0.0.tgz
```

The package entry is `@site-kit/content`, not the repository's `index.js`
compatibility shim. For local development, `npm install C:\path\to\content`
links the directory instead. Install dependencies in the linked directory first.

## Connect a site

Copy [library.json](examples/library.json) or [jobs.json](examples/jobs.json)
into the host application as `content.json`. Open one instance at startup.
This first-run example assumes an empty library store:

```js
import { openSite } from '@site-kit/content'

const content = await openSite(new URL('./content.json', import.meta.url), {
  photoUrl: id => `/covers/${id}`
})
try {
  // Run once per new account, not on every login.
  await content.createProfile('account:7', {name:'Lee', fields:{branch:'East'}})
  await content.createProfile('account:8', {name:'Sam'})
  const {id} = await content.publish('account:7', 'book', {
    fields:{title:'Persuasion', author:'Jane Austen', year:1817}
  })
  const {thread} = await content.messages.send('account:8', {
    posting:id, text:'Is this available?'
  })
  await content.messages.send('account:7', {thread, text:'Yes!'})
  console.log(await content.messages.inbox('account:8'))
} finally {
  await content.close() // In a web server, close at shutdown instead.
}
```

Use the **authenticated principal's stable subject string** as the first
argument of private methods. Never trust an account ID submitted by the
browser. For multiple identity providers, namespace subjects by issuer.
Subjects are case-sensitive, nonempty strings up to 512 characters without
surrounding whitespace. They are not returned in public listings. The numeric
`owner` is the local profile ID, not an authentication credential.

### API

All operations below except `schema()` are asynchronous. Input validation
errors have `status: 400`. Translate errors in the host UI, and don't send
database or cloud errors to clients.

| Operation | Behavior |
| --- | --- |
| `schema()` | Copy of the enabled profile and posting field definitions, for building forms. |
| `createProfile(subject, {name, fields})` | Creates a unique account mapping and returns `{id}`. Display names are 1–60 characters and visible to conversation participants. |
| `getProfile(subject)` / `updateProfile(subject, {name, fields})` | Read `{id, name, fields}` or replace the display name and enabled private fields. |
| `publish(subject, type, {fields, photo?, id?})` | Create or edit an active posting and return `{id}`. Only its owner may edit. Omit `photo` on edit to retain it. |
| `postings(type)` | Active public records, newest first: `{id, owner, type, fields, photo}`. `photo` is null, a photo ID, or the result of `photoUrl(id)`. |
| `photo(id, subject?)` | JPEG `Buffer` or `undefined`. Closed posts are owner-only. Implement the image route in the host; `photoUrl` only formats a reference. |
| `retire(subject, type, id, remove = false)` | Close the posting, or pass `true` to delete it and its conversations. Owner only. |
| `messages.send(subject, {posting, text})` | Start or reuse a thread with the posting owner. Returns `{thread}`. Use `{thread, text}` to reply. Plain text, 1–2,000 characters. |
| `messages.inbox(subject)` | Participant-only threads with posting ID, title, other display name, unread count and closed state. |
| `messages.conversation(subject, thread, markRead = false)` | Returns `{closed, messages}`. Each message has `id`, `body`, `sent` and `mine`. Closed conversations stay readable but accept no replies. |
| `erase(subject)` | Permanently remove the profile, its postings, and conversations involving this account. Host identity deletion is separate. |
| `close()` | Release SQLite or the PostgreSQL connection pool after requests finish. |

Photo input is a base64 data URL for JPEG, PNG or WebP, up to 8 MiB decoded
and 50 megapixels. Images are oriented and resized to fit 1600 × 1200.
Serve results as `image/jpeg` with private caching rules. Escape user-provided
text when rendering HTML.

## Configuration

`openSite()` reads `CONTENT_CONFIG` or `content.json` in the working directory.
Alternatively pass a file path, `URL`, or parsed object. Relative SQLite paths
are relative to the process working directory. Restart to reload configuration.

```json
{
  "site": "neighborhood",
  "storage": {"provider":"local", "file":"data/neighborhood.sqlite"},
  "profile": [{"key":"phone", "label":"Private number"}],
  "postings": {
    "offer": [
      {"key":"title", "required":true},
      {"key":"price", "type":"number"},
      {"key":"condition", "type":"select", "options":["New","Used"]}
    ]
  }
}
```

- `site`, posting types and field keys start with a letter, followed by letters,
  digits, `_` or `-` (64 characters maximum). Use stable unique keys within
  each field array. No predefined posting types or profile fields are required.
- Fields accept `label`, `type` (`text` by default, `email`, `number`, or
  `select`), `required` (default false), and `enabled` (default true).
  Selects require 1–100 distinct options. Text values are trimmed and limited
  to 250 characters; decimal numbers are returned as numbers.
- Enabled posting fields are public. Keep personal data in `profile`. Unknown
  input fields are ignored. Edits replace enabled values; disabled fields stay
  stored but hidden. Keep the field definition with `enabled:false` to retain
  hidden data on edits. Conversation titles use `title`, then the first
  populated enabled field, then the type.

## Storage

Replace `storage` with one object from [providers.json](examples/providers.json).
`CONTENT_STORAGE` overrides only the provider. `openSite(config, {env})` can
supply a separate settings object instead of `process.env`; AWS also uses
the SDK's standard credential chain. Never put credentials in JSON.

| Provider | Database | Private images |
| --- | --- | --- |
| `local` | `storage.file` (SQLite); `:memory:` for tests | SQLite blobs |
| `supabase` | `SUPABASE_DATABASE_URL` | `CONTENT_BUCKET`, `SUPABASE_STORAGE_URL` (HTTPS project origin, no trailing slash), `SUPABASE_STORAGE_KEY` (server-only secret or service role) |
| `azure` | `AZURE_DATABASE_URL` (Azure Database for PostgreSQL) | `CONTENT_BUCKET` (container), `AZURE_STORAGE_CONNECTION_STRING` |
| `amazon` | `AMAZON_DATABASE_URL` (RDS PostgreSQL) | `CONTENT_BUCKET` (S3), `AWS_REGION`, IAM role or SDK credentials |

Use a **dedicated SQLite file or PostgreSQL schema per site**. The first
open pins the store to `site`; a different site is rejected. This is not a
shared-tenant database. Changing providers does not migrate data or images.
For PostgreSQL, use a direct or session-mode URL without query parameters,
verified TLS (`CONTENT_CA_FILE` for a custom PEM bundle), and a role allowed
to create/use the schema. `storage.schema` defaults to `site_content`; use
lowercase letters, digits and underscores, starting with a letter. Keep the
schema outside public APIs. Provision a private bucket with read, write and
delete access. Failed object deletions are queued for later cleanup.
