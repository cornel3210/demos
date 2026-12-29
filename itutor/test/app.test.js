import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { openStore } from '../lib/store.js';
import { createApp } from '../lib/app.js';
import { digest, hashPassword, encrypt, totp, newMfaSecret, token } from '../lib/security.js';
import { withinAvailability } from '../lib/scheduling.js';
import { createClassroom } from '@tutorly/classroom';

const PASSWORD = 'a unique tutoring passphrase';
async function fixture(demo = false, mailFailure = false, video) {
  const db = openStore(':memory:', demo);
  const mail = [];
  const key = token();
  const secret = newMfaSecret();
  const hash = await hashPassword(PASSWORD);
  const id = Number(db.prepare("INSERT INTO users(name,email,password_hash,role,verified,mfa_secret) VALUES('Admin','admin@example.com',?,'admin',1,?)").run(hash, encrypt(secret, key)).lastInsertRowid);
  const app = createApp({ db, video, appUrl: 'http://localhost:3000', mfaKey: key, leadHours: 0,
    sendMail: async message => { if (mailFailure) throw new Error('offline'); mail.push(message); } });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  function client() {
    const jar = new Map();
    let csrf;
    return {
      async call(path, method = 'GET', body, headers = {}) {
        if (!csrf && path !== '/api/csrf') {
          const init = await this.call('/api/csrf'); csrf = init.data.token;
        }
        const response = await fetch(url + path, { method, headers: {
          Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
          ...(method !== 'GET' ? { Origin: 'http://localhost:3000', 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' } : {}),
          ...headers
        }, body: body === undefined ? undefined : body instanceof Uint8Array ? body : JSON.stringify(body) });
        for (const value of response.headers.getSetCookie()) {
          const pair = value.split(';')[0]; const index = pair.indexOf('='); jar.set(pair.slice(0, index), pair.slice(index + 1));
        }
        const data = response.headers.get('Content-Type')?.includes('application/json') ? await response.json() : await response.text();
        return { status: response.status, data, headers: response.headers };
      },
      async login(email, code) { return this.call('/api/auth/login', 'POST', { email, password: PASSWORD, code }); }
    };
  }
  async function register(address, role = 'student') {
    const c = client();
    const r = await c.call('/api/auth/register', 'POST', { name: address.split('@')[0], email: address, password: PASSWORD, role, adult: true, consent: true });
    assert.equal(r.status, 202);
    const u = db.prepare('SELECT * FROM users WHERE email=?').get(address);
    const link = mail.filter(m => m.to === address).at(-1)?.body.match(/token=([a-f0-9]+)/)?.[1];
    if (!mailFailure) {
      assert.ok(link);
      assert.equal((await c.call('/api/auth/verify', 'POST', { token: link })).status, 200);
      assert.equal((await c.login(address)).status, 200);
    }
    return { c, id: u.id, link };
  }
  async function tutor(address = 'tutor@example.com') {
    const u = await register(address, 'tutor');
    assert.equal((await u.c.call('/api/tutor/profile', 'PUT', { headline: 'Maths with confidence', bio: 'Patient and practical lessons.', city: 'Bucharest', credentials: 'MSc Mathematics', experience: 5 })).status, 200);
    const created = await u.c.call('/api/tutor/offers', 'POST', { subject: 'Mathematics', specialty: 'Algebra', exam: 'Bacalaureat', curriculum: 'National', class_name: 'Grade 12', level: 'High school', mode: 'Both', price: 100, duration: 90 });
    assert.equal(created.status, 201);
    const windows = Array.from({ length: 7 }, (_, day) => ({ day, start: '00:00', end: '23:59' }));
    assert.equal((await u.c.call('/api/tutor/availability', 'PUT', { timezone: 'Europe/Bucharest', windows, exceptions: [] })).status, 200);
    db.prepare("UPDATE profiles SET status='approved' WHERE user_id=?").run(u.id);
    return { ...u, offer: created.data.id };
  }
  return { db, mail, key, secret, adminId: id, app, client, register, tutor, close: async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); db.close(); } };
}

