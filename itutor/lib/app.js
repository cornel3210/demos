import express from 'express';
import helmet from 'helmet';
import { browserPath, dailyPath, createClassroom } from '@tutorly/classroom';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  token, digest, equal, cookies, text, email, password, choice, number,
  hashPassword, validTimezone, transaction
} from './security.js';
import { createHub } from '../identityhub/hub.js';
import { validateAvailability, withinAvailability, instant } from './scheduling.js';

const ROOT = fileURLToPath(new URL('../public', import.meta.url));
const LEVELS = ['Primary', 'Middle school', 'High school', 'University', 'Adult'];
const MODES = ['Online', 'In person', 'Both'];
const SESSION_MS = 7 * 86400000;
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const safeUser = u => u && ({ id: u.id, name: u.name, email: u.email, role: u.role, timezone: u.timezone, reminders_email: !!u.reminders_email, messages_email: !!u.messages_email });

export function createApp({ db, video = createClassroom(), appUrl = 'http://localhost:3000', production = false, mfaKey, sendMail = async () => {}, trustProxy = false, leadHours = 12, responseHours = 24, operatorName = '', supportEmail = '' }) {
  const app = express();
  const origin = new URL(appUrl).origin;
  const sessionCookie = production ? '__Host-tutorly-session' : 'tutorly-session';
  const csrfCookie = production ? '__Host-tutorly-csrf' : 'tutorly-csrf';
  const cookieOptions = { httpOnly: true, secure: production, sameSite: 'strict', path: '/' };
  const hub = createHub(db, { secret: mfaKey, sessionCookie, cookieOptions, lifetime: SESSION_MS, notify });
  const { limit: throttle, reauthenticate } = hub;
  leadHours = number(Number(db.prepare("SELECT value FROM settings WHERE key='leadHours'").get()?.value ?? leadHours), 0, 168, 'Lead hours');
  responseHours = number(Number(db.prepare("SELECT value FROM settings WHERE key='responseHours'").get()?.value ?? responseHours), 1, 72, 'Response hours');
  app.disable('x-powered-by');
  app.set('trust proxy', trustProxy);
  app.use(helmet({ contentSecurityPolicy: { directives: {
    defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'"],
    frameSrc: [video.frameOrigin || "'none'"],
    imgSrc: ["'self'", 'data:'], connectSrc: ["'self'"], formAction: ["'self'"],
    objectSrc: ["'none'"], frameAncestors: ["'none'"], upgradeInsecureRequests: production ? [] : null
  } }, strictTransportSecurity: production ? undefined : false }));
  if (video.join) app.get('/classroom.js', (req, res) => res.sendFile(browserPath));
  if (video.provider === 'daily') app.get('/daily.js', (req, res) => res.sendFile(dailyPath));
  app.use(express.json({ limit: '64kb' }));
  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    try {
      throttle(`request:${req.ip}`, 600, 60000);
      if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
        const cookie = cookies(req)[csrfCookie];
        if (req.headers.origin !== origin || !cookie || !equal(cookie, req.headers['x-csrf-token'])) fail(403, 'Invalid request origin or security token. Refresh and try again.');
      }
      hub.context(req);
      next();
    } catch (e) { next(e); }
  });
  const auth = roles => (req, res, next) => {
    if (!req.user) return next(Object.assign(new Error('Sign in with a verified, active account.'), { status: 401 }));
    if (roles && !roles.includes(req.user.role)) return next(Object.assign(new Error('This action is not available for your account role.'), { status: 403 }));
    next();
  };
  const admin = [auth(['admin']), (req, res, next) => {
    try { if (req.method !== 'GET') hub.mfa(req.user, req.headers['x-admin-code']); next(); } catch (e) { next(e); }
  }];
  function audit(actor, action, target, reason = '') {
    db.prepare('INSERT INTO audit_log(actor_id,action,target_id,reason) VALUES(?,?,?,?)').run(actor, action, target, reason);
  }
  function queueMail(to, subject, body) {
    db.prepare('INSERT INTO mail_queue(recipient,subject,body) VALUES(?,?,?)').run(to, subject, body);
  }
  function notify(id, title, body, reference) {
    db.prepare('INSERT INTO notifications(user_id,title,body,reference) VALUES(?,?,?,?)').run(id, title, body, reference);
    const user = db.prepare('SELECT email,demo,suspended,reminders_email,messages_email FROM users WHERE id=?').get(id);
    const optionalDisabled = title === 'New lesson message' && !user?.messages_email || reference.startsWith('reminder:') && !user?.reminders_email;
    if (user && !user.demo && !user.suspended && !optionalDisabled) queueMail(user.email, title, `${body}\nView your private workspace: ${appUrl}/#${/^(booking|reminder):/.test(reference) ? `booking/${reference.split(':')[1]}` : 'dashboard'}`);
  }
  function accountToken(user, purpose, destination) {
    const value = token();
    transaction(db, () => {
      db.prepare('DELETE FROM account_tokens WHERE user_id=? AND purpose=?').run(user.id, purpose);
      db.prepare('INSERT INTO account_tokens VALUES(?,?,?,?,?)').run(digest(value), user.id, purpose, Date.now() + (purpose === 'reset' ? 3600000 : 86400000), destination || null);
      queueMail(destination || user.email, purpose === 'reset' ? 'Reset your Tutorly password' : 'Verify your Tutorly email',
        `Open this single-use link (expires in ${purpose === 'reset' ? '1 hour' : '24 hours'}):\n${appUrl}/#${purpose === 'reset' ? 'reset' : 'verify'}?token=${value}\nIf you did not request this, ignore this message.`);
    });
  }
  let delivering = false;
  async function flushMail() {
    if (delivering) return;
    delivering = true;
    try {
      const entries = db.prepare('SELECT id,recipient,subject,body,attempts FROM mail_queue WHERE sent=0 AND next_try<=? ORDER BY id LIMIT 20').all(Date.now());
      for (const entry of entries) {
        try {
          await sendMail({ to: entry.recipient, subject: entry.subject, body: entry.body });
          db.prepare('DELETE FROM mail_queue WHERE id=?').run(entry.id);
        } catch {
          db.prepare('UPDATE mail_queue SET attempts=attempts+1,next_try=? WHERE id=?').run(Date.now() + Math.min(3600000, 30000 * 2 ** Math.min(entry.attempts, 7)), entry.id);
        }
      }
    } finally { delivering = false; }
  }
  function event(booking, actor, action, detail = '') {
    db.prepare('INSERT INTO booking_events(booking_id,actor_id,action,detail) VALUES(?,?,?,?)').run(booking.id, actor, action, detail);
  }
  function expire() {
    const now = new Date().toISOString();
    for (const booking of db.prepare("SELECT * FROM bookings WHERE status='pending' AND response_by<=?").all(now)) {
      transaction(db, () => {
        db.prepare("UPDATE bookings SET status='expired' WHERE id=?").run(booking.id);
        event(booking, null, 'expired');
        notify(booking.student_id, 'Lesson request expired', 'Your tutor did not respond before the deadline. You can find another tutor.', `booking:${booking.id}`);
      });
    }
    db.prepare("UPDATE reschedules SET status='expired' WHERE status='proposed' AND expires<=?").run(now);
  }
  app.locals.tick = async () => {
    expire();
    db.prepare('DELETE FROM sessions WHERE expires<=?').run(Date.now());
    db.prepare('DELETE FROM account_tokens WHERE expires<=?').run(Date.now());
    db.prepare('DELETE FROM rate_limits WHERE expires<=?').run(Date.now());
    const soon = new Date(Date.now() + 24 * 3600000).toISOString();
    for (const booking of db.prepare("SELECT * FROM bookings WHERE status='accepted' AND starts_at>? AND starts_at<=?").all(new Date().toISOString(), soon)) {
      for (const id of [booking.student_id, booking.tutor_id]) {
        if (!db.prepare('SELECT id FROM notifications WHERE user_id=? AND reference=?').get(id, `reminder:${booking.id}`)) notify(id, 'Upcoming lesson reminder', 'Your lesson starts within 24 hours. Check the time and arrangements in your workspace.', `reminder:${booking.id}`);
      }
    }
    await flushMail();
  };
  function categories() { return db.prepare('SELECT name FROM categories ORDER BY name').all().map(c => c.name); }
  function profile(id, eligible = false) {
    const result = db.prepare(`SELECT p.*,u.name,u.demo,u.suspended,u.verified FROM profiles p JOIN users u ON u.id=p.user_id WHERE p.user_id=?`).get(id);
    if (!result || (eligible && (result.status !== 'approved' || result.paused || result.suspended || !result.verified))) fail(404, 'This tutor is currently unavailable.');
    return result;
  }
  function offerInput(body) {
    return [
      choice(body.subject, categories(), 'subject'),
      text(body.specialty, 'Specialty', 150), text(body.exam ?? '', 'Exam', 100, false),
      text(body.curriculum ?? '', 'Curriculum', 100, false), text(body.class_name ?? '', 'Class', 100, false),
      choice(body.level, LEVELS, 'level'), choice(body.mode, MODES, 'format'),
      Math.round(number(body.price, 10, 2000, 'Hourly rate (RON)') * 100),
      choice(body.duration, [30, 45, 60, 90, 120], 'duration')
    ];
  }
  function conflict(tutor, student, starts, ends, exclude = 0) {
    return db.prepare(`SELECT id FROM bookings WHERE status='accepted' AND id<>? AND
      (tutor_id=? OR student_id=?) AND starts_at<? AND ends_at>? LIMIT 1`).get(exclude, tutor, student, ends, starts);
  }
  function checkSlot(p, offer, starts, student, exclude = 0) {
    const beginning = Date.parse(starts);
    const end = beginning + offer.duration * 60000;
    if (beginning < Date.now() + leadHours * 3600000 || beginning > Date.now() + 90 * 86400000) fail(400, `Request lessons ${leadHours} hours to 90 days ahead.`);
    if (!withinAvailability(p, beginning, end)) fail(409, 'That time is outside the tutor availability.');
    const ends = new Date(end).toISOString();
    if (conflict(p.user_id, student, starts, ends, exclude)) fail(409, 'This lesson conflicts with an accepted lesson.');
    return ends;
  }
  function getBooking(req) {
    expire();
    const booking = db.prepare(`SELECT b.*,s.name student_name,t.name tutor_name FROM bookings b
      JOIN users s ON s.id=b.student_id JOIN users t ON t.id=b.tutor_id WHERE b.id=?`).get(req.params.id);
    if (!booking || (req.user.role !== 'admin' && ![booking.student_id, booking.tutor_id].includes(req.user.id))) fail(404, 'Lesson not found.');
    return booking;
  }
  function publicProfile(p) {
    const rating = db.prepare(`SELECT AVG(rating) rating,COUNT(*) review_count FROM reviews r JOIN bookings b ON b.id=r.booking_id
      WHERE r.tutor_id=? AND r.hidden=0 AND b.status='completed'`).get(p.user_id);
    return {
      id: p.user_id, name: p.name, headline: p.headline, bio: p.bio, city: p.city, credentials: p.credentials,
      experience: p.experience, credentials_verified: !!p.credentials_verified, timezone: p.timezone, demo: !!p.demo,
      ...rating
    };
  }
  function slots(p, offer, student = 0, from = Date.now() + leadHours * 3600000, until = Date.now() + 14 * 86400000) {
    const results = [];
    const step = 30 * 60000;
    for (let start = Math.ceil(from / step) * step; start < until && results.length < 100; start += step) {
      const end = start + offer.duration * 60000;
      if (end <= until && withinAvailability(p, start, end) && !conflict(p.user_id, student, new Date(start).toISOString(), new Date(end).toISOString())) {
        results.push(new Date(start).toISOString());
      }
    }
    return results;
  }

  app.get('/api/csrf', (req, res) => {
    let value = cookies(req)[csrfCookie];
    if (!value || !/^[a-f0-9]{64}$/.test(value)) value = token();
    res.cookie(csrfCookie, value, { ...cookieOptions, maxAge: SESSION_MS });
    res.json({ token: value });
  });
  app.get('/api/me', (req, res) => res.json({ user: safeUser(req.user) || null }));
  app.get('/api/config', (req, res) => res.json({ subjects: categories(), levels: LEVELS, modes: MODES, currency: 'RON', market: 'Romania', leadHours, responseHours, timezone: 'Europe/Bucharest', operatorName, supportEmail }));
  app.post('/api/auth/register', async (req, res) => {
    throttle(`register:${req.ip}`, 8, 3600000);
    const address = email(req.body.email);
    const name = text(req.body.name, 'Name', 80);
    const pass = password(req.body.password);
    const role = choice(req.body.role, ['student', 'tutor'], 'role');
    if (req.body.adult !== true || req.body.consent !== true) fail(400, 'Account holders must be 18 or older and accept the terms and privacy policy.');
    const user = await hub.register({ name, address, pass, role });
    if (user) accountToken(user, 'verify');
    await flushMail();
    res.status(202).json({ message: 'If this address can be registered, a verification email is on its way. Check your inbox, or sign in if you already have an account.' });
  });
  app.post('/api/auth/resend', async (req, res) => {
    throttle(`resend:${req.ip}`, 8, 3600000);
    const address = email(req.body.email);
    throttle(`resend-email:${address}`, 3, 3600000);
    const user = db.prepare('SELECT * FROM users WHERE email=? AND verified=0 AND suspended=0 AND demo=0').get(address);
    if (user) accountToken(user, 'verify');
    await flushMail();
    res.json({ message: 'If verification is needed, an email is on its way.' });
  });
  app.post('/api/auth/verify', (req, res) => {
    const value = text(req.body.token, 'Verification token', 64);
    transaction(db, () => {
      const record = db.prepare("SELECT * FROM account_tokens WHERE hash=? AND purpose IN ('verify','email') AND expires>?").get(digest(value), Date.now());
      if (!record) fail(400, 'This verification link is invalid or expired. Request a new one.');
      if (record.destination) {
        if (db.prepare('SELECT id FROM users WHERE email=? AND id<>?').get(record.destination, record.user_id)) fail(400, 'That email is unavailable.');
        db.prepare('UPDATE users SET email=?,verified=1 WHERE id=?').run(record.destination, record.user_id);
        db.prepare('DELETE FROM sessions WHERE user_id=?').run(record.user_id);
      } else db.prepare('UPDATE users SET verified=1 WHERE id=?').run(record.user_id);
      db.prepare("DELETE FROM account_tokens WHERE user_id=? AND purpose IN ('verify','email')").run(record.user_id);
    });
    res.json({ message: 'Email verified. You can now sign in.' });
  });
  app.post('/api/auth/login', async (req, res) => {
    const user = await hub.login(req, res);
    res.json({ user: safeUser(user) });
  });
  app.post('/api/auth/logout', (req, res) => {
    db.prepare('DELETE FROM sessions WHERE hash=?').run(req.sessionHash);
    res.clearCookie(sessionCookie, cookieOptions);
    res.json({ message: 'Signed out.' });
  });
  app.post('/api/auth/forgot', async (req, res) => {
    throttle(`forgot:${req.ip}`, 8, 3600000);
    const address = email(req.body.email);
    throttle(`forgot-email:${address}`, 3, 3600000);
    const user = db.prepare('SELECT * FROM users WHERE email=? AND demo=0 AND suspended=0').get(address);
    if (user) accountToken(user, 'reset');
    await flushMail();
    res.json({ message: 'If the account is eligible, a reset email is on its way.' });
  });
  app.post('/api/auth/reset', async (req, res) => {
    throttle(`reset:${req.ip}`, 10, 3600000);
    const value = text(req.body.token, 'Reset token', 64);
    const hash = await hashPassword(password(req.body.password));
    transaction(db, () => {
      const record = db.prepare("SELECT * FROM account_tokens WHERE hash=? AND purpose='reset' AND expires>?").get(digest(value), Date.now());
      if (!record) fail(400, 'This reset link is invalid or expired.');
      db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(hash, record.user_id);
      db.prepare('DELETE FROM account_tokens WHERE user_id=?').run(record.user_id);
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(record.user_id);
      const user = db.prepare('SELECT email FROM users WHERE id=?').get(record.user_id);
      queueMail(user.email, 'Tutorly password changed', 'Your password was changed and all sessions were signed out. If this was not you, contact support.');
    });
    res.clearCookie(sessionCookie, cookieOptions);
    res.json({ message: 'Password reset. Sign in with your new password.' });
  });
  app.get('/api/account/sessions', auth(), (req, res) => res.json(db.prepare('SELECT hash,created,expires FROM sessions WHERE user_id=? AND expires>?').all(req.user.id, Date.now()).map(s => ({ current: s.hash === req.sessionHash, created: s.created, expires: s.expires }))));
  app.get('/api/account/devices', auth(), (req, res) => res.json(hub.devices(req)));
  app.delete('/api/account/devices/:ref', auth(), (req, res) => {
    hub.revoke(req, req.params.ref);
    res.json({ message: 'Device signed out.' });
  });
  app.post('/api/account/logout-all', auth(), (req, res) => {
    db.prepare('DELETE FROM sessions WHERE user_id=?').run(req.user.id);
    res.clearCookie(sessionCookie, cookieOptions);
    res.json({ message: 'All devices signed out.' });
  });
  app.patch('/api/account', auth(), async (req, res) => {
    const name = text(req.body.name, 'Name', 80);
    const timezone = validTimezone(req.body.timezone);
    transaction(db, () => {
      db.prepare('UPDATE users SET name=?,timezone=? WHERE id=?').run(name, timezone, req.user.id);
      if (req.user.role === 'tutor' && name !== req.user.name) db.prepare("UPDATE profiles SET status='draft',review_note='Name changed; resubmit for review.' WHERE user_id=?").run(req.user.id);
    });
    res.json({ user: safeUser({ ...req.user, name, timezone }), message: 'Details updated.' });
  });
  app.patch('/api/account/notifications', auth(), (req, res) => {
    if (typeof req.body.reminders_email !== 'boolean' || typeof req.body.messages_email !== 'boolean') fail(400, 'Choose valid notification preferences.');
    db.prepare('UPDATE users SET reminders_email=?,messages_email=? WHERE id=?').run(req.body.reminders_email ? 1 : 0, req.body.messages_email ? 1 : 0, req.user.id);
    res.json({ message: 'Optional email preferences saved. Essential account and booking notices remain enabled.' });
  });
  app.post('/api/account/password', auth(), async (req, res) => {
    throttle(`change-password:${req.user.id}`, 8, 3600000);
    await reauthenticate(req);
    const hash = await hashPassword(password(req.body.newPassword));
    transaction(db, () => {
      db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(hash, req.user.id);
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(req.user.id);
      db.prepare('DELETE FROM account_tokens WHERE user_id=?').run(req.user.id);
      queueMail(req.user.email, 'Tutorly password changed', 'Your password changed. All devices have been signed out.');
    });
    res.clearCookie(sessionCookie, cookieOptions);
    res.json({ message: 'Password changed. Sign in again.' });
  });
  app.post('/api/account/email', auth(), async (req, res) => {
    throttle(`change-email:${req.user.id}`, 5, 3600000);
    await reauthenticate(req);
    const destination = email(req.body.email);
    if (!db.prepare('SELECT id FROM users WHERE email=?').get(destination)) accountToken(req.user, 'email', destination);
    queueMail(req.user.email, 'Email change requested', 'A change to your Tutorly email was requested. If this was not you, reset your password or contact support.');
    await flushMail();
    res.json({ message: 'If the new address is available, a verification link is on its way. Your current email stays active until verified.' });
  });
  app.get('/api/account/export', auth(), (req, res) => {
    res.attachment('tutorly-account.json').json({
      account: safeUser(req.user),
      profile: req.user.role === 'tutor' ? db.prepare('SELECT headline,bio,city,credentials,experience,status FROM profiles WHERE user_id=?').get(req.user.id) : null,
      offers: db.prepare('SELECT * FROM offers WHERE tutor_id=?').all(req.user.id),
      bookings: db.prepare('SELECT * FROM bookings WHERE student_id=? OR tutor_id=?').all(req.user.id, req.user.id),
      messages: db.prepare('SELECT * FROM messages WHERE sender_id=?').all(req.user.id),
      reviews: db.prepare('SELECT * FROM reviews WHERE student_id=?').all(req.user.id)
    });
  });
  app.post('/api/account/deactivate', auth(), async (req, res) => {
    await reauthenticate(req);
    if (req.user.role === 'admin' && db.prepare("SELECT COUNT(*) count FROM users WHERE role='admin' AND suspended=0").get().count <= 1) fail(409, 'The last active administrator cannot be deactivated.');
    if (db.prepare("SELECT id FROM bookings WHERE (student_id=? OR tutor_id=?) AND status IN ('pending','accepted','disputed') LIMIT 1").get(req.user.id, req.user.id)) fail(409, 'Resolve or cancel your open lessons before deactivating.');
    transaction(db, () => {
      db.prepare('UPDATE users SET suspended=1 WHERE id=?').run(req.user.id);
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(req.user.id);
      if (req.body.delete === true) {
        db.prepare("UPDATE users SET name='Deleted account',email=?,password_hash='disabled',mfa_secret=NULL WHERE id=?").run(`deleted-${token()}@example.invalid`, req.user.id);
        db.prepare("UPDATE profiles SET bio='',headline='Deleted account',city='',credentials='',status='rejected',credentials_verified=0,availability='[]',exceptions='[]' WHERE user_id=?").run(req.user.id);
        db.prepare('DELETE FROM credentials WHERE tutor_id=?').run(req.user.id);
        db.prepare("UPDATE messages SET body='[Removed by account deletion]' WHERE sender_id=?").run(req.user.id);
        db.prepare("UPDATE bookings SET message='' WHERE student_id=?").run(req.user.id);
        db.prepare("UPDATE reviews SET body='' WHERE student_id=?").run(req.user.id);
        db.prepare("UPDATE review_revisions SET body='' WHERE review_id IN (SELECT id FROM reviews WHERE student_id=?)").run(req.user.id);
        db.prepare('DELETE FROM favorites WHERE student_id=? OR tutor_id=?').run(req.user.id, req.user.id);
        db.prepare('DELETE FROM notifications WHERE user_id=?').run(req.user.id);
        db.prepare('DELETE FROM account_tokens WHERE user_id=?').run(req.user.id);
        db.prepare('DELETE FROM mail_queue WHERE recipient=?').run(req.user.email);
      }
      audit(req.user.id, req.body.delete ? 'account.anonymized' : 'account.deactivated', req.user.id);
    });
    res.clearCookie(sessionCookie, cookieOptions);
    res.json({ message: req.body.delete ? 'Account personal fields anonymized. Necessary lesson and audit records are retained under the privacy policy.' : 'Account deactivated. Contact support to restore access.' });
  });

  app.get('/api/tutors', (req, res) => {
    const filters = ["p.status='approved'", 'p.paused=0', 'u.suspended=0', 'u.verified=1', 'o.active=1'];
    const args = [];
    const like = value => `%${value.replace(/[\\%_]/g, '\\$&')}%`;
    if (req.query.q) {
      const q = like(text(req.query.q, 'Search', 150));
      filters.push(`(u.name LIKE ? ESCAPE '\\' OR o.subject LIKE ? ESCAPE '\\' OR o.specialty LIKE ? ESCAPE '\\' OR o.exam LIKE ? ESCAPE '\\' OR o.curriculum LIKE ? ESCAPE '\\' OR o.class_name LIKE ? ESCAPE '\\')`);
      args.push(q, q, q, q, q, q);
    }
    for (const [key, column] of [['subject', 'o.subject'], ['level', 'o.level'], ['exam', 'o.exam'], ['curriculum', 'o.curriculum'], ['class', 'o.class_name'], ['city', 'p.city']]) {
      if (req.query[key]) { filters.push(`${column} LIKE ? ESCAPE '\\'`); args.push(like(text(req.query[key], key, 100))); }
    }
    if (req.query.mode) { choice(req.query.mode, ['Online', 'In person'], 'format'); filters.push("(o.mode=? OR o.mode='Both')"); args.push(req.query.mode); }
    if (req.query.verified === '1') filters.push('p.credentials_verified=1');
    for (const [key, operator] of [['min', '>='], ['max', '<=']]) {
      if (req.query[key] !== undefined && req.query[key] !== '') { filters.push(`o.price_cents${operator}?`); args.push(number(Number(req.query[key]), 0, 2000, 'Price') * 100); }
    }
    let after, before;
    if (req.query.after || req.query.before) {
      after = Date.parse(instant(req.query.after)); before = Date.parse(instant(req.query.before));
      if (before <= after || before - after > 14 * 86400000) fail(400, 'Availability search requires a window of up to 14 days.');
      after = Math.max(after, Date.now() + leadHours * 3600000);
    }
    const rows = db.prepare(`SELECT p.*,u.name,u.demo,o.id offer_id,o.price_cents,o.duration,o.subject,o.specialty,o.exam,o.curriculum,o.class_name,o.level,o.mode
      FROM offers o JOIN profiles p ON p.user_id=o.tutor_id JOIN users u ON u.id=p.user_id WHERE ${filters.join(' AND ')} ORDER BY o.price_cents,o.id`).all(...args);
    const grouped = new Map();
    for (const row of rows) {
      if (after && !slots(row, row, req.user?.role === 'student' ? req.user.id : 0, after, before).length) continue;
      if (!grouped.has(row.user_id)) grouped.set(row.user_id, { ...publicProfile(row), matching: { id: row.offer_id, subject: row.subject, specialty: row.specialty, exam: row.exam, curriculum: row.curriculum, class_name: row.class_name, level: row.level, mode: row.mode, price_cents: row.price_cents, duration: row.duration }, matching_count: 0 });
      grouped.get(row.user_id).matching_count++;
    }
    let tutors = [...grouped.values()];
    const sort = req.query.sort || 'relevance';
    choice(sort, ['relevance', 'price_asc', 'price_desc', 'rating'], 'sort');
    if (sort === 'price_desc') tutors.sort((a, b) => b.matching.price_cents - a.matching.price_cents || a.id - b.id);
    else if (sort === 'rating') tutors.sort((a, b) => (b.rating || 0) - (a.rating || 0) || b.review_count - a.review_count || a.id - b.id);
    else if (sort === 'relevance') {
      const query = (req.query.q || '').toLowerCase();
      const score = t => !query ? 0 : [t.name, t.matching.subject, t.matching.specialty, t.matching.exam, t.matching.curriculum, t.matching.class_name].reduce((n, value) => n + (value.toLowerCase() === query ? 10 : value.toLowerCase().includes(query) ? 1 : 0), 0);
      tutors.sort((a, b) => score(b) - score(a) || a.id - b.id);
    }
    const page = Math.floor(number(Number(req.query.page || 1), 1, 100000, 'Page'));
    res.json({ total: tutors.length, page, pages: Math.ceil(tutors.length / 9), tutors: tutors.slice((page - 1) * 9, page * 9) });
  });
  app.get('/api/tutors/:id', (req, res) => {
    const p = profile(req.params.id, true);
    res.json({ ...publicProfile(p), offers: db.prepare('SELECT * FROM offers WHERE tutor_id=? AND active=1 ORDER BY price_cents').all(p.user_id),
      reviews: db.prepare(`SELECT r.id,r.rating,r.body,r.created_at,u.name FROM reviews r JOIN users u ON u.id=r.student_id JOIN bookings b ON b.id=r.booking_id
        WHERE r.tutor_id=? AND r.hidden=0 AND b.status='completed' ORDER BY r.created_at DESC LIMIT 50`).all(p.user_id) });
  });
  app.get('/api/tutors/:id/slots', (req, res) => {
    const p = profile(req.params.id, true);
    const offer = db.prepare('SELECT * FROM offers WHERE id=? AND tutor_id=? AND active=1').get(req.query.offer, p.user_id);
    if (!offer) fail(404, 'Offer not found.');
    res.json({ timezone: p.timezone, slots: slots(p, offer, req.user?.role === 'student' ? req.user.id : 0) });
  });
  app.get('/api/favorites', auth(['student']), (req, res) => res.json(db.prepare('SELECT tutor_id FROM favorites WHERE student_id=?').all(req.user.id).map(f => f.tutor_id)));
  app.put('/api/favorites/:id', auth(['student']), (req, res) => {
    const p = profile(req.params.id, true);
    db.prepare('INSERT OR IGNORE INTO favorites VALUES(?,?)').run(req.user.id, p.user_id);
    res.json({ message: 'Tutor saved.' });
  });
  app.delete('/api/favorites/:id', auth(['student']), (req, res) => {
    db.prepare('DELETE FROM favorites WHERE student_id=? AND tutor_id=?').run(req.user.id, req.params.id);
    res.json({ message: 'Tutor removed.' });
  });
  app.get('/api/tutor/profile', auth(['tutor']), (req, res) => {
    const p = db.prepare('SELECT * FROM profiles WHERE user_id=?').get(req.user.id);
    const credential = db.prepare('SELECT claim,state,note,evidence IS NOT NULL has_evidence FROM credentials WHERE tutor_id=?').get(req.user.id);
    res.json({ profile: p || null, offers: db.prepare('SELECT * FROM offers WHERE tutor_id=?').all(req.user.id), credential: credential || null });
  });
  app.put('/api/tutor/profile', auth(['tutor']), (req, res) => {
    const headline = text(req.body.headline, 'Headline', 120);
    const bio = text(req.body.bio, 'Biography', 3000);
    const city = text(req.body.city, 'City', 100);
    const claim = text(req.body.credentials, 'Qualifications', 1000);
    const experience = Math.floor(number(req.body.experience, 0, 60, 'Experience'));
    transaction(db, () => {
      const previous = db.prepare('SELECT * FROM profiles WHERE user_id=?').get(req.user.id);
      db.prepare(`INSERT INTO profiles(user_id,headline,bio,city,credentials,experience,status) VALUES(?,?,?,?,?,?,'draft')
        ON CONFLICT(user_id) DO UPDATE SET headline=excluded.headline,bio=excluded.bio,city=excluded.city,
        credentials=excluded.credentials,experience=excluded.experience,status='draft',review_note='',
        credentials_verified=CASE WHEN profiles.credentials=excluded.credentials THEN profiles.credentials_verified ELSE 0 END`)
        .run(req.user.id, headline, bio, city, claim, experience);
      if (!previous || previous.credentials !== claim) db.prepare(`INSERT INTO credentials(tutor_id,claim) VALUES(?,?)
        ON CONFLICT(tutor_id) DO UPDATE SET claim=excluded.claim,evidence=NULL,state='self_reported',note='',reviewed_by=NULL`).run(req.user.id, claim);
    });
    res.json({ message: 'Draft saved. Submit for review when your offers and availability are ready.' });
  });
  app.post('/api/tutor/submit', auth(['tutor']), (req, res) => {
    const p = profile(req.user.id);
    if (!db.prepare('SELECT id FROM offers WHERE tutor_id=? AND active=1 LIMIT 1').get(req.user.id) || !JSON.parse(p.availability).length) fail(400, 'Add at least one active offer and weekly availability before submitting.');
    db.prepare("UPDATE profiles SET status='pending',review_note='' WHERE user_id=?").run(req.user.id);
    res.json({ message: 'Application submitted. Review target: 2 business days.' });
  });
  app.patch('/api/tutor/pause', auth(['tutor']), (req, res) => {
    if (typeof req.body.paused !== 'boolean') fail(400, 'Invalid pause value.');
    db.prepare('UPDATE profiles SET paused=? WHERE user_id=?').run(req.body.paused ? 1 : 0, req.user.id);
    res.json({ message: req.body.paused ? 'New requests paused. Existing lessons remain unchanged.' : 'New requests enabled when your profile is approved.' });
  });
  app.put('/api/tutor/availability', auth(['tutor']), (req, res) => {
    profile(req.user.id);
    const value = validateAvailability(req.body);
    db.prepare('UPDATE profiles SET timezone=?,availability=?,exceptions=? WHERE user_id=?').run(value.timezone, JSON.stringify(value.windows), JSON.stringify(value.exceptions), req.user.id);
    res.json({ message: 'Availability saved. Accepted lessons are unchanged.' });
  });
  app.post('/api/tutor/offers', auth(['tutor']), (req, res) => {
    profile(req.user.id);
    if (db.prepare('SELECT COUNT(*) count FROM offers WHERE tutor_id=? AND active=1').get(req.user.id).count >= 20) fail(400, 'You can publish up to 20 active offers.');
    const result = db.prepare('INSERT INTO offers(tutor_id,subject,specialty,exam,curriculum,class_name,level,mode,price_cents,duration) VALUES(?,?,?,?,?,?,?,?,?,?)').run(req.user.id, ...offerInput(req.body));
    res.status(201).json({ id: Number(result.lastInsertRowid), message: 'Teaching offer added.' });
  });
  app.put('/api/tutor/offers/:id', auth(['tutor']), (req, res) => {
    if (!db.prepare('SELECT id FROM offers WHERE id=? AND tutor_id=?').get(req.params.id, req.user.id)) fail(404, 'Offer not found.');
    db.prepare('UPDATE offers SET subject=?,specialty=?,exam=?,curriculum=?,class_name=?,level=?,mode=?,price_cents=?,duration=? WHERE id=? AND tutor_id=?').run(...offerInput(req.body), req.params.id, req.user.id);
    res.json({ message: 'Offer updated. Existing bookings retain their agreed terms.' });
  });
  app.delete('/api/tutor/offers/:id', auth(['tutor']), (req, res) => {
    if (!db.prepare('UPDATE offers SET active=0 WHERE id=? AND tutor_id=?').run(req.params.id, req.user.id).changes) fail(404, 'Offer not found.');
    res.json({ message: 'Offer archived. Booking history is preserved.' });
  });
  app.put('/api/tutor/evidence', auth(['tutor']), express.raw({ type: 'application/pdf', limit: '2mb' }), (req, res) => {
    profile(req.user.id);
    if (!Buffer.isBuffer(req.body) || req.body.length < 8 || req.body.subarray(0, 5).toString() !== '%PDF-') fail(400, 'Upload a PDF document up to 2 MB.');
    if (!db.prepare("UPDATE credentials SET evidence=?,state='submitted',note='',reviewed_by=NULL WHERE tutor_id=?").run(req.body, req.user.id).changes) fail(400, 'Save your qualification claim first.');
    db.prepare('UPDATE profiles SET credentials_verified=0 WHERE user_id=?').run(req.user.id);
    res.json({ message: 'Private evidence submitted for review.' });
  });
  app.get('/api/credentials/:id/evidence', auth(), (req, res) => {
    if (req.user.role !== 'admin' && req.user.id !== Number(req.params.id)) fail(404, 'Evidence not found.');
    const credential = db.prepare('SELECT evidence FROM credentials WHERE tutor_id=?').get(req.params.id);
    if (!credential?.evidence) fail(404, 'Evidence not found.');
    if (req.user.role === 'admin') audit(req.user.id, 'credential.download', Number(req.params.id));
    res.set('Content-Security-Policy', "default-src 'none'; sandbox").attachment('qualification-evidence.pdf').type('application/pdf').send(Buffer.from(credential.evidence));
  });

  app.get('/api/bookings', auth(), (req, res) => {
    expire();
    res.json(db.prepare(`SELECT b.*,s.name student_name,t.name tutor_name FROM bookings b JOIN users s ON s.id=b.student_id JOIN users t ON t.id=b.tutor_id
      WHERE b.student_id=? OR b.tutor_id=? ORDER BY b.starts_at DESC LIMIT 200`).all(req.user.id, req.user.id));
  });
  app.post('/api/bookings', auth(['student']), (req, res) => {
    throttle(`booking:${req.user.id}`, 20, 3600000);
    const key = text(req.body.requestKey, 'Request key', 100);
    const existing = db.prepare('SELECT id FROM bookings WHERE student_id=? AND request_key=?').get(req.user.id, key);
    if (existing) return res.json({ id: existing.id, message: 'Lesson request already received.' });
    const offer = db.prepare('SELECT * FROM offers WHERE id=? AND active=1').get(req.body.offerId);
    if (!offer) fail(404, 'This teaching offer is no longer available.');
    const p = profile(offer.tutor_id, true);
    if (p.demo) fail(400, 'This is a sample profile and cannot receive real requests.');
    const mode = choice(req.body.mode, offer.mode === 'Both' ? ['Online', 'In person'] : [offer.mode], 'delivery format');
    const message = text(req.body.message, 'Learning goals', 1500);
    const starts = instant(req.body.startsAt);
    const id = transaction(db, () => {
      const ends = checkSlot(p, offer, starts, req.user.id);
      const responseBy = new Date(Math.min(Date.now() + responseHours * 3600000, Date.parse(starts))).toISOString();
      const result = db.prepare(`INSERT INTO bookings(student_id,tutor_id,offer_id,starts_at,ends_at,message,subject,price_cents,duration,mode,request_key,response_by,offer_snapshot)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(req.user.id, p.user_id, offer.id, starts, ends, message, `${offer.subject}: ${offer.specialty}`, Math.round(offer.price_cents * offer.duration / 60), offer.duration, mode, key, responseBy, JSON.stringify(offer));
      const id = Number(result.lastInsertRowid);
      event({ id }, req.user.id, 'requested');
      notify(p.user_id, 'New lesson request', `A learner requested a lesson. Respond within ${responseHours} hours or before the requested start.`, `booking:${id}`);
      notify(req.user.id, 'Lesson request sent', 'Your tutor must accept before the lesson is confirmed. Tutorly does not collect payment.', `booking:${id}`);
      return id;
    });
    res.status(201).json({ id, message: 'Request sent. It is not confirmed until your tutor accepts.' });
  });
  app.get('/api/bookings/:id', auth(), (req, res) => {
    const booking = getBooking(req);
    if (req.user.role === 'admin') audit(req.user.id, 'booking.inspect', booking.id);
    res.json({ booking,
      events: db.prepare('SELECT * FROM booking_events WHERE booking_id=? ORDER BY id').all(booking.id),
      messages: db.prepare('SELECT m.*,u.name FROM messages m JOIN users u ON u.id=m.sender_id WHERE booking_id=? ORDER BY id LIMIT 300').all(booking.id),
      proposals: db.prepare('SELECT * FROM reschedules WHERE booking_id=? ORDER BY id DESC').all(booking.id),
      review: db.prepare('SELECT * FROM reviews WHERE booking_id=?').get(booking.id) || null });
  });
  function classroomAccess(req) {
    const b = getBooking(req);
    if (!video.join || b.status !== 'accepted' || b.mode !== 'Online' ||
        db.prepare('SELECT 1 FROM users WHERE id IN (?,?) AND (suspended OR NOT verified)').get(b.student_id, b.tutor_id)) {
      fail(409, 'Video is unavailable for this lesson.');
    }
    const opensAt = Date.parse(b.starts_at) - 600000;
    const closesAt = Date.parse(b.ends_at) + 600000;
    return { b, opensAt, closesAt, available: Date.now() >= opensAt && Date.now() < closesAt };
  }
  const classroomRoute = '/api/bookings/:id/classroom';
  app.get(classroomRoute, auth(['student', 'tutor']), (req, res) => {
    if (!video.join) return res.json({ provider: 'off', available: false });
    const { opensAt, closesAt, available } = classroomAccess(req);
    res.json({ provider: video.provider, opensAt, closesAt, available });
  });
  app.post(classroomRoute, auth(['student', 'tutor']), async (req, res) => {
    const { b, closesAt, available } = classroomAccess(req);
    if (!available) fail(409, 'Join from 10 minutes before the lesson until 10 minutes after its end.');
    throttle(`video:${req.user.id}`, 10, 60000);
    const args = [b.id, b.starts_at, b.ends_at, video.provider];
    db.prepare('INSERT INTO classrooms VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING').run(...args, token().slice(0, 40));
    const { room } = db.prepare('SELECT room FROM classrooms WHERE booking_id=? AND starts_at=? AND ends_at=? AND provider=?').get(...args);
    let access;
    try {
      access = await video.join({ room, closesAt, userId: req.user.id, name: req.user.name, moderator: req.user.id === b.tutor_id });
    } catch {
      fail(503, 'The classroom could not open. Retry or contact your lesson partner in messages.');
    }
    const current = classroomAccess(req);
    if (!current.available || current.b.starts_at !== b.starts_at || current.closesAt !== closesAt) fail(409, 'Lesson changed. Refresh and try again.');
    res.json(access);
  });
  app.post('/api/bookings/:id/action', auth(['student', 'tutor']), (req, res) => {
    const booking = getBooking(req);
    const action = choice(req.body.action, ['accept', 'decline', 'withdraw', 'cancel', 'complete', 'dispute'], 'lesson action');
    const reason = text(req.body.reason || '', 'Reason', 1000, ['decline', 'cancel', 'dispute'].includes(action));
    const isTutor = req.user.id === booking.tutor_id;
    const nextState = { accept: 'accepted', decline: 'declined', withdraw: 'withdrawn', cancel: 'cancelled', complete: 'completed', dispute: 'disputed' }[action];
    if ((['accept', 'decline', 'complete'].includes(action) && !isTutor) || (['withdraw', 'dispute'].includes(action) && isTutor)) fail(403, 'You cannot perform this lesson action.');
    if (['accept', 'decline', 'withdraw'].includes(action) && booking.status !== 'pending') fail(409, 'This request is no longer pending.');
    if (['cancel', 'complete'].includes(action) && booking.status !== 'accepted') fail(409, 'This lesson is not accepted.');
    if (action === 'complete' && Date.parse(booking.ends_at) > Date.now()) fail(409, 'Completion is available after the scheduled end.');
    if (action === 'dispute' && (booking.status !== 'completed' || Date.now() > Date.parse(booking.ends_at) + 7 * 86400000)) fail(409, 'Report non-delivery within 7 days of a completed lesson.');
    transaction(db, () => {
      if (action === 'accept') {
        const p = profile(booking.tutor_id);
        if (p.suspended || !p.verified) fail(409, 'The tutor account is unavailable.');
        if (Date.parse(booking.starts_at) <= Date.now() || !withinAvailability(p, Date.parse(booking.starts_at), Date.parse(booking.ends_at))) fail(409, 'The requested time is no longer available.');
        if (conflict(booking.tutor_id, booking.student_id, booking.starts_at, booking.ends_at, booking.id)) fail(409, 'This lesson conflicts with an accepted lesson.');
      }
      db.prepare('UPDATE bookings SET status=?,reason=? WHERE id=?').run(nextState, reason, booking.id);
      if (['cancel', 'complete'].includes(action)) db.prepare("UPDATE reschedules SET status='withdrawn' WHERE booking_id=? AND status='proposed'").run(booking.id);
      event(booking, req.user.id, nextState, reason);
      if (action === 'dispute') db.prepare("INSERT INTO reports(reporter_id,target_type,target_id,reason) VALUES(?,'booking',?,?)").run(req.user.id, booking.id, reason);
      notify(isTutor ? booking.student_id : booking.tutor_id, `Lesson ${nextState}`, 'Your lesson status changed. View the details in your private workspace.', `booking:${booking.id}`);
    });
    res.json({ message: `Lesson ${nextState}.` });
  });
  app.post('/api/bookings/:id/messages', auth(['student', 'tutor']), (req, res) => {
    const booking = getBooking(req);
    throttle(`message:${req.user.id}`, 40, 60000);
    if (!['pending', 'accepted', 'completed', 'disputed'].includes(booking.status)) fail(409, 'Messaging is closed for this lesson.');
    if (db.prepare(`SELECT r.id FROM reports r JOIN messages m ON m.id=r.target_id WHERE r.target_type='message' AND r.state='open' AND m.booking_id=? LIMIT 1`).get(booking.id)) fail(403, 'Messaging is paused while an abuse report is reviewed.');
    const body = text(req.body.body, 'Message', 2000);
    db.prepare('INSERT INTO messages(booking_id,sender_id,body) VALUES(?,?,?)').run(booking.id, req.user.id, body);
    notify(req.user.id === booking.tutor_id ? booking.student_id : booking.tutor_id, 'New lesson message', 'You have a new private message. Open your lesson to read it.', `booking:${booking.id}`);
    res.status(201).json({ message: 'Message sent.' });
  });
  app.post('/api/bookings/:id/reschedule', auth(['student', 'tutor']), (req, res) => {
    const booking = getBooking(req);
    if (booking.status !== 'accepted') fail(409, 'Only accepted lessons can be rescheduled.');
    const starts = instant(req.body.startsAt);
    transaction(db, () => {
      const p = profile(booking.tutor_id);
      if (p.suspended || !p.verified) fail(409, 'The tutor account is unavailable.');
      const ends = checkSlot(p, booking, starts, booking.student_id, booking.id);
      if (db.prepare("SELECT id FROM reschedules WHERE booking_id=? AND status='proposed'").get(booking.id)) fail(409, 'There is already an open reschedule proposal.');
      const expires = new Date(Math.min(Date.now() + 24 * 3600000, Date.parse(booking.starts_at), Date.parse(starts))).toISOString();
      if (Date.parse(expires) <= Date.now()) fail(409, 'The original lesson has already started.');
      db.prepare('INSERT INTO reschedules(booking_id,proposer_id,starts_at,ends_at,expires) VALUES(?,?,?,?,?)').run(booking.id, req.user.id, starts, ends, expires);
      event(booking, req.user.id, 'reschedule proposed', starts);
      notify(req.user.id === booking.tutor_id ? booking.student_id : booking.tutor_id, 'Reschedule proposed', 'The original time remains confirmed until you accept the new time.', `booking:${booking.id}`);
    });
    res.status(201).json({ message: 'Proposal sent. The original time remains confirmed.' });
  });
  app.post('/api/bookings/:id/reschedule/:proposal', auth(['student', 'tutor']), (req, res) => {
    const booking = getBooking(req);
    const proposal = db.prepare("SELECT * FROM reschedules WHERE id=? AND booking_id=? AND status='proposed'").get(req.params.proposal, booking.id);
    if (!proposal || booking.status !== 'accepted') fail(409, 'This proposal is no longer available.');
    const action = choice(req.body.action, ['accept', 'decline', 'withdraw'], 'proposal action');
    if ((action === 'withdraw') !== (proposal.proposer_id === req.user.id)) fail(403, 'Only the other participant can accept or decline.');
    transaction(db, () => {
      if (action === 'accept') {
        const p = profile(booking.tutor_id);
        if (p.suspended || !p.verified) fail(409, 'The tutor account is unavailable.');
        checkSlot(p, booking, proposal.starts_at, booking.student_id, booking.id);
        db.prepare('UPDATE bookings SET starts_at=?,ends_at=? WHERE id=?').run(proposal.starts_at, proposal.ends_at, booking.id);
        db.prepare("DELETE FROM notifications WHERE reference=?").run(`reminder:${booking.id}`);
      }
      db.prepare('UPDATE reschedules SET status=? WHERE id=?').run({ accept: 'accepted', decline: 'declined', withdraw: 'withdrawn' }[action], proposal.id);
      event(booking, req.user.id, `reschedule ${action}`, proposal.starts_at);
      notify(req.user.id === booking.tutor_id ? booking.student_id : booking.tutor_id, `Reschedule ${action}`, 'Check the confirmed lesson time in your workspace.', `booking:${booking.id}`);
    });
    res.json({ message: `Reschedule ${action}.` });
  });
  app.put('/api/bookings/:id/review', auth(['student']), (req, res) => {
    const booking = getBooking(req);
    if (booking.student_id !== req.user.id || booking.status !== 'completed') fail(403, 'Only your completed lessons are eligible for reviews.');
    const rating = choice(req.body.rating, [1, 2, 3, 4, 5], 'rating');
    const body = text(req.body.body || '', 'Review', 1500, false);
    const existing = db.prepare('SELECT * FROM reviews WHERE booking_id=?').get(booking.id);
    if (existing && (Date.now() > Date.parse(`${existing.created_at}Z`) + 7 * 86400000 || existing.hidden)) fail(409, 'Review editing is available for 7 days unless moderated.');
    transaction(db, () => {
      if (existing) db.prepare('INSERT INTO review_revisions(review_id,rating,body) VALUES(?,?,?)').run(existing.id, existing.rating, existing.body);
      db.prepare(`INSERT INTO reviews(booking_id,student_id,tutor_id,rating,body) VALUES(?,?,?,?,?)
        ON CONFLICT(booking_id) DO UPDATE SET rating=excluded.rating,body=excluded.body`).run(booking.id, req.user.id, booking.tutor_id, rating, body);
      event(booking, req.user.id, existing ? 'review edited' : 'review added');
    });
    res.json({ message: 'Review saved.' });
  });
  app.post('/api/reports', auth(), (req, res) => {
    throttle(`report:${req.user.id}`, 10, 3600000);
    const type = choice(req.body.type, ['profile', 'booking', 'message', 'review', 'support'], 'report type');
    const target = Math.floor(number(req.body.targetId || req.user.id, 1, Number.MAX_SAFE_INTEGER, 'Target'));
    if (type === 'booking') {
      const b = db.prepare('SELECT * FROM bookings WHERE id=?').get(target);
      if (!b || ![b.student_id, b.tutor_id].includes(req.user.id)) fail(404, 'Lesson not found.');
    } else if (type === 'message') {
      const m = db.prepare('SELECT b.student_id,b.tutor_id FROM messages m JOIN bookings b ON b.id=m.booking_id WHERE m.id=?').get(target);
      if (!m || ![m.student_id, m.tutor_id].includes(req.user.id)) fail(404, 'Message not found.');
    } else if (type === 'profile') profile(target, true);
    else if (type === 'review' && !db.prepare('SELECT id FROM reviews WHERE id=? AND hidden=0').get(target)) fail(404, 'Review not found.');
    const reason = text(req.body.reason, 'Report details', 2000);
    db.prepare('INSERT INTO reports(reporter_id,target_type,target_id,reason) VALUES(?,?,?,?)').run(req.user.id, type, target, reason);
    res.status(201).json({ message: 'Report submitted. An administrator will review it. For urgent physical danger, contact local emergency services.' });
  });
  app.get('/api/notifications', auth(), (req, res) => res.json(db.prepare('SELECT * FROM notifications WHERE user_id=? ORDER BY id DESC LIMIT 100').all(req.user.id)));
  app.post('/api/notifications/read', auth(), (req, res) => {
    db.prepare('UPDATE notifications SET seen=1 WHERE user_id=?').run(req.user.id);
    res.json({ message: 'Notifications marked as read.' });
  });

  app.get('/api/admin', ...admin, (req, res) => {
    const q = text(req.query.q || '', 'Search', 100, false);
    res.json({
      profiles: db.prepare('SELECT p.*,u.name,u.email,u.suspended FROM profiles p JOIN users u ON u.id=p.user_id WHERE u.demo=0 ORDER BY p.status,p.user_id DESC LIMIT 100').all(),
      credentials: db.prepare('SELECT c.tutor_id,c.claim,c.state,c.note,c.evidence IS NOT NULL has_evidence,u.name FROM credentials c JOIN users u ON u.id=c.tutor_id ORDER BY c.state LIMIT 100').all(),
      reports: db.prepare('SELECT r.*,u.name reporter FROM reports r JOIN users u ON u.id=r.reporter_id ORDER BY r.id DESC LIMIT 100').all(),
      users: db.prepare("SELECT id,name,email,role,suspended,verified FROM users WHERE demo=0 AND (name LIKE ? OR email LIKE ?) ORDER BY id DESC LIMIT 100").all(`%${q}%`, `%${q}%`),
      bookings: db.prepare(`SELECT b.*,s.name student_name,t.name tutor_name FROM bookings b JOIN users s ON s.id=b.student_id JOIN users t ON t.id=b.tutor_id
        WHERE s.name LIKE ? OR t.name LIKE ? OR CAST(b.id AS TEXT)=? ORDER BY b.id DESC LIMIT 100`).all(`%${q}%`, `%${q}%`, q),
      audit: db.prepare('SELECT a.*,u.name actor FROM audit_log a LEFT JOIN users u ON u.id=a.actor_id ORDER BY a.id DESC LIMIT 100').all(),
      metrics: {
        tutors: db.prepare("SELECT COUNT(*) count FROM users WHERE role='tutor' AND demo=0").get().count,
        learners: db.prepare("SELECT COUNT(*) count FROM users WHERE role='student' AND demo=0").get().count,
        bookings: db.prepare('SELECT status,COUNT(*) count FROM bookings GROUP BY status').all(),
        pendingMail: db.prepare('SELECT COUNT(*) count FROM mail_queue').get().count
      },
      categories: categories(), settings: { leadHours, responseHours }
    });
  });
  app.post('/api/admin/profiles/:id', ...admin, (req, res) => {
    const p = profile(req.params.id);
    const status = choice(req.body.status, ['approved', 'changes_requested', 'rejected'], 'profile status');
    const note = text(req.body.reason || '', 'Review feedback', 1000, status !== 'approved');
    if (status === 'approved' && (!db.prepare('SELECT id FROM offers WHERE tutor_id=? AND active=1 LIMIT 1').get(p.user_id) || !JSON.parse(p.availability).length)) fail(400, 'Tutor requires an active offer and availability.');
    transaction(db, () => {
      db.prepare('UPDATE profiles SET status=?,review_note=? WHERE user_id=?').run(status, note, p.user_id);
      audit(req.user.id, `profile.${status}`, p.user_id, note);
      notify(p.user_id, `Tutor profile ${status.replace('_', ' ')}`, note || 'Your profile is now discoverable.', 'dashboard');
    });
    res.json({ message: 'Profile review recorded.' });
  });
  app.post('/api/admin/credentials/:id', ...admin, (req, res) => {
    const c = db.prepare('SELECT * FROM credentials WHERE tutor_id=?').get(req.params.id);
    if (!c) fail(404, 'Qualification not found.');
    const state = choice(req.body.state, ['verified', 'clarification', 'rejected'], 'qualification decision');
    const note = text(req.body.reason, 'Evidence-review reason', 1000);
    if (state === 'verified' && !c.evidence) fail(400, 'Evidence is required before verification.');
    transaction(db, () => {
      db.prepare('UPDATE credentials SET state=?,note=?,reviewed_by=? WHERE tutor_id=?').run(state, note, req.user.id, c.tutor_id);
      db.prepare('UPDATE profiles SET credentials_verified=? WHERE user_id=?').run(state === 'verified' ? 1 : 0, c.tutor_id);
      audit(req.user.id, `credential.${state}`, c.tutor_id, note);
      notify(c.tutor_id, `Qualification ${state}`, note, 'dashboard');
    });
    res.json({ message: 'Qualification review recorded.' });
  });
  app.post('/api/admin/users/:id', ...admin, (req, res) => {
    const user = db.prepare('SELECT * FROM users WHERE id=? AND demo=0').get(req.params.id);
    if (!user) fail(404, 'Account not found.');
    if (typeof req.body.suspended !== 'boolean') fail(400, 'Invalid account status.');
    const reason = text(req.body.reason, 'Reason', 1000);
    if (req.body.suspended && user.role === 'admin' && db.prepare("SELECT COUNT(*) count FROM users WHERE role='admin' AND suspended=0").get().count <= 1) fail(409, 'The last active administrator cannot be suspended.');
    transaction(db, () => {
      db.prepare('UPDATE users SET suspended=? WHERE id=?').run(req.body.suspended ? 1 : 0, user.id);
      if (req.body.suspended) db.prepare('DELETE FROM sessions WHERE user_id=?').run(user.id);
      audit(req.user.id, req.body.suspended ? 'account.suspended' : 'account.restored', user.id, reason);
      queueMail(user.email, req.body.suspended ? 'Tutorly account suspended' : 'Tutorly account restored', `${reason}\nAppeal through the support page: ${appUrl}/#support`);
      if (req.body.suspended) {
        for (const b of db.prepare("SELECT * FROM bookings WHERE (student_id=? OR tutor_id=?) AND status IN ('pending','accepted')").all(user.id, user.id)) {
          notify(user.id === b.tutor_id ? b.student_id : b.tutor_id, 'Account suspension affects a lesson', 'Contact support or cancel this lesson. It has not been silently cancelled.', `booking:${b.id}`);
        }
      }
    });
    res.json({ message: 'Account status changed. Review affected lessons below.' });
  });
  app.post('/api/admin/bookings/:id', ...admin, (req, res) => {
    const booking = getBooking(req);
    const state = choice(req.body.status, ['cancelled', 'completed', 'non_delivery'], 'support outcome');
    const reason = text(req.body.reason, 'Support decision', 1500);
    if (state === 'completed' && (booking.status !== 'disputed' || Date.parse(booking.ends_at) > Date.now())) fail(409, 'Only an ended disputed lesson can be resolved as completed.');
    if (state === 'non_delivery' && booking.status !== 'disputed') fail(409, 'Only disputed lessons can be resolved as non-delivery.');
    if (state === 'cancelled' && !['pending', 'accepted', 'disputed'].includes(booking.status)) fail(409, 'This lesson is already closed.');
    transaction(db, () => {
      db.prepare('UPDATE bookings SET status=?,reason=? WHERE id=?').run(state, reason, booking.id);
      db.prepare("UPDATE reschedules SET status='withdrawn' WHERE booking_id=? AND status='proposed'").run(booking.id);
      event(booking, req.user.id, `support: ${state}`, reason);
      audit(req.user.id, `booking.${state}`, booking.id, reason);
      notify(booking.student_id, `Lesson ${state}`, 'Support resolved your lesson. View the decision in your workspace.', `booking:${booking.id}`);
      notify(booking.tutor_id, `Lesson ${state}`, 'Support resolved your lesson. View the decision in your workspace.', `booking:${booking.id}`);
    });
    res.json({ message: 'Support decision recorded.' });
  });
  app.post('/api/admin/reports/:id', ...admin, (req, res) => {
    const report = db.prepare('SELECT * FROM reports WHERE id=?').get(req.params.id);
    if (!report) fail(404, 'Report not found.');
    const resolution = text(req.body.reason, 'Resolution', 1500);
    db.prepare("UPDATE reports SET state='resolved',resolution=? WHERE id=?").run(resolution, report.id);
    audit(req.user.id, 'report.resolved', report.id, resolution);
    notify(report.reporter_id, 'Support report resolved', resolution, 'dashboard');
    res.json({ message: 'Report resolved. Any separate moderation or booking action must be recorded explicitly.' });
  });
  app.post('/api/admin/reviews/:id', ...admin, (req, res) => {
    const reason = text(req.body.reason, 'Moderation reason', 1000);
    if (typeof req.body.hidden !== 'boolean') fail(400, 'Invalid review visibility.');
    if (!db.prepare('UPDATE reviews SET hidden=? WHERE id=?').run(req.body.hidden ? 1 : 0, req.params.id).changes) fail(404, 'Review not found.');
    audit(req.user.id, 'review.visibility', Number(req.params.id), reason);
    res.json({ message: 'Review visibility updated. Its contents were not rewritten.' });
  });
  app.post('/api/admin/categories', ...admin, (req, res) => {
    const name = text(req.body.name, 'Subject', 80);
    db.prepare('INSERT OR IGNORE INTO categories VALUES(?)').run(name);
    audit(req.user.id, 'category.added', 0, name);
    res.json({ message: 'Subject added.' });
  });
  app.post('/api/admin/settings', ...admin, (req, res) => {
    const lead = number(req.body.leadHours, 0, 168, 'Lead hours');
    const response = number(req.body.responseHours, 1, 72, 'Response hours');
    transaction(db, () => {
      db.prepare("INSERT INTO settings VALUES('leadHours',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(lead));
      db.prepare("INSERT INTO settings VALUES('responseHours',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(response));
      audit(req.user.id, 'settings.scheduling', 0, `Lead: ${lead}; response: ${response}`);
    });
    leadHours = lead; responseHours = response;
    res.json({ message: 'Scheduling defaults updated. Existing requests keep their deadlines.' });
  });
  app.get('/api/admin/metrics', ...admin, (req, res) => {
    res.attachment('tutorly-metrics.json').json({
      accounts: db.prepare('SELECT role,COUNT(*) count FROM users WHERE demo=0 GROUP BY role').all(),
      lessons: db.prepare('SELECT status,COUNT(*) count FROM bookings GROUP BY status').all(),
      supply: db.prepare("SELECT o.subject,o.level,COUNT(*) offers FROM offers o JOIN profiles p ON p.user_id=o.tutor_id JOIN users u ON u.id=p.user_id WHERE o.active=1 AND p.status='approved' AND u.demo=0 GROUP BY o.subject,o.level").all()
    });
  });
  app.use('/api', (req, res) => res.status(404).json({ error: 'Endpoint not found.' }));
  app.use(express.static(ROOT, { index: 'index.html', maxAge: production ? '1h' : 0 }));
  app.get('/{*path}', (req, res) => res.sendFile(resolve(ROOT, 'index.html')));
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    const status = error.status || (error.code?.startsWith('SQLITE_CONSTRAINT') ? 409 : 500);
    res.status(status).json({ error: status === 500 ? 'Something went wrong. Please try again.' : status === 413 ? 'The request is too large.' : error.message });
    if (status === 500) console.error('Request failed:', error.code || error.name);
  });
  return app;
}

