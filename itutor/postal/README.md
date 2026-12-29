# Shared Postal mail service

This directory is a standalone Docker Compose project. Deploy **one copy per mail host**, not one per website. It uses Postal 3.5.0 (web, SMTP and worker), MariaDB 11.4 and HAProxy for HTTPS and implicit TLS submission. Postal handles STARTTLS itself on the inbound listener. `migrate` initializes or updates the databases and exits successfully. No RabbitMQ or host Ruby installation is needed.

| Traffic | Local test | Production |
|---|---|---|
| Admin dashboard and HTTP API | `https://localhost:8443` | `https://mail.example.org` |
| Website to Postal, authenticated SMTPS | `127.0.0.1:2465` | `mail.example.org:465` |
| Other mail servers to Postal, SMTP with STARTTLS | `127.0.0.1:2525` | `mail.example.org:25` |
| Postal to recipient MX | Use Development mode; no external delivery | Outbound TCP 25 |

Postal routes incoming messages to another mailbox, SMTP server or application. **It is not an IMAP/POP mailbox or a webmail client.** Use an existing inbox for human replies. Website sign-ins and Postal administrator accounts are independent.

## 1. Local trial (Windows, Docker Desktop in Linux container mode)

From the Tutorly root in PowerShell, use Docker Engine 25+ with Compose 2.24+:

```powershell
Set-Location .\postal
# Only once, on a fresh copy. Skip if runtime already exists.
docker run --rm --user 0 --entrypoint ruby -v "${PWD}:/setup" ghcr.io/postalserver/postal:3.5.0 /setup/setup.rb localhost
docker compose up -d --wait --wait-timeout 180
docker compose exec web postal make-user
```

Enter your administrator details at the interactive prompt. There is no default password. Visit `https://localhost:8443/login`. Local setup creates a self-signed 30-day certificate. For a certificate-checked probe use `curl.exe --cacert .\runtime\config\smtp.cert https://localhost:8443/login`. Do not disable certificate verification in website code. All three bindings default to loopback.

With Tutorly's Node dependencies installed (`npm ci` in the parent directory), run `node .\smoke.mjs` here. This creates a non-admin local fixture, an isolated Development server, an `.invalid` test domain and a Hold route. It submits through port 2465, sends a simulated reply through 2525, checks both Held records in Postal and removes its temporary credential. It refuses production configuration. The fixture and held messages remain for inspection. Development mode intentionally does not deliver to real inboxes.

To test Tutorly locally, use a **separate Development server** with a domain you own and verify. Use `smtps://tutorly:ENCODED_KEY@127.0.0.1:2465`, set `MAIL_FROM` to that domain, and set `$env:NODE_EXTRA_CA_CERTS = (Resolve-Path .\runtime\config\smtp.cert).Path` before starting Node in the parent directory. Inspect held messages in Postal rather than waiting for an inbox. Containers cannot use the host's `127.0.0.1`; use the production DNS hostname and trusted certificate for containerized sites.

## 2. Production installation

Use a **fresh directory and volume**, not a promoted trial. Copy only the tracked files in `postal` to a dedicated Linux host. Do not copy trial `.env`, `runtime`, keys or database. Use at least 2 CPUs, 4 GB RAM, 25 GB disk, Docker with Compose, a static public IPv4 address and a host that permits inbound and outbound TCP 25 and PTR changes. All examples use `mail.example.org`; substitute your own DNS name.

1. Set its A record to your server's public IP (DNS only, not a CDN proxy). Ask the host to set the IP's reverse DNS/PTR to that same name. Verify forward and reverse lookups. Only advertise IPv6 if it works end to end with its own PTR.
2. Allow inbound 25 from mail servers. Restrict 465 to website egress IPs and 443 to operators/API clients where possible, using the provider firewall. Keep MariaDB and internal container ports private. Allow outbound DNS, SMTP 25 and HTTPS as needed. If clients require public API access, account for that in the 443 rule.
3. Obtain a publicly trusted certificate for the hostname using your ACME client (DNS challenge works without opening port 80). The example uses Certbot's full chain and unencrypted private key. Run from the deployment directory as a trusted operator with root access. Review the generated `.env` port bindings before starting.

