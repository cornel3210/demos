import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';

export function encryptionKey() {
  if (process.env.MFA_ENCRYPTION_KEY) {
    if (!/^[a-f0-9]{64}$/i.test(process.env.MFA_ENCRYPTION_KEY)) throw new Error('Invalid MFA_ENCRYPTION_KEY.');
    return process.env.MFA_ENCRYPTION_KEY;
  }
  if (process.env.NODE_ENV === 'production') throw new Error('Production requires MFA_ENCRYPTION_KEY.');
  mkdirSync('data', { recursive: true });
  const path = resolve('data', 'mfa.key');
  if (!existsSync(path)) writeFileSync(path, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
  return readFileSync(path, 'utf8').trim();
}