test('account, access control and recovery journeys', async t => {
  const f = await fixture();
  try {
    await t.test('public registration cannot grant admin and requires adult consent', async () => {
      const c = f.client();
      const input = { name: 'Attacker', email: 'x@example.com', password: PASSWORD, role: 'admin', adult: true, consent: true };
      assert.equal((await c.call('/api/auth/register', 'POST', input)).status, 400);
      assert.equal((await c.call('/api/auth/register', 'POST', { ...input, role: 'student', adult: false })).status, 400);
      assert.equal(f.db.prepare('SELECT id FROM users WHERE email=?').get(input.email), undefined);
    });
    await t.test('unverified accounts cannot sign in; token is one-time; duplicates do not disclose identity', async () => {
      const c = f.client();
      const input = { name: 'Learner', email: 'learner@example.com', password: PASSWORD, role: 'student', adult: true, consent: true };
      const first = await c.call('/api/auth/register', 'POST', input);
      assert.equal((await c.login(input.email)).status, 401);
      const link = f.mail.find(m => m.to === input.email).body.match(/token=([a-f0-9]+)/)[1];
      assert.equal((await c.call('/api/auth/verify', 'POST', { token: link })).status, 200);
      assert.equal((await c.call('/api/auth/verify', 'POST', { token: link })).status, 400);
      const second = await c.call('/api/auth/register', 'POST', input);
      assert.deepEqual(first.data, second.data);
    });
    const learner = await f.register('student@example.com');
    await t.test('CSRF, roles, secure headers, session flags and suspended-session invalidation', async () => {
      assert.equal((await learner.c.call('/api/account/logout-all', 'POST', {}, { Origin: 'http://evil.example' })).status, 403);
      assert.equal((await learner.c.call('/api/admin')).status, 403);
      assert.equal((await learner.c.call('/api/tutor/profile')).status, 403);
      const login = await learner.c.login('student@example.com');
      assert.match(login.headers.get('set-cookie'), /HttpOnly/);
      assert.match(login.headers.get('set-cookie'), /SameSite=Strict/);
      assert.match(login.headers.get('content-security-policy'), /script-src 'self'/);
      f.db.prepare('UPDATE users SET suspended=1 WHERE id=?').run(learner.id);
      assert.equal((await learner.c.call('/api/bookings')).status, 401);
      f.db.prepare('UPDATE users SET suspended=0 WHERE id=?').run(learner.id);
    });
    await t.test('reset does not expose account existence, revokes sessions and rejects reused tokens', async () => {
      const known = await learner.c.call('/api/auth/forgot', 'POST', { email: 'student@example.com' });
      const unknown = await learner.c.call('/api/auth/forgot', 'POST', { email: 'absent@example.com' });
      assert.deepEqual(known.data, unknown.data);
      const value = f.mail.filter(m => m.to === 'student@example.com' && m.subject.includes('Reset')).at(-1).body.match(/token=([a-f0-9]+)/)[1];
      const changed = await learner.c.call('/api/auth/reset', 'POST', { token: value, password: 'a different long passphrase' });
      assert.equal(changed.status, 200);
      assert.equal(f.db.prepare('SELECT COUNT(*) count FROM sessions WHERE user_id=?').get(learner.id).count, 0);
      assert.equal((await learner.c.call('/api/auth/reset', 'POST', { token: value, password: PASSWORD })).status, 400);
    });
    await t.test('administrator MFA and last-administrator guard', async () => {
      const c = f.client();
      assert.equal((await c.login('admin@example.com')).status, 401);
      assert.equal((await c.login('admin@example.com', totp(f.secret).generate())).status, 200);
      assert.equal((await c.call('/api/admin/users/' + f.adminId, 'POST', { suspended: true, reason: 'Test' })).status, 401);
      const suspend = code => c.call('/api/admin/users/' + f.adminId, 'POST', { suspended: true, reason: 'Test' }, { 'X-Admin-Code': code });
      assert.equal((await suspend(totp(f.secret).generate())).status, 401);
      assert.equal((await suspend(totp(f.secret).generate({ timestamp: Date.now() + 30000 }))).status, 409);
    });
  } finally { await f.close(); }
});

