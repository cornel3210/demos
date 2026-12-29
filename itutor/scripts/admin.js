import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { openStore } from '../lib/store.js';
import { email, text, password, hashPassword, newMfaSecret, encrypt, totp } from '../lib/security.js';
import { encryptionKey } from '../lib/config.js';

if (existsSync('.env')) process.loadEnvFile();
const address = email(process.env.ADMIN_EMAIL);
const name = text(process.env.ADMIN_NAME, 'Administrator name', 80);
const secret = newMfaSecret();
const hash = await hashPassword(password(process.env.ADMIN_PASSWORD));
const db = openStore(resolve(process.env.DATABASE_PATH || 'data/itutor.sqlite'));
try {
  if (db.prepare('SELECT id FROM users WHERE email=?').get(address)) throw new Error('An account with that email already exists; it was not modified.');
  db.prepare("INSERT INTO users(name,email,password_hash,role,verified,mfa_secret) VALUES(?,?,?,'admin',1,?)")
    .run(name, address, hash, encrypt(secret, encryptionKey()));
  console.log('Administrator created. Enroll this secret in your authenticator and keep a secure recovery copy:');
  console.log(secret);
  console.log(totp(secret, address).toString());
  console.log('Remove ADMIN_PASSWORD from your environment/.env after provisioning. No public registration can create an administrator.');
} finally { db.close(); }
