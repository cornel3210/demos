import { existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';

if (existsSync('.env')) process.loadEnvFile();
const source = resolve(process.env.DATABASE_PATH || 'data/itutor.sqlite');
if (!existsSync(source)) throw new Error('Database does not exist. Start the application first.');
mkdirSync('data/backups', { recursive: true });
const destination = resolve('data/backups', `itutor-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`);
const db = new DatabaseSync(source);
try {
  await backup(db, destination);
  const check = new DatabaseSync(destination, { readOnly: true });
  try {
    const integrity = check.prepare('PRAGMA integrity_check').get();
    if (integrity.integrity_check !== 'ok') throw new Error('Backup integrity check failed.');
  } finally { check.close(); }
  console.log(`Verified backup created: ${destination}`);
} finally { db.close(); }