test('tutor approval, discovery and evidence', async t => {
  const f = await fixture(true);
  try {
    const tutor = await f.tutor();
    await t.test('search combines exam, level, price, mode, city; matching offers stay distinct', async () => {
      const second = await tutor.c.call('/api/tutor/offers', 'POST', { subject: 'Mathematics', specialty: 'Foundations', exam: '', curriculum: 'National', class_name: 'Grade 5', level: 'Middle school', mode: 'In person', price: 30, duration: 60 });
      assert.equal(second.status, 201);
      const results = await f.client().call('/api/tutors?q=Bacalaureat&min=90&max=110&city=Bucharest&level=High%20school&mode=Online');
      assert.equal(results.status, 200);
      const mine = results.data.tutors.find(t => t.id === tutor.id);
      assert.ok(mine);
      assert.equal(mine.matching.id, tutor.offer);
      const noMatch = await f.client().call('/api/tutors?q=Bacalaureat&max=50&city=Bucharest');
      assert.equal(noMatch.data.tutors.some(t => t.id === tutor.id), false);
      assert.equal(results.data.tutors.filter(t => t.id === tutor.id).length, 1);
    });
    await t.test('draft/pause/suspension hide tutors; claims cannot self-verify', async () => {
      f.db.prepare("UPDATE profiles SET status='draft' WHERE user_id=?").run(tutor.id);
      assert.equal((await f.client().call(`/api/tutors/${tutor.id}`)).status, 404);
      f.db.prepare("UPDATE profiles SET status='approved' WHERE user_id=?").run(tutor.id);
      assert.equal((await tutor.c.call('/api/tutor/pause', 'PATCH', { paused: true })).status, 200);
      assert.equal((await f.client().call(`/api/tutors/${tutor.id}`)).status, 404);
      await tutor.c.call('/api/tutor/pause', 'PATCH', { paused: false });
      f.db.prepare('UPDATE profiles SET credentials_verified=1 WHERE user_id=?').run(tutor.id);
      await tutor.c.call('/api/tutor/profile', 'PUT', { headline: 'Updated', bio: 'Updated biography', city: 'Bucharest', credentials: 'Changed degree', experience: 6, credentials_verified: true, status: 'approved' });
      const p = f.db.prepare('SELECT * FROM profiles WHERE user_id=?').get(tutor.id);
      assert.equal(p.credentials_verified, 0);
      assert.equal(p.status, 'draft');
      assert.equal((await tutor.c.call('/api/tutor/submit', 'POST', {})).status, 200);
    });
    await t.test('evidence remains private and validated', async () => {
      const learner = await f.register('private@example.com');
      const pdf = Buffer.from('%PDF-1.7\nEvidence test');
      assert.equal((await tutor.c.call('/api/tutor/evidence', 'PUT', pdf, { 'Content-Type': 'application/pdf' })).status, 200);
      assert.equal((await learner.c.call(`/api/credentials/${tutor.id}/evidence`)).status, 404);
      const download = await tutor.c.call(`/api/credentials/${tutor.id}/evidence`);
      assert.equal(download.status, 200);
      assert.match(download.headers.get('content-disposition'), /attachment/);
      assert.match(download.headers.get('content-security-policy'), /sandbox/);
    });
    await t.test('sample profiles cannot receive requests', async () => {
      const learner = await f.register('demo@example.com');
      const offer = f.db.prepare('SELECT o.* FROM offers o JOIN users u ON u.id=o.tutor_id WHERE u.demo=1 LIMIT 1').get();
      const response = await learner.c.call('/api/bookings', 'POST', { offerId: offer.id, startsAt: new Date(Date.now() + 86400000).toISOString(), mode: 'Online', message: 'Hello', requestKey: token() });
      assert.equal(response.status, 400);
      assert.match(response.data.error, /sample/i);
    });
  } finally { await f.close(); }
});

test('classroom requires active participants, accepted online lesson and current schedule', async t => {
  const f = await fixture(false, false, createClassroom({ VIDEO_PROVIDER: 'jitsi', JITSI_URL: 'https://meet.example.com',
    JITSI_APP_ID: 'test', JITSI_APP_SECRET: token() }));
  t.after(f.close);
  const tutor = await f.tutor();
  const student = await f.register('participant@example.com');
  const other = await f.register('other@example.com');
  const startsAt = new Date(Math.ceil(Date.now() / 86400000) * 86400000 + 43200000).toISOString();
  const { data: { id } } = await student.c.call('/api/bookings', 'POST', { offerId: tutor.offer, startsAt, mode: 'Online', message: 'Exam preparation', requestKey: token() });
  const join = user => user.c.call(`/api/bookings/${id}/classroom`, 'POST', {});
  assert.equal((await join(student)).status, 409);
  await tutor.c.call(`/api/bookings/${id}/action`, 'POST', { action: 'accept' });
  assert.equal((await join(student)).status, 409);
  f.db.prepare("UPDATE bookings SET starts_at=?, ends_at=?, mode='In person' WHERE id=?").run(new Date().toISOString(), new Date(Date.now() + 3600000).toISOString(), id);
  assert.equal((await join(student)).status, 409);
  f.db.prepare("UPDATE bookings SET mode='Online' WHERE id=?").run(id);
  assert.equal((await join(other)).status, 404);
  const [a, b] = await Promise.all([join(student), join(tutor)]);
  assert.equal(a.status, 200);
  assert.equal(a.headers.get('cache-control'), 'no-store');
  assert.equal(a.data.url, b.data.url);
  assert.notEqual(a.data.token, b.data.token);
  await student.c.call(`/api/bookings/${id}/action`, 'POST', { action: 'cancel', reason: 'Unavailable' });
  assert.equal((await join(tutor)).status, 409);
});

