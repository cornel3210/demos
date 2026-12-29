import { chromium } from 'playwright'
import {readFileSync} from 'node:fs'
const read=name=>readFileSync('content/'+name,'utf8').trim()
const pkg=JSON.parse(read('package.json'))
const escape=s=>s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
const code=s=>`<pre>${escape(s)}</pre>`
const table=rows=>`<table>${rows.map(([a,b])=>`<tr><th>${a}</th><td>${b}</td></tr>`).join('')}</table>`
const note=(title,text)=>`<aside><b>${title}</b> ${text}</aside>`
const pages=[]
const page=(section,title,lead,html)=>pages.push({section,title,lead,html})
page('Overview','User content management','How to integrate @site-kit/content into another Node.js application.',`
<div class="flow"><b>Your application</b> &nbsp;→&nbsp; <b>openSite()</b> &nbsp;→&nbsp; <b>SQLite or PostgreSQL + images</b></div>
<p>Use this library when your application needs private profiles, public posts, one image per post and private replies. You can build a job board, lending library or classifieds site without installing Motorlane or its identity service.</p>
<h2>Where the boundary sits</h2>
${table([
['Your application','Authenticates users, supplies stable account IDs, renders forms, serves HTTP requests and enforces its own policies.'],
['The package','Validates configured fields, stores profiles and posts, processes images, checks post ownership and restricts conversations to their participants.'],
['Your infrastructure','Provides persistent storage, service credentials, network access, backups and monitoring.']
])}
<h2>Find a task</h2><nav></nav>
${note('First integration?','Start with the in-memory example on page 3. Use a new database when you switch to persistent storage. No credentials are needed for the example.')}
`)
page('Get started','Install the standalone package','Use Node.js 24 or newer and ES modules. The package is private; install it from source or a local archive, not from the public npm registry.',`
<h2>1 &nbsp; Prepare the archive</h2>
<p>From the source project, open PowerShell. The first command enters the package directory. The example creates no persistent records.</p>
${code(String.raw`Set-Location .\content
npm install
npm test
npm run example
npm pack`)}
<p>For version ${pkg.version}, npm creates <code>site-kit-content-${pkg.version}.tgz</code>. Copy it to the new project, for example into a folder named <code>vendor</code>.</p>
<h2>2 &nbsp; Install in the host app</h2>
${code(String.raw`# From the new application directory
npm install .\vendor\site-kit-content-1.0.0.tgz
npm ls @site-kit/content`)}
<p>Keep the archive available to CI at the path recorded in the host lockfile. For local development, install the linked directory instead: <code>npm install C:\\path\\to\\content</code>. Install dependencies inside that linked directory first.</p>
<h2>3 &nbsp; Import from server code</h2>
${code(`import { openSite } from '@site-kit/content'`)}
<p>Use an <code>.mjs</code> file or set <code>"type": "module"</code> in the host package. The package uses Node SQLite, sharp, pg, the Azure Blob SDK and the AWS S3 SDK. Install on the target platform so sharp gets the right native binary.</p>
${note('Use the public entry point.','The original repository’s content/index.js is a Motorlane compatibility shim. Do not copy that file, import package internals or ship server credentials to a browser.')}
`)
page('Get started','Run a complete example','Save this as demo.mjs in the new project and run node demo.mjs. It uses the packaged library configuration and an isolated in-memory database.',`
${code(`import { openSite } from '@site-kit/content'
import config from '@site-kit/content/examples/library.json'
  with { type: 'json' }

const site = await openSite({
  ...config, storage: { provider: 'local', file: ':memory:' }
}, { env: {} })

try {
  await site.createProfile('reader:1', {
    name: 'Lee', fields: { branch: 'Central' }
  })
  await site.createProfile('reader:2', { name: 'Sam' })
  const { id } = await site.publish('reader:1', 'book', {
    fields: { title: 'Persuasion', author: 'Jane Austen' }
  })
  const { thread } = await site.messages.send('reader:2', {
    posting: id, text: 'May I borrow this book?'
  })
  await site.messages.send('reader:1', {
    thread, text: 'Yes, meet at the library.'
  })
  console.log(await site.postings('book'))
  console.log(await site.messages.conversation(
    'reader:2', thread, true
  ))
} finally {
  await site.close()
}`)}
<h2>What success looks like</h2>
<p>The first log contains one book. The second shows an open thread with two messages: Sam’s question has <code>mine: true</code> and Lee’s reply has <code>mine: false</code>. Neither record exposes the private branch field.</p>
${note('In a real server','Open the site once at startup, create each profile only once and call close() after draining requests at shutdown. The example discards everything on exit.')}
`)
page('Configuration','Describe your site in JSON','Start with one of these complete files. Each uses a separate SQLite database and can be copied to content.json in the host project.',`
<h2>Community library &nbsp; / &nbsp; examples/library.json</h2>
${code(read('examples/library.json'))}
<h2>Job board &nbsp; / &nbsp; examples/jobs.json</h2>
${code(read('examples/jobs.json'))}
<p>In the library, a book and a request have different forms. In the job board, profile email is required and private; the vacancy’s title and work arrangement are public. Neither site needs a car schema or a seller section.</p>
${note('Choose a stable site ID.','The first open binds the database or schema to this site. A second site ID is rejected. Do not point the standalone package at Motorlane’s existing database.')}
`)
page('Configuration','Build forms and validate fields','Call site.schema() to get an independent copy of enabled field definitions. It is synchronous; the storage and messaging operations are asynchronous.',`
${code(`const { profile, postings } = site.schema()
for (const f of postings.book) {
  console.log(f.key, f.label, f.type, f.required, f.options)
}`)}
<h2>Schema rules</h2>
${table([
['site, type, key','Use 1–64 characters. Start with an ASCII letter, then use letters, digits, underscore or hyphen. Avoid Object.prototype names such as constructor. Keys must be unique within each field array.'],
['profile','Optional field array; defaults to empty. Display name is a separate top-level property, not a field.'],
['postings','Object keyed by type. Supply at least one type and at least one enabled field in each. No special prefix is required.'],
['label','Optional, defaults to the key. Trimmed to a nonempty string of at most 100 characters.'],
['required / enabled','Boolean flags default to false / true. Missing, null or empty values fail required fields. Whitespace-only strings fail text validation.']
])}
<h2>Accepted values</h2>
${table([
['text','Default. Trimmed string, 1–250 characters. Long-form article bodies are not supported.'],
['number','Finite integer or decimal, including negatives. Plain numeric strings are converted to numbers. No currency, range or rounding rules are applied.'],
['email','Basic address syntax check, not proof of ownership. Use the host identity provider for verification.'],
['select','Supply 1–100 distinct, trimmed strings in options. Values must match an option exactly, including case.']
])}
${note('Updates replace enabled values.','Unknown input keys are ignored. Omitted optional values are cleared. Keep a field defined with enabled:false to hide it and retain its stored value through edits. Removing the key does not provide that guarantee.')}
`)
page('Application integration','Startup and account mapping','Read configuration at startup. Use one long-lived instance for a given store and keep the account mapping on the server.',`
${code(`import { openSite } from '@site-kit/content'
const site = await openSite(
  new URL('./content.json', import.meta.url),
  { photoUrl: id => '/covers/' + id }
)`)}
${table([
['openSite(source, options)','Accepts a JSON file path, file URL or parsed configuration object. Without source, reads process.env.CONTENT_CONFIG or content.json relative to the working directory.'],
['options.env','Replaces the environment used to resolve storage settings. Defaults to process.env. It does not select the default source path. Supply an explicit source for isolated tests.'],
['options.photoUrl','Synchronous function that formats an image reference from a numeric posting ID. Without it, photo is the ID or null. It does not register an HTTP route.'],
['site.close()','Await after stopping new requests and allowing in-flight work to finish. Closes the SQLite handle or PostgreSQL pool. Restart to load changed settings.']
])}
<h2>Use a verified identity</h2>
<p>Authenticate the request in your host app. Use the stable, immutable identity subject from the verified session. With several issuers, encode issuer and subject together to avoid collisions:</p>
${code(`// principal comes from the host's verified session middleware.
const key = JSON.stringify([principal.issuer, principal.sub])`)}
<p>Supply a case-sensitive string, 1–512 characters, without leading or trailing whitespace. Keep this format stable across releases. Avoid email addresses or display names that can change or be reassigned.</p>
${note('This is not a login service.','A subject is a lookup key, not proof of identity. Never accept a caller-supplied subject or owner ID as authorization. The package does not issue sessions, verify tokens or manage passwords.')}
`)
page('API reference','Profiles and account removal','A profile belongs to one host subject. Its numeric local ID identifies the owner of public postings; private profile fields do not appear on them.',`
<h2>Create once during onboarding</h2>
${code(`const { id } = await site.createProfile(key, {
  name: 'Lee',
  fields: { branch: 'East', contact: 'lee@example.org' }
})`)}
<p>Use a trimmed display name of 1–60 characters. It is shown to conversation participants. The optional <code>fields</code> object defaults to <code>{}</code> and must satisfy the configured profile schema. Creating a duplicate subject fails rather than overwriting an existing profile.</p>
<h2>Read and replace private values</h2>
${code(`const current = await site.getProfile(key)
// { id, name, fields: { branch: 'East', contact: ... } }
await site.updateProfile(key, {
  name: current.name,
  fields: { ...current.fields, branch: 'Central' }
})`)}
<p>Merge the current fields when changing only one value. Otherwise omitted optional fields are cleared. Validate host-specific rules before saving. The package supplies no version token for concurrent edits.</p>
<h2>Remove an account</h2>
${code(`// Only after confirming the authenticated user's intent:
await site.erase(key)`)}
<p>Erasure deletes the member mapping, profile, owned postings and conversations involving the account, including the other participants’ copies of those threads. Cloud images are queued for deletion. The operation does not remove a sign-in account from the host identity service.</p>
${note('Coordinate both systems.','Stop new writes for the account, record the deletion request, erase content and complete identity deletion. Handle partial failure in the host. There is no cross-service transaction or built-in undo.')}
`)
page('API reference','Publish, list and close posts','Any configured type can use this workflow. Examples use the book type from library.json and the verified subject key from page 6.',`
<h2>Create and list</h2>
${code(`const { id } = await site.publish(key, 'book', {
  fields: { title: 'Persuasion', author: 'Jane Austen' }
})
const books = await site.postings('book')
// [{ id, owner, type: 'book', fields, photo }]`)}
<p>Omit <code>id</code> for creation. A post is public immediately. Lists return all active records of one type in descending ID order. Only enabled fields are projected. The owner is a local number, not the authentication subject.</p>
<h2>Edit an active post</h2>
${code(`await site.publish(key, 'book', {
  id,
  fields: {
    title: 'Persuasion', author: 'Jane Austen', year: 1817
  }
})`)}
<p>Pass a positive safe integer ID and the same type. Only the owner may edit. Updates replace enabled fields. Omit <code>photo</code> to retain the current image. Creation and editing both return <code>{id}</code>.</p>
<h2>Choose the appropriate end state</h2>
${table([
['Close','<code>await site.retire(key, "book", id)</code><br>Removes it from active results. History remains readable, new replies stop and only the owner can fetch the photo.'],
['Delete','<code>await site.retire(key, "book", id, true)</code><br>Deletes the record and its conversations. A closed post can also be deleted. Use a boolean, not the string “true”.']
])}
${note('Plan the host experience.','Keep IDs you need later. There is no public method for listing closed posts, reopening them, returning a single post by ID, searching, sorting or paging results. Implement these requirements separately if needed.')}
`)
page('API reference','Store and serve an image','Each posting supports one optional photo. The package processes the bytes; the application owns the HTTP endpoint and its access policy.',`
<h2>Attach an image on creation or edit</h2>
${code(`import { readFile } from 'node:fs/promises'
const bytes = await readFile('cover.png')
const photo = 'data:image/png;base64,' + bytes.toString('base64')
await site.publish(key, 'book', {
  id, photo, fields: { title: 'Persuasion', author: 'Jane Austen' }
})`)}
<p>Use a base64 data URL with <code>image/jpeg</code>, <code>image/png</code> or <code>image/webp</code>. The decoded file is limited to 8 MiB and 50 megapixels. Allow for base64 expansion in request limits. Images are rotated according to metadata, fitted inside 1600 × 1200 without enlarging, then encoded as JPEG.</p>
<h2>Serve the reference from page 6</h2>
<p>Express 5 example. Optional host middleware sets <code>req.contentKey</code> to the verified subject of a provisioned user, or leaves it undefined for guests.</p>
${code(`app.get('/covers/:id', async (req, res) => {
  const id = Number(req.params.id)
  if (!Number.isSafeInteger(id) || id < 1) return res.sendStatus(400)
  const jpeg = await site.photo(id, req.contentKey)
  if (!jpeg) return res.sendStatus(404)
  res.set('Cache-Control', 'private, no-store')
  res.type('image/jpeg').send(jpeg)
})`)}
<p><code>photo(id, subject?)</code> returns a Buffer or undefined. Guests can fetch active photos; an authenticated owner can also fetch closed ones. If supplied, the subject must map to an existing account.</p>
${note('Keep object storage private.','Do not expose credentials or raw bucket URLs. A new upload replaces the previous image. There is no separate photo-only removal method, gallery or profile-avatar API.')}
`)
page('API reference','Private conversations','The module creates one conversation per interested user and posting. The posting determines the recipient. There is no arbitrary recipient parameter.',`
${code(`// Both subjects must already have profiles.
const { thread } = await site.messages.send('reader:2', {
  posting: id, text: 'Could we meet on Friday?'
})
const inbox = await site.messages.inbox('reader:1')
const history = await site.messages.conversation(
  'reader:1', thread, true
)
await site.messages.send('reader:1', {
  thread, text: 'Friday works for me.'
})`)}
<h2>Calls and return values</h2>
${table([
['send(subject, input)','Provide exactly one integer posting or thread ID, plus text. Returns {thread}. Text is trimmed, plain, and 1–2,000 characters long. Reusing a posting appends to the existing thread.'],
['inbox(subject)','Returns threads ordered by the latest message ID, newest first. Each includes id, posting, title, closed, name (other participant) and unread (count).'],
['conversation(subject, thread, markRead)','Returns {closed, messages} in ascending message order. Each message has id, body, sent (ISO timestamp) and mine (boolean). The optional third argument defaults to false.']
])}
<h2>Reading and privacy</h2>
<p>Use <code>true</code> when the recipient opens the conversation, not when merely previewing the inbox. This marks received messages through the latest one returned. The title comes from the enabled title field, then the first populated enabled value, then the type name.</p>
<p>Owners cannot initiate a conversation with themselves. Only participants can view or reply. Closing a post prevents further replies; deleting it removes the thread. Deleting a participant removes their conversations.</p>
${note('Host responsibilities','Render text safely. Add polling or real-time refresh, notifications, abuse controls and moderation policies in the host. The library does not send email, push alerts or live events.')}
`)
page('Application integration','Connect HTTP endpoints','These are example host routes, not endpoints supplied by the package. Use Express 5 or adapt the same calls to your server framework.',`
<p>Assume <code>app</code> and <code>site</code> already exist. The host’s <code>requireMember</code> middleware must reject unauthenticated requests and set <code>req.contentKey</code> from the verified session. Apply origin or CSRF checks for cookie-authenticated writes.</p>
${code(`import express from 'express'
const json = express.json({ limit: '12mb' })

app.get('/books', async (req, res) => {
  res.json(await site.postings('book'))
})
app.post('/books', requireMember, json, async (req, res) => {
  const { fields, photo } = req.body
  const result = await site.publish(req.contentKey, 'book', {
    fields, photo
  })
  res.status(201).json(result)
})
app.get('/me', requireMember, async (req, res) => {
  res.set('Cache-Control', 'no-store')
  res.json(await site.getProfile(req.contentKey))
})
app.get('/me/inbox', requireMember, async (req, res) => {
  res.set('Cache-Control', 'no-store')
  res.json(await site.messages.inbox(req.contentKey))
})`)}
<h2>Handle failures at the app boundary</h2>
<p>Check JSON shape and types before calling the library. Parse numeric route IDs and reject invalid values. Use separate create and edit handlers so a client cannot turn a create into an update by supplying an ID. Limit message and profile bodies more tightly than photo uploads.</p>
<p>Library validation and many access failures carry <code>status: 400</code>. Return a consistent user-facing message. Translate errors in the host; some shared validation messages are Romanian. Do not expose SQL, storage errors or request secrets. Return 401 for missing authentication in your middleware.</p>
`)
page('Storage','Choose the storage backend','Set storage.provider in your site JSON. The CONTENT_STORAGE environment variable overrides the provider at startup, not the rest of the storage object.',`
${table([
['local','SQLite records and JPEG bytes in one file. No cloud account required.'],
['supabase','Supabase PostgreSQL for records and Supabase Storage for photos.'],
['azure','Azure Database for PostgreSQL and Azure Blob Storage.'],
['amazon','PostgreSQL such as Amazon RDS and Amazon S3. S3 holds photos, not relational records.']
])}
<h2>Replace only the storage section</h2>
<p>Choose one of the following objects from <code>examples/providers.json</code>. This file is a menu of options, not a complete site configuration.</p>
${code(read('examples/providers.json'))}
<h2>Local PowerShell startup</h2>
${code(String.raw`$env:CONTENT_CONFIG = '.\content.json'
$env:CONTENT_STORAGE = 'local'
node .\server.mjs`)}
<p>Here <code>server.mjs</code> is your app and calls <code>openSite()</code>. Set <code>storage.file</code> to a writable location. Relative paths use the working directory, not the JSON file’s folder. Missing parent folders are created. Use <code>:memory:</code> only for temporary data. The standalone API ignores Motorlane’s <code>DB_FILE</code> setting.</p>
${note('Do not switch a live site by flag alone.','There is no automatic migration, cloud-to-local fallback, SQLite + S3 mode or object-only database. Keep separate files or schemas and private media locations for each deployment.')}
`)
page('Storage','Provision cloud resources','All three cloud options require a PostgreSQL database and a private object store. Provision them before the app starts. Use the host’s secret manager for credentials.',`
<h2>1 &nbsp; PostgreSQL</h2>
<p>Use the provider-specific database variable on the next page. Supply a direct or session-mode URL, with credentials URL-encoded and no query string. Both <code>postgres:</code> and <code>postgresql:</code> schemes are accepted.</p>
${code('postgresql://USER:PASSWORD@HOST:5432/DATABASE')}
<p>TLS certificate verification is mandatory. Set <code>CONTENT_CA_FILE</code> to a readable PEM CA bundle if the default trust store is insufficient. Do not append <code>?sslmode=...</code>. The pool uses a 10-second connection timeout.</p>
<h2>2 &nbsp; Dedicated schema</h2>
<p>Choose <code>storage.schema</code> explicitly or use <code>site_content</code>. Start with a lowercase letter; use lowercase letters, digits and underscores, up to 63 characters. The role must be able to create or use the schema, create tables and indexes, use sequences and read/write records.</p>
<p>Every connection sets its search path. Avoid transaction-only pooling that discards session settings. Keep the schema out of public data APIs. Do not mix it with your host application’s user tables.</p>
<h2>3 &nbsp; Private image storage</h2>
<p>Set <code>CONTENT_BUCKET</code> to a pre-existing bucket or container, not a URL. Use 3–63 lowercase letters, digits, dots or hyphens with alphanumeric ends, subject to stricter provider rules. Grant the server read, write and delete access to the <code>postings/</code> prefix.</p>
${note('Test an actual upload.','Startup checks do not prove object-store permissions. Upload, view, replace and delete a disposable photo. Confirm that an anonymous direct object URL is denied and your app route works.')}
`)
page('Storage','Provider settings','Pick one block, not all three. The examples assume the cloud schema is set in JSON and secrets have already been injected into the server environment.',`
<h2>Supabase</h2>
${code(`$env:CONTENT_STORAGE = 'supabase'
$env:CONTENT_BUCKET = 'library-photos'
$env:SUPABASE_STORAGE_URL = 'https://PROJECT_REF.supabase.co'
# Inject SUPABASE_DATABASE_URL and SUPABASE_STORAGE_KEY`)}
<p>Use the HTTPS project origin only, with no trailing slash or path. Use a server-only storage secret or service-role key. A browser publishable key is not the storage credential. Choosing Supabase storage does not configure Supabase Auth or email delivery.</p>
<h2>Microsoft Azure</h2>
${code(`$env:CONTENT_STORAGE = 'azure'
$env:CONTENT_BUCKET = 'library-photos'
# Inject AZURE_DATABASE_URL
# Inject AZURE_STORAGE_CONNECTION_STRING`)}
<p>Use the Azure PostgreSQL server URL and a Blob Storage connection string. The bucket variable is the private container name. The current adapter uses a connection string, not a managed-identity parameter.</p>
<h2>Amazon Web Services</h2>
${code(`$env:CONTENT_STORAGE = 'amazon'
$env:CONTENT_BUCKET = 'your-unique-library-photos'
$env:AWS_REGION = 'eu-central-1'
# Inject AMAZON_DATABASE_URL; attach an IAM role for S3`)}
<p>Use the bucket’s actual region. The S3 client uses the AWS SDK default credential chain, such as a workload role or configured local profile. Passing an isolated <code>options.env</code> object does not override the SDK’s normal credential resolution.</p>
${note('Start the host in the same environment.','PowerShell assignments affect the current process and its children. Configure the equivalent values in your service manager for persistent deployments. Never commit populated credentials to JSON.')}
`)
page('Operations','Maintain and move a site','Treat the site identifier, authentication subjects, relational database and image objects as one deployment. Keep a copy of the matching JSON configuration.',`
<h2>What to back up</h2>
${table([
['SQLite','Take a consistent SQLite backup or stop writes and close the app before copying the database. Photos are in the database. Keep it outside the web root.'],
['PostgreSQL','Back up the dedicated schema, including sequences, site binding, subject mappings, messages and image keys. Back up the private objects at a matching point in time.'],
['Host application','Preserve identity-provider settings, subject construction, configuration and package lockfile. Restore credentials through secret management, not source files.']
])}
<h2>Migration sequence</h2>
<p><b>1. Rehearse.</b> Restore a backup into an isolated environment. Compare record counts, a known profile, sample conversations and image retrieval. Do not connect a test restore to a production bucket: startup can retry old image deletions.</p>
<p><b>2. Quiesce writes.</b> Drain traffic and close the site. Take a final backup. Preserve local owner IDs, foreign keys, subjects, sequence positions and object references. Keep the original store intact.</p>
<p><b>3. Transfer.</b> Use database and object-store tooling. Cross-engine moves require a custom conversion, including SQLite blobs versus cloud object references. The package does not supply an export/import command.</p>
<p><b>4. Cut over.</b> Set the destination variables, restart and run the checks on page 16 before admitting writes. Roll back to the previous configuration if verification fails. Reconcile any new writes before a later rollback.</p>
${note('Cloud cleanup is deferred.','New photo objects use postings/UUID.jpg. Replacements and deletions queue old keys. Startup and later cleanup passes attempt up to 100 pending entries at a time. Monitor “Content image removal pending”; there is no periodic cleanup worker.')}
`)
page('Operations','Verify and troubleshoot','Use two ordinary test accounts and an unrelated third account. Run the same checks against the real deployment after each provider or schema change.',`
<h2>Acceptance checks</h2>
<p><b>01 &nbsp; Profiles.</b> Create A and B, reject duplicate A, update an optional field, restart and read it back. Verify private fields do not appear in public results.</p>
<p><b>02 &nbsp; Posts.</b> Publish as A with a photo. Verify required fields, numeric conversion, invalid select rejection and photo retrieval. Confirm B cannot edit or delete A’s post.</p>
<p><b>03 &nbsp; Messages.</b> Contact A as B. Check unread count, open with markRead, reply and deny the third account. Close the post and confirm history remains readable while replies and guest photo access stop.</p>
<p><b>04 &nbsp; Cleanup.</b> Delete the test post. Verify the thread disappears and cloud cleanup succeeds. Test account erasure only on disposable records.</p>
<h2>Common symptoms</h2>
${table([
['Cannot import','Confirm Node 24+, ESM and npm ls @site-kit/content. Reinstall from the archive on the deployment platform if sharp cannot load.'],
['Wrong site / store','Check the working directory, file, schema, site ID and environment overrides. Use a fresh destination for a new app. Do not bypass the site binding.'],
['Unknown account','Check profile provisioning and the exact verified subject, including case and issuer. Do not silently create another identity.'],
['Missing fields','Check enabled flags, type keys, required fields and replacement semantics. Restart after JSON changes.'],
['Cloud startup fails','Check the chosen provider, required variables, DNS, TLS CA, URL format, session pooling and schema privileges.'],
['Images unavailable','Check post status, owner mapping, photoUrl route, bucket, region, credentials, MIME type and body size.']
])}
${note('Scope of the bundled tests','npm test inside the package checks standalone workflows and rejects incomplete cloud configurations. It does not certify live cloud connectivity or provider permissions.')}
`)
const num=n=>String(n).padStart(2,'0')
const nav=pages.slice(1).map(({title},i)=>`<a href="#p${i+2}"><b>${num(i+2)}</b> ${title}</a>`).join('')
const html=`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>User content management | Reusing @site-kit/content</title><style>
@page{size:A4;margin:0}*{box-sizing:border-box}
body{margin:0;color:#20374a;font:11pt/1.49 "Segoe UI",Arial,sans-serif;-webkit-print-color-adjust:exact}
section{height:296.8mm;width:210mm;position:relative;padding:14mm 17mm;break-after:page}
section:last-child{break-after:auto}
header,footer{display:flex;justify-content:space-between;align-items:center;font-size:9pt;font-weight:650;color:#106860;letter-spacing:.7px}
header{border-top:5px solid #147b70;padding-top:10px}
footer{position:absolute;left:17mm;right:17mm;bottom:10mm;border-top:1px solid #bfd5d6;padding-top:9px}
a{text-decoration:none;color:#0b635e}
h1{font-size:24pt;line-height:1.13;letter-spacing:-.65px;margin:21px 0 9px;color:#0b2941}
h2{font-size:1.16em;line-height:1.25;color:#086558;margin:1.05em 0 .4em}
.lead{font-size:1.09em;color:#47647a;margin:0 0 1.05em}
p{margin:.68em 0}
table{border-collapse:collapse;width:100%;font-size:.96em;line-height:1.4}
td,th{padding:.55em .7em;border-bottom:1px solid #cddddd;text-align:left;vertical-align:top;overflow-wrap:anywhere}
th{background:#edf6f5;width:26%;color:#164e52}
code,pre{font: .91em/1.38 Consolas,"Courier New",monospace}
code{background:#edf4f6;overflow-wrap:anywhere;color:#144d5f}
pre{background:#102e44;color:#f5fcfd;padding:.86em 1em;border-radius:6px;white-space:pre-wrap;overflow-wrap:anywhere;margin:.8em 0;font-size:.88em}
aside,.flow{margin-top:1em;padding:.84em 1em;color:#114f4c;border-left:4px solid #109282;background:#e6f5f1;font-size:.96em}
.flow{text-align:center;background:#102e44;color:white;padding:1.1em}
nav{display:grid;grid-template-columns:1fr 1fr;grid-auto-flow:column;grid-template-rows:repeat(8,auto);gap:0 18px}
nav a{padding:6px 0;border-bottom:1px solid #d5e5e7;font-size:.92em}
nav b{display:inline-block;width:24px;color:#54768b}
</style></head><body>${pages.map((p,i)=>`<section id="p${i+1}"><header><span>USER CONTENT MANAGEMENT</span><span>${num(i+1)} &nbsp; / &nbsp; ${p.section.toUpperCase()}</span></header>
<main><h1>${p.title}</h1><p class="lead">${p.lead}</p>${p.html.replace('<nav></nav>',`<nav>${nav}</nav>`)}</main>
<footer><a href="#p1">@site-kit/content &nbsp; v${pkg.version} &nbsp; / &nbsp; Contents</a><span>${num(i+1)} &nbsp; / &nbsp; ${pages.length}</span></footer></section>`).join('')}</body></html>`
const browser=await chromium.launch({channel:'chrome'})
try {
 const p=await browser.newPage()
 await p.route('https://guide.invalid/**',route=>route.fulfill({contentType:'text/html; charset=utf-8',body:html.replaceAll('&nbsp;',' ')}))
 await p.goto('https://guide.invalid/')
 await p.emulateMedia({media:'print'})
 const report=await p.evaluate(async()=>{
  await document.fonts.ready
  return [...document.querySelectorAll('section')].map(s=>{
   const main=s.querySelector('main')
   const gap=()=>s.querySelector('footer').getBoundingClientRect().top-main.getBoundingClientRect().bottom
   let fs=15.4
   main.style.fontSize=fs+'px'
   while(gap()<21 && fs>12.5)main.style.fontSize=(fs-=.15)+'px'
   return [s.id,fs.toFixed(1),Math.floor(gap()),main.scrollWidth-main.clientWidth]
  })
 })
 console.log(report)
 if(report.some(r=>r[2]<15||r[3]>1))throw Error('Layout overflow')
 await p.pdf({path:'user_content_management.pdf',preferCSSPageSize:true,printBackground:true,tagged:true,outline:true})
}finally{await browser.close()}
