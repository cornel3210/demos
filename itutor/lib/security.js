import { randomBytes, scrypt, timingSafeEqual, createHash, createCipheriv, createDecipheriv } from 'node:crypto';
import * as OTPAuth from 'otpauth';
import { promisify } from 'node:util';

const derive = promisify(scrypt);
export const token = () => randomBytes(32).toString('hex');
export const digest = value => createHash('sha256').update(value).digest('hex');
export function equal(a, b) {
  return typeof a === 'string' && typeof b === 'string' &&
    Buffer.byteLength(a) === Buffer.byteLength(b) &&
    timingSafeEqual(Buffer.from(a), Buffer.from(b));
}
export async function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const hash = await derive(password, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return `scrypt:${salt}:${hash.toString('hex')}`;
}
export async function checkPassword(password, encoded) {
  const [algorithm, salt, expected] = encoded.split(':');
  if (algorithm !== 'scrypt' || !salt || !expected) return false;
  const actual = await derive(password, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return equal(actual.toString('hex'), expected);
}
export function cookies(req) {
  const result = {};
  for (const entry of (req.headers.cookie || '').split(';')) {
    const index = entry.indexOf('=');
    if (index > 0) {
      try { result[entry.slice(0, index).trim()] = decodeURIComponent(entry.slice(index + 1)); } catch {}
    }
  }
  return result;
}
export function text(value, label, max = 200, required = true) {
  if (typeof value !== 'string' || value.length > max || (required && !value.trim())) {
    throw Object.assign(new Error(`${label} is required and must be at most ${max} characters.`), { status: 400 });
  }
  return value.trim();
}
export function email(value) {
  const result = text(value, 'Email', 254).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(result)) throw Object.assign(new Error('Enter a valid email address.'), { status: 400 });
  return result;
}
export function password(value) {
  if (typeof value !== 'string' || value.length < 12 || value.length > 128) {
    throw Object.assign(new Error('Use a password between 12 and 128 characters.'), { status: 400 });
  }
  return value;
}
export function choice(value, options, label) {
  if (!options.includes(value)) throw Object.assign(new Error(`Invalid ${label}.`), { status: 400 });
  return value;
}
export function number(value, min, max, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw Object.assign(new Error(`${label} must be between ${min} and ${max}.`), { status: 400 });
  }
  return value;
}
export function encrypt(value, key) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', Buffer.from(key, 'hex'), iv);
    const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return `${iv.toString('hex')}.${cipher.getAuthTag().toString('hex')}.${data.toString('hex')}`;
  }
  export function decrypt(value, key) {
    const [iv, tag, data] = value.split('.');
    const cipher = createDecipheriv('aes-256-gcm', Buffer.from(key, 'hex'), Buffer.from(iv, 'hex'));
    cipher.setAuthTag(Buffer.from(tag, 'hex'));
    return Buffer.concat([cipher.update(Buffer.from(data, 'hex')), cipher.final()]).toString('utf8');
  }
  export function totp(secret, label = 'Administrator') {
    return new OTPAuth.TOTP({ issuer: 'Tutorly', label, algorithm: 'SHA1', digits: 6, period: 30, secret });
  }
  export const newMfaSecret = () => new OTPAuth.Secret({ size: 20 }).base32;

  export function validTimezone(value) {
    const zone = text(value, 'Time zone', 100);
    try { new Intl.DateTimeFormat('en', { timeZone: zone }); } catch {
      throw Object.assign(new Error('Invalid time zone.'), { status: 400 });
    }
    return zone;
  }

  export function transaction(db, work) {
    db.exec('BEGIN IMMEDIATE');
    try { const result = work(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
