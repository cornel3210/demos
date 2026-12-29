# Video classrooms

`@tutorly/classroom` is a Node 24+ package with a browser adapter and an optional Jitsi Docker deployment. It has no dependency on Tutorly, its database, or IdentityHub. Choose one backend at process startup. Keep all keys in the server environment, never in frontend configuration.

## Daily

Create a Daily domain, disable recording at the domain level, and copy the API key from the developer dashboard. Set these in the **website's** `.env` and restart:

```dotenv
VIDEO_PROVIDER=daily
DAILY_API_KEY=replace-with-your-server-key
```

The server creates private two-person rooms on demand using the [rooms API](https://docs.daily.co/reference/rest-api/rooms/create-room) and issues [meeting tokens](https://docs.daily.co/reference/rest-api/meeting-tokens/create-meeting-token). A room link alone cannot admit a visitor. The tutor gets owner controls. The room expires and ejects participants at the scheduled cutoff. Allow outbound HTTPS to `api.daily.co` from the server and Daily media connectivity from browsers. Check [current pricing](https://www.daily.co/pricing/) for participant-minute charges.

## Self-hosted Jitsi

Use Docker Engine with Linux containers and Compose v2. Run the following from `classroom/jitsi` on the meeting host. Setup refuses to overwrite an existing `.env`. Use a dedicated hostname, not a path on the marketplace origin.

**Local evaluation** (loopback only):

```powershell
node setup.mjs
docker compose up -d
docker compose ps
```

Open `https://localhost:8843` and trust the development certificate locally before embedding. The site requires a token to enter a meeting; visiting a room directly is not a sign-in workflow. From the Tutorly root, `node test\jitsi.smoke.js` uses two headless Edge sessions with fake devices and accepts the local certificate for the test only. Stop with `docker compose down` in the Jitsi directory.

**Production**, on a fresh host, replacing the example hostname and public IPv4:

```sh
node setup.mjs https://meet.example.com 203.0.113.10
docker compose up -d
docker compose ps
```

1. Point DNS at the host. Allow TCP 443 and forward UDP 10000 to the bridge. Production setup publishes that UDP port on all interfaces. The web backend listens on loopback. Do not expose Prosody or Jicofo ports.
2. Terminate HTTPS on the same host with a trusted certificate. Proxy the whole origin, including `/http-bind`, `/xmpp-websocket` and `/colibri-ws/`. Preserve WebSocket upgrades and do not log query strings, authorization headers or referrers. For example, with Caddy (access logging off by default):

   ```caddy
   meet.example.com {
       header Content-Security-Policy "frame-ancestors https://tutor.example.com"
       reverse_proxy 127.0.0.1:8800
   }
   ```

3. In the **website's** private `.env`, set `VIDEO_PROVIDER=jitsi` and copy **only** `JITSI_URL`, `JITSI_APP_ID` and `JITSI_APP_SECRET` from the generated Jitsi `.env`. Restart the website. Keep Jicofo and bridge passwords on the Jitsi host. To rotate the signing key, coordinate both deployments between lessons and recreate the containers.
4. Test from two different networks. Confirm both users can see and hear one another after unmuting, the learner cannot moderate, and unsigned joins fail. If signaling works without media, check the advertised IP, firewall and NAT. Restrictive networks may require a separate TURN service; it is not included.

Prosody enforces signed room access and `token_affiliation`; Jicofo must not separately promote authenticated learners. Keep the supplied `meet.jitsi` XMPP domain, issuer, audience and moderator settings together. P2P is disabled so media uses the bridge. The stack does not provision a recorder.

## Reuse in another website

Run `npm pack` in this directory and install the resulting `.tgz` in the other server project. Alternatively use `npm install <path-to-classroom>` in a shared checkout. Use separate provider credentials or deployments for independent trust boundaries: any server with a signing key can issue moderator access. The Docker assets can be deployed separately from the site.

```js
import { createClassroom, browserPath, dailyPath } from '@tutorly/classroom';

const video = createClassroom(process.env);
if (video.join) {
  app.get('/classroom.js', (req, res) => res.sendFile(browserPath));
  if (video.provider === 'daily') app.get('/daily.js', (req, res) => res.sendFile(dailyPath));
}
```

Set CSP `frame-src` to `video.frameOrigin` or `'none'` when off. Allow same-origin scripts and delegate camera, microphone and display capture to the meeting frame. Use HTTPS for the website, except localhost development.

Inside an authenticated, CSRF-protected POST handler, check the current user, membership, booking status and time window **on the server**. Persist one unpredictable lowercase alphanumeric room ID (24–64 characters, e.g. 20 random bytes encoded as hex) per appointment, schedule and provider under a unique constraint. Never derive privileges or room IDs from the request body.

```js
const access = await video.join({
  room: appointment.room,
  userId: user.id,                 // stable, at most 36 characters
  name: user.displayName,
  moderator: user.id === appointment.hostId,
  closesAt: appointment.cutoffMs    // Unix milliseconds
});
// Recheck authorization and schedule after asynchronous provider calls.
res.set('Cache-Control', 'no-store').json(access);
```

In a browser module, use your site's authenticated POST helper:

```js
import { mount } from '/classroom.js';
const access = await postForAccess();
const leave = await mount(document.querySelector('#meeting'), access);
document.querySelector('#leave').onclick = leave;
```

Give the container and its iframe explicit dimensions. Call `leave()` on navigation, sign-out or loss of authorization. Never log or persist the response. Daily receives the token through its SDK; Jitsi reads a JSON-encoded iframe fragment, not a query parameter on the initial page request. Jitsi signaling can carry credentials, so keep proxy logs private and redacted.

**Access limits:** Tickets allow entry for at most three minutes, not the entire lesson. Rejoin through the website for a new ticket. Tutorly checks access every 30 seconds while open and closes its frame at cutoff. Cancellation prevents new issuance, but does not remotely invalidate an outstanding ticket or forcibly disconnect an independent Jitsi client. Jitsi token expiry controls admission, not call duration. Do not switch providers during active lessons. A ticket is not evidence of attendance. Neither backend prevents independent device screen capture.