test('lesson lifecycle, ownership, concurrency, snapshots and reviews', async t => {
  const f = await fixture();
  try {
    const tutor = await f.tutor();
    const anotherTutor = await f.tutor('tutor2@example.com');
    const learner = await f.register('learn@example.com');
    const other = await f.register('other@example.com');
    const starts = new Date(Math.ceil((Date.now() + 2 * 86400000) / 86400000) * 86400000 + 12 * 3600000).toISOString();
    const input = { offerId: tutor.offer, startsAt: starts, mode: 'Online', message: 'Exam preparation', requestKey: token() };
    const requested = await learner.c.call('/api/bookings', 'POST', input);
    assert.equal(requested.status, 201);
    const id = requested.data.id;
    await t.test('retries are idempotent; ownership enforced; price snapshot survives edits', async () => {
      const duplicate = await learner.c.call('/api/bookings', 'POST', input);
      assert.equal(duplicate.data.id, id);
      assert.equal((await other.c.call(`/api/bookings/${id}`)).status, 404);
      assert.equal((await other.c.call(`/api/bookings/${id}/messages`, 'POST', { body: 'Intrusion' })).status, 404);
      assert.equal((await learner.c.call(`/api/bookings/${id}/action`, 'POST', { action: 'accept' })).status, 403);
      f.db.prepare('UPDATE offers SET price_cents=20000,specialty=? WHERE id=?').run('Different course', tutor.offer);
      const b = (await learner.c.call(`/api/bookings/${id}`)).data.booking;
      assert.equal(b.price_cents, 15000);
      assert.equal(b.subject, 'Mathematics: Algebra');
      assert.equal(b.duration, 90);
    });
    await t.test('concurrent tutor and learner conflicts are prevented', async () => {
      const second = await other.c.call('/api/bookings', 'POST', { ...input, requestKey: token() });
      assert.equal(second.status, 201);
      const results = await Promise.all([id, second.data.id].map(b => tutor.c.call(`/api/bookings/${b}/action`, 'POST', { action: 'accept' })));
      assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
      assert.equal(f.db.prepare("SELECT COUNT(*) count FROM bookings WHERE tutor_id=? AND status='accepted'").get(tutor.id).count, 1);
      const winner = f.db.prepare("SELECT * FROM bookings WHERE tutor_id=? AND status='accepted'").get(tutor.id);
      const student = winner.student_id === learner.id ? learner : other;
      const overlap = await student.c.call('/api/bookings', 'POST', { ...input, offerId: anotherTutor.offer, requestKey: token() });
      assert.equal(overlap.status, 409);
    });
    const accepted = f.db.prepare("SELECT * FROM bookings WHERE status='accepted'").get();
    const owner = accepted.student_id === learner.id ? learner : other;
    await t.test('private messaging and reschedule require agreement', async () => {
      assert.equal((await owner.c.call(`/api/bookings/${accepted.id}/messages`, 'POST', { body: 'Where should we meet?' })).status, 201);
      assert.equal((await tutor.c.call(`/api/bookings/${accepted.id}`)).data.messages[0].body, 'Where should we meet?');
      const newTime = new Date(Date.parse(starts) + 86400000).toISOString();
      assert.equal((await owner.c.call(`/api/bookings/${accepted.id}/reschedule`, 'POST', { startsAt: newTime })).status, 201);
      const p = f.db.prepare("SELECT * FROM reschedules WHERE status='proposed'").get();
      assert.equal(f.db.prepare('SELECT starts_at FROM bookings WHERE id=?').get(accepted.id).starts_at, starts);
      assert.equal((await owner.c.call(`/api/bookings/${accepted.id}/reschedule/${p.id}`, 'POST', { action: 'accept' })).status, 403);
      assert.equal((await tutor.c.call(`/api/bookings/${accepted.id}/reschedule/${p.id}`, 'POST', { action: 'accept' })).status, 200);
      assert.equal(f.db.prepare('SELECT starts_at FROM bookings WHERE id=?').get(accepted.id).starts_at, newTime);
    });
    await t.test('completion gated by time; review eligibility and dispute remove public rating', async () => {
      assert.equal((await tutor.c.call(`/api/bookings/${accepted.id}/action`, 'POST', { action: 'complete' })).status, 409);
      assert.equal((await owner.c.call(`/api/bookings/${accepted.id}/review`, 'PUT', { rating: 5, body: 'Great' })).status, 403);
      f.db.prepare('UPDATE bookings SET starts_at=?,ends_at=? WHERE id=?').run(new Date(Date.now() - 2 * 3600000).toISOString(), new Date(Date.now() - 3600000).toISOString(), accepted.id);
      assert.equal((await tutor.c.call(`/api/bookings/${accepted.id}/action`, 'POST', { action: 'complete' })).status, 200);
      assert.equal((await owner.c.call(`/api/bookings/${accepted.id}/review`, 'PUT', { rating: 5, body: 'Great' })).status, 200);
      assert.equal((await owner.c.call(`/api/bookings/${accepted.id}/review`, 'PUT', { rating: 4, body: 'Updated' })).status, 200);
      assert.equal(f.db.prepare('SELECT COUNT(*) count FROM reviews WHERE booking_id=?').get(accepted.id).count, 1);
      assert.equal((await f.client().call(`/api/tutors/${tutor.id}`)).data.review_count, 1);
      assert.equal((await owner.c.call(`/api/bookings/${accepted.id}/action`, 'POST', { action: 'dispute', reason: 'Not delivered' })).status, 200);
      assert.equal((await f.client().call(`/api/tutors/${tutor.id}`)).data.review_count, 0);
    });
    await t.test('expired requests cannot be accepted and archive preserves history', async () => {
      const pending = f.db.prepare("SELECT * FROM bookings WHERE status='pending'").get();
      f.db.prepare('UPDATE bookings SET response_by=? WHERE id=?').run(new Date(Date.now() - 10000).toISOString(), pending.id);
      assert.equal((await tutor.c.call(`/api/bookings/${pending.id}/action`, 'POST', { action: 'accept' })).status, 409);
      assert.equal(f.db.prepare('SELECT status FROM bookings WHERE id=?').get(pending.id).status, 'expired');
      assert.equal((await tutor.c.call(`/api/tutor/offers/${tutor.offer}`, 'DELETE', {})).status, 200);
      assert.ok((await owner.c.call(`/api/bookings/${accepted.id}`)).data.booking);
    });
  } finally { await f.close(); }
});

