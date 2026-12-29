import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import jwt from 'jsonwebtoken';

export const browserPath = fileURLToPath(new URL('./browser.js', import.meta.url));
export const dailyPath = createRequire(import.meta.url).resolve('@daily-co/daily-js');

export function createClassroom(env = {}, request = fetch) {
  const provider = env.VIDEO_PROVIDER || 'off';
  if (provider === 'off') return { provider };
  if (!['daily', 'jitsi'].includes(provider)) throw Error('Invalid VIDEO_PROVIDER');
  const { JITSI_URL, JITSI_APP_ID, JITSI_APP_SECRET, DAILY_API_KEY } = env;
  if (provider === 'jitsi') {
    const url = new URL(JITSI_URL);
    if (url.protocol !== 'https:' || url.origin !== JITSI_URL ||
        !/^[\w-]+$/.test(JITSI_APP_ID || '') || !(JITSI_APP_SECRET?.length >= 32)) {
      throw Error('Jitsi requires an HTTPS origin, app ID and signing secret of at least 32 characters');
    }
  } else if (!DAILY_API_KEY?.trim()) throw Error('Missing DAILY_API_KEY');

  const pending = new Map();
  async function daily(path, data) {
    const response = await request(`https://api.daily.co/v1/${path}`, {
      method: data ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { Authorization: `Bearer ${DAILY_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(data)
    });
    if (!data && response.status === 404) return null;
    if (!response.ok) throw Error('Daily request failed');
    return response.json();
  }
  async function privateRoom(name, end) {
    let room = await daily(`rooms/${name}`);
    if (!room) {
      room = await daily('rooms', { name, privacy: 'private', properties: {
        exp: end, eject_at_room_exp: true, max_participants: 2, enable_knocking: false,
        enforce_unique_user_ids: true, enable_recording: [], start_audio_off: true, start_video_off: true
      } });
    }
    if (room.name !== name || room.privacy !== 'private' || room.config?.exp !== end ||
        !/^https:\/\/[\w-]+\.daily\.co$/.test(new URL(room.url).origin) ||
        room.url !== `${new URL(room.url).origin}/${name}`) throw Error('Unexpected Daily room');
    return room.url;
  }
  async function join({ room, userId, name, moderator = false, closesAt }) {
    const end = Math.floor(closesAt / 1000);
    const id = String(userId);
    if (!/^[a-z0-9]{24,64}$/.test(room) || !userId || id.length > 36 || !name ||
        typeof moderator !== 'boolean' || !Number.isSafeInteger(end) || end * 1000 <= Date.now()) {
      throw Error('Invalid or expired classroom');
    }
    const expiry = () => Math.min(end, Math.floor(Date.now() / 1000) + 180);
    if (provider === 'jitsi') {
      const token = jwt.sign({
        iss: JITSI_APP_ID, aud: 'jitsi', sub: 'meet.jitsi', room, exp: expiry(),
        context: { user: { id, name, moderator, affiliation: moderator ? 'owner' : 'member' } }
      }, JITSI_APP_SECRET, { algorithm: 'HS256' });
      return { provider, url: `${JITSI_URL}/${room}`, token, closesAt };
    }
    const key = `${room}:${end}`;
    if (!pending.has(key)) pending.set(key, privateRoom(room, end).finally(() => pending.delete(key)));
    const url = await pending.get(key);
    const { token } = await daily('meeting-tokens', { properties: {
      room_name: room, user_name: name, user_id: id, is_owner: moderator,
      exp: expiry(), eject_at_token_exp: false
    } });
    if (!token) throw Error('Missing meeting token');
    return { provider, url, token, closesAt };
  }
  return { provider, join, frameOrigin: provider === 'daily' ? 'https://*.daily.co' : JITSI_URL };
}
