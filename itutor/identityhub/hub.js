// Tutorly-only adaptation of IdentityHub v1 security.js, protection.js and mfa.js.
// Use the existing Tutorly account IDs, password verifiers and session cookie format.
import { createHmac } from 'node:crypto';
import {
  checkPassword, cookies, decrypt, digest, email, hashPassword, password, token, totp, transaction
} from '../lib/security.js';

function requireThat(ok, message, status = 400) {
  if (!ok) throw Object.assign(new Error(message), { status });
}

export function createHub(db, { secret, sessionCookie, cookieOptions, lifetime, notify }) {
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const hash = value => createHmac('sha256', secret).update(`tutorly:${value}`).digest('hex');
  const dummy = hashPassword(token());
  db.exec(`
    CREATE TABLE IF NOT EXISTS identity_devices (
      sid TEXT PRIMARY KEY REFERENCES sessions(hash) ON DELETE CASCADE,
      ref TEXT UNIQUE NOT NULL, device TEXT NOT NULL, network TEXT
    );
    INSERT OR IGNORE INTO identity_devices(sid,ref,device)
      SELECT hash,lower(hex(randomblob(16))),'Browser' FROM sessions;
    CREATE TABLE IF NOT EXISTS identity_factors (
      uid INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, lastStep INTEGER NOT NULL
    );
  `);

  function limit(key, max, ms = 60000) {
    const now = Date.now();
    const row = get(`INSERT INTO rate_limits VALUES(?,1,?) ON CONFLICT(key) DO UPDATE SET
      hits=CASE WHEN expires<=? THEN 1 ELSE hits+1 END,
      expires=CASE WHEN expires<=? THEN excluded.expires ELSE expires END RETURNING hits`,
    hash(`limit:${key}`), now + ms, now, now);
    requireThat(row.hits <= max, 'Too many attempts. Please try again later.', 429);
  }

  function context(req) {
    req.sessionHash = digest(cookies(req)[sessionCookie] || '');
    req.user = get(`SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id
      WHERE s.hash=? AND s.expires>? AND u.verified=1 AND u.suspended=0 AND u.demo=0`,
    req.sessionHash, Date.now());
  }

  function rotate(req, res, user) {
    const raw = token();
    const sid = digest(raw);
    const network = hash(`network:${req.ip}`);
    const device = (/Android|iPhone|iPad|Windows|Macintosh|Linux/i.exec(req.headers['user-agent'] || '') || ['Browser'])[0];
    transaction(db, () => {
      const seen = get(`SELECT 1 FROM identity_devices d JOIN sessions s ON s.hash=d.sid
        WHERE s.user_id=? AND d.network=? AND s.expires>?`, user.id, network, Date.now());
      run('DELETE FROM sessions WHERE hash=?', req.sessionHash);
      run('INSERT INTO sessions(hash,user_id,expires,created) VALUES(?,?,?,?)', sid, user.id, Date.now() + lifetime, Date.now());
      run('INSERT INTO identity_devices VALUES(?,lower(hex(randomblob(16))),?,?)', sid, device, network);
      notify(user.id, seen ? 'New sign-in' : 'Sign-in from a new network',
        `Signed in on ${device}. If this was not you, review your devices and change your password.`, 'account');
    });
    res.cookie(sessionCookie, raw, { ...cookieOptions, maxAge: lifetime });
  }

  function devices(req) {
    return db.prepare(`SELECT d.ref,d.device,s.created,s.expires,s.hash=? current
      FROM identity_devices d JOIN sessions s ON d.sid=s.hash
      WHERE s.user_id=? AND s.expires>? ORDER BY s.created DESC`)
      .all(req.sessionHash, req.user.id, Date.now()).map(row => ({ ...row, current: !!row.current }));
  }

  function revoke(req, ref) {
    transaction(db, () => {
      requireThat(typeof ref === 'string' && run(`DELETE FROM sessions WHERE user_id=? AND hash<>?
        AND hash IN (SELECT sid FROM identity_devices WHERE ref=?)`, req.user.id, req.sessionHash, ref).changes,
      'Session unavailable.', 404);
      notify(req.user.id, 'Device signed out remotely', 'Another session was signed out from your account settings.', 'account');
    });
  }

  function mfa(user, code) {
    limit(`mfa:${user.id}`, 10);
    const invalid = 'A valid authenticator code is required.';
    requireThat(user.mfa_secret && typeof code === 'string' && /^\d{6}$/.test(code), invalid, 401);
    const timestamp = Date.now();
    const delta = totp(decrypt(user.mfa_secret, secret)).validate({ token: code, timestamp, window: 1 });
    requireThat(delta !== null, invalid, 401);
    const step = Math.floor(timestamp / 30000) + delta;
    requireThat(run(`INSERT INTO identity_factors VALUES(?,?) ON CONFLICT(uid) DO UPDATE
      SET lastStep=excluded.lastStep WHERE lastStep<excluded.lastStep`, user.id, step).changes,
    'This authenticator code was already used. Wait for the next code.', 401);
  }

  async function login(req, res) {
    limit(`login:${req.ip}`, 20, 900000);
    const address = email(req.body.email);
    limit(`login-email:${address}`, 40, 900000);
    const user = get('SELECT * FROM users WHERE email=? AND demo=0', address);
    const valid = await checkPassword(passwordInput(req.body.password), user?.password_hash ?? await dummy);
    const current = valid && user && get(`SELECT * FROM users WHERE id=? AND email=? AND password_hash=?
      AND verified=1 AND suspended=0 AND demo=0`, user.id, address, user.password_hash);
    requireThat(current, 'Unable to sign in. Check your details, verify your email, or use account recovery.', 401);
    if (current.role === 'admin') mfa(current, req.body.code);
    rotate(req, res, current);
    return current;
  }

  function passwordInput(value) {
    requireThat(typeof value === 'string' && value.length && value.length <= 128, 'Enter your password.');
    return value;
  }

  async function reauthenticate(req) {
    const user = req.user;
    limit(`reauth:${user.id}`, 10, 900000);
    requireThat(await checkPassword(passwordInput(req.body.password), user.password_hash), 'Current password is incorrect.', 401);
    context(req);
    requireThat(req.user?.id === user.id && req.user.password_hash === user.password_hash, 'Sign in again.', 401);
    if (user.role === 'admin') mfa(user, req.body.code);
  }

  async function register({ name, address, pass, role }) {
    requireThat(role === 'student' || role === 'tutor', 'Invalid role.');
    const verifier = await hashPassword(password(pass));
    const result = run('INSERT OR IGNORE INTO users(name,email,password_hash,role) VALUES(?,?,?,?)', name, address, verifier, role);
    return result.changes ? { id: Number(result.lastInsertRowid), email: address } : null;
  }

  return { context, limit, login, register, reauthenticate, mfa, devices, revoke };
}