test('notification delivery failure is durable and retryable', async () => {
  const f = await fixture(false, true);
  try {
    const u = await f.register('mail@example.com');
    const queued = f.db.prepare('SELECT * FROM mail_queue').get();
    assert.ok(queued);
    assert.equal(queued.attempts, 1);
    assert.ok(queued.next_try > Date.now());
    assert.equal(f.db.prepare('SELECT verified FROM users WHERE id=?').get(u.id).verified, 0);
  } finally { await f.close(); }
});

test('administrator approval and evidence review are independent and audited', async () => {
  const f = await fixture();
  try {
    const tutor = await f.tutor();
    await tutor.c.call('/api/tutor/submit', 'POST', {});
    const admin = f.client();
    assert.equal((await admin.login('admin@example.com', totp(f.secret).generate({ timestamp: Date.now() - 30000 }))).status, 200);
    const headers = timestamp => ({ 'X-Admin-Code': totp(f.secret).generate({ timestamp }) });
    assert.equal((await admin.call(`/api/admin/profiles/${tutor.id}`, 'POST', { status: 'approved', reason: 'Complete profile and offers' }, headers(Date.now()))).status, 200);
    assert.equal(f.db.prepare('SELECT credentials_verified FROM profiles WHERE user_id=?').get(tutor.id).credentials_verified, 0);
    assert.equal((await tutor.c.call('/api/tutor/evidence', 'PUT', Buffer.from('%PDF-1.7\nDegree evidence'), { 'Content-Type': 'application/pdf' })).status, 200);
    assert.equal((await admin.call(`/api/admin/credentials/${tutor.id}`, 'POST', { state: 'verified', reason: 'Supporting degree reviewed' }, headers(Date.now() + 30000))).status, 200);
    assert.equal(f.db.prepare('SELECT credentials_verified FROM profiles WHERE user_id=?').get(tutor.id).credentials_verified, 1);
    assert.ok(f.db.prepare("SELECT id FROM audit_log WHERE action='credential.verified' AND target_id=?").get(tutor.id));
    assert.equal((await admin.call(`/api/admin/credentials/${tutor.id}`, 'POST', { state: 'rejected', reason: 'Cannot replay a code' }, headers(Date.now() + 30000))).status, 401);
    await tutor.c.call('/api/tutor/profile', 'PUT', { headline: 'New introduction', bio: 'Updated introduction.', city: 'Bucharest', credentials: 'A changed degree', experience: 5 });
    assert.equal(f.db.prepare('SELECT credentials_verified FROM profiles WHERE user_id=?').get(tutor.id).credentials_verified, 0);
    assert.equal(f.db.prepare('SELECT evidence FROM credentials WHERE tutor_id=?').get(tutor.id).evidence, null);
  } finally { await f.close(); }
});