```bash
export MAIL_HOST=mail.example.org
export CERT_DIR="/etc/letsencrypt/live/$MAIL_HOST"
docker run --rm --user 0 --entrypoint ruby \
  -v "$PWD:/setup" -v /etc/letsencrypt:/etc/letsencrypt:ro \
  ghcr.io/postalserver/postal:3.5.0 /setup/setup.rb "$MAIL_HOST" \
  "$CERT_DIR/fullchain.pem" "$CERT_DIR/privkey.pem"
docker compose config --quiet
docker compose up -d --wait --wait-timeout 180
docker compose ps -a
docker compose exec web postal make-user
docker compose exec web postal default-dkim-record
```

Setup generates independent database passwords, Rails secret and DKIM signing key. It refuses to overwrite an existing installation. `runtime` contains secrets, not a distributable configuration. Keep `.env` and `runtime` private and outside any public web root. The login URL is `https://mail.example.org/login`.

## 3. DNS and website separation

At the DNS provider publish the following host records, replacing the documentation IP with the actual sending IP. Enter relative names if your provider appends the zone. Do not publish two SPF records at the same name.

| Name | Type | Value |
|---|---|---|
| `mail.example.org` | A | `192.0.2.10` |
| `spf.mail.example.org` | TXT | `v=spf1 ip4:192.0.2.10 ~all` |
| `rp.mail.example.org` | A | `192.0.2.10` |
| `rp.mail.example.org` | MX | `10 mail.example.org.` |
| `rp.mail.example.org` | TXT | `v=spf1 a mx include:spf.mail.example.org ~all` |
| `postal._domainkey.rp.mail.example.org` | TXT | DKIM public record printed above, not the private key |
| `routes.mail.example.org` | MX | `10 mail.example.org.` |

The `rp` host handles bounces; `routes` supports forwarding to unique route addresses. Leave tracking disabled unless you deliberately configure tracking DNS and a matching web certificate.

For **each website** create its own Organization and mail server in Postal. Separate organizations prevent one site's credentials from sending as another organization's domains. Use Development for staging and Live only for real delivery. Set a per-server sending limit and restrict team access. All sites still share the same IP reputation.

1. Under Domains add a dedicated subdomain, e.g. `notify.tutorly.example` or `notify.plusone.example`. These are placeholders, not usable domains. Verify ownership using Postal's TXT challenge.
2. Publish the exact per-domain SPF, DKIM and custom return-path records shown by Postal. Recheck the DNS indicators. Add DMARC at `_dmarc.<sending-domain>`; start with `v=DMARC1; p=none` while validating alignment, then tighten according to your domain policy.
3. Under Credentials create a separate **SMTP** credential for each site/environment. Use the generated credential string as the password, not the dashboard password, API key or an SMTP-IP rule. For PLAIN/LOGIN the username can be a site label. Percent-encode the password once when embedding it in a URL.

## 4. Connect the websites

**Tutorly** — set in the Tutorly application's environment, not Postal's `.env`:

```dotenv
SMTP_URL=smtps://tutorly:ENCODED_TUTORLY_KEY@mail.example.org:465
MAIL_FROM="Tutorly <accounts@notify.tutorly.example>"
SUPPORT_EMAIL=support@notify.tutorly.example
```

Keep `APP_URL` pointing to the website, not the mail host. Restart Tutorly. Register a test learner, verify the email link, request a password reset and check a booking notice. If `SMTP_URL` is set even development runs will submit mail. Review queued messages before changing providers.

**PlusOne / intalniri IdentityHub** — in that site's Compose environment:

```dotenv
EMAIL_PROVIDER=smtp
SMTP_URL=smtps://plusone:ENCODED_PLUSONE_KEY@mail.example.org:465
MAIL_FROM="PlusOne <accounts@notify.plusone.example>"
```

Recreate its `identityhub` service from that site's deployment directory using its existing Compose project name and files. Test a signup code. The original IdentityHub requires `smtps://` and direct SMTP mode, not `smtp://` or a Supabase key. Do not switch a live Supabase-linked population without planning for its existing verification and recovery requirements.

**Other websites** — configure `mail.example.org`, port `465`, SSL/TLS on connect, PLAIN or LOGIN authentication, site-specific SMTP credential, and a verified From address. For Node/Nodemailer:

```js
import nodemailer from 'nodemailer';
const mail = nodemailer.createTransport(process.env.SMTP_URL);
await mail.verify(); // TLS and authentication, not inbox delivery
await mail.sendMail({
  from: process.env.MAIL_FROM, to: process.env.TEST_RECIPIENT,
  replyTo: process.env.SUPPORT_EMAIL,
  subject: 'Delivery check', text: 'Please reply to confirm routing.'
});
```

Keep credentials server-side. Neither Tutorly nor PlusOne needs access to the Postal database or dashboard. Neither site automatically processes incoming messages.

## 5. Receive replies and support mail

1. For the dedicated receiving subdomain, e.g. `notify.tutorly.example`, set MX priority 10 to `mail.example.org.`. **Do not replace an existing business inbox's MX.** Alternatively keep its MX unchanged and forward only the desired address to the unique `…@routes.mail.example.org` address Postal shows for that route.
2. In that site's Postal server, create an **Address endpoint** pointing to a real, separately hosted inbox. Under **Routing → Routes**, route `support` on the verified domain to that endpoint. Also route `accounts` because both existing sites send from it and replies default to From. Do not forward back to the same route. Repeat separately for the other site.
3. For machine processing, use an **HTTP endpoint** instead: configure a dedicated HTTPS receiver for [Postal's incoming payloads](https://docs.postalserver.io/developer/http-payloads/). Verify `X-Postal-Signature-256` over the original request bytes using your deployment's trusted public signing key. Deduplicate retries and acknowledge only after durable storage. Treat sender addresses and attachments as untrusted. No inbound website handler is installed by this stack.
4. Send from an unrelated external mailbox to each route, then reply to a real account email. Confirm the Incoming log and final destination. Use Hold only for testing; it does not forward. Postal does not include a configured spam/virus scanner here. Configure filtering at the destination or integrate a supported scanner before processing attachments.

## 6. Operate and recover

- **Status:** `docker compose ps -a` and `docker compose logs --tail 50 smtp worker web edge`. `migrate` should exit 0. If the dashboard returns 503, check web health. For TLS errors check the certificate chain and host. For 530 verify the From domain; for 535 check the SMTP credential. For queued mail check Development vs Live, outbound port 25, DNS, suppression lists and worker logs. Confirm SPF, DKIM and DMARC using received headers; SMTP acceptance alone does not mean inbox delivery.
- **Postal's own password resets and alerts:** These are separate from website mail. Configure the top-level `smtp` section of `runtime/config/postal.yml` with an existing STARTTLS relay or a dedicated Postal credential on `mail.example.org` port 25 if the host can reach its own public address. Use `host`, `port`, `username`, `password` (raw), `from_address`, `enable_starttls: true`, `enable_starttls_auto: false` and `openssl_verify_mode: peer`. Preserve file ownership. Restart web and worker, then run `docker compose exec web postal test-app-smtp you@example.org` with your real address.
- **Certificate renewal:** The files are copied, not symlinked. In your successful ACME renewal hook run the same production `docker run` command from this directory with `renew` instead of the hostname argument after `setup.rb`. Then run `docker compose restart smtp edge`. Verify the new expiry on both 443 and 465. The installer checks the certificate hostname, key and validity dates.
- **Storage:** Set short, appropriate raw-message and log retention for each server. Messages can contain verification links and codes. Restrict dashboard and backup access. Monitor disk usage, bounces, suppression lists, complaints, certificate expiry and queues.
- **Backup:** Stop the stack with `docker compose stop`, snapshot the entire `database` named volume and `runtime` directory together with `.env` and deployment files, encrypt the backup off-host, then `docker compose start db` and `docker compose up -d --wait`. Test restoration on an isolated host with outbound delivery blocked: restore the same volume and files with original ownership before starting. Do not regenerate keys or use `down -v` on a deployment you wish to keep.
- **Upgrade:** Back up first. Test the replacement image tag and migrations on a restored copy. Update the pinned Postal image in Compose and bootstrap commands together, pull images and run `docker compose up -d --wait`. Roll back using the matching backup if the schema changed.
- **Stop the local trial:** `docker compose down` removes containers and networking while keeping the database and configuration. `docker compose up -d --wait` resumes it.

Official references: [Installation](https://docs.postalserver.io/getting-started/installation/) · [DNS](https://docs.postalserver.io/getting-started/dns-configuration/) · [Website credentials](https://docs.postalserver.io/features/smtp-authentication/) · [Incoming routes and endpoints](https://docs.postalserver.io/features/routing-incoming-email/).
