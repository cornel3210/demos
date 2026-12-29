import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { isIPv4 } from 'node:net';

const [origin = 'https://localhost:8843', address = '127.0.0.1'] = process.argv.slice(2);
const url = new URL(origin);
const local = origin === 'https://localhost:8843';
if (!isIPv4(address) || url.origin !== origin ||
    (local ? address !== '127.0.0.1' : url.protocol !== 'https:' || address.startsWith('127.'))) {
  throw Error('Use no arguments for loopback, or supply an HTTPS origin and the media server IPv4 address.');
}
const secret = () => randomBytes(32).toString('hex');
writeFileSync(new URL('.env', import.meta.url), `JITSI_URL=${origin}
JITSI_APP_ID=classroom
JITSI_APP_SECRET=${secret()}
JICOFO_AUTH_PASSWORD=${secret()}
JVB_AUTH_PASSWORD=${secret()}
JVB_ADVERTISE_IPS=${address}
JVB_BIND=${local ? '127.0.0.1' : '0.0.0.0'}
DISABLE_HTTPS=${local ? '0' : '1'}
`, { flag: 'wx', mode: 0o600 });
console.log('Created private Jitsi configuration. Run docker compose up -d from this directory.');