test('IdentityHub rotates sessions and restricts remote sign-out to another device of the same user', async () => {
  const f = await fixture();
  try {
    const { c, id } = await f.register('devices@example.com');
    const second = f.client();
    const stranger = await f.register('other-device@example.com');
    const devices = async client => (await client.call('/api/account/devices')).data;
    const first = (await devices(c))[0];
    assert.equal(first.current, true);
    assert.equal(first.hash, undefined);
    assert.equal((await c.login('devices@example.com')).status, 200);
    assert.notEqual((await devices(c))[0].ref, first.ref);
    assert.equal((await second.login('devices@example.com')).status, 200);
    const list = await devices(c);
    assert.equal(list.length, 2);
    const revoke = (client, device) => client.call(`/api/account/devices/${device.ref}`, 'DELETE');
    const other = list.find(d => !d.current);
    assert.equal((await revoke(stranger.c, other)).status, 404);
    assert.equal((await revoke(c, list.find(d => d.current))).status, 404);
    assert.equal((await revoke(c, other)).status, 200);
    assert.equal((await second.call('/api/bookings')).status, 401);
    assert.equal((await devices(c)).length, 1);
    assert.ok(f.db.prepare("SELECT id FROM notifications WHERE user_id=? AND title='Device signed out remotely'").get(id));
    await c.call('/api/account/logout-all', 'POST', {});
    assert.equal(f.db.prepare('SELECT count(*) n FROM identity_devices').get().n, 1);
  } finally { await f.close(); }
});

test('account deletion resolves commitments first, then anonymizes private fields', async () => {
  const f = await fixture();
  try {
    const tutor = await f.tutor();
    const learner = await f.register('delete@example.com');
    const starts = new Date(Math.ceil((Date.now() + 86400000) / 86400000) * 86400000 + 12 * 3600000).toISOString();
    const created = await learner.c.call('/api/bookings', 'POST', { offerId: tutor.offer, startsAt: starts, mode: 'Online', message: 'Private learner goal', requestKey: token() });
    assert.equal(created.status, 201);
    const request = { password: PASSWORD, delete: true };
    assert.equal((await learner.c.call('/api/account/deactivate', 'POST', request)).status, 409);
    await learner.c.call(`/api/bookings/${created.data.id}/action`, 'POST', { action: 'withdraw' });
    assert.equal((await learner.c.call('/api/account/deactivate', 'POST', request)).status, 200);
    const user = f.db.prepare('SELECT * FROM users WHERE id=?').get(learner.id);
    assert.equal(user.name, 'Deleted account');
    assert.notEqual(user.email, 'delete@example.com');
    assert.equal(user.password_hash, 'disabled');
    assert.equal(user.suspended, 1);
    assert.equal(f.db.prepare('SELECT message FROM bookings WHERE id=?').get(created.data.id).message, '');
    assert.equal((await learner.c.call('/api/bookings')).status, 401);
  } finally { await f.close(); }
});

test('availability respects exceptions and Romanian daylight-saving instants', () => {
  const p = { timezone: 'Europe/Bucharest', availability: JSON.stringify([{ day: 0, start: '03:00', end: '04:00' }]), exceptions: '[]' };
  // The repeated local hour in autumn represents two different absolute instants.
  assert.equal(withinAvailability(p, Date.parse('2027-10-31T00:00:00Z'), Date.parse('2027-10-31T00:30:00Z')), true);
  assert.equal(withinAvailability(p, Date.parse('2027-10-31T01:00:00Z'), Date.parse('2027-10-31T01:30:00Z')), true);
  p.exceptions = JSON.stringify([{ date: '2027-10-31', windows: [] }]);
  assert.equal(withinAvailability(p, Date.parse('2027-10-31T01:00:00Z'), Date.parse('2027-10-31T01:30:00Z')), false);
});
