import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import nodemailer from 'nodemailer';
import { createClassroom } from '@tutorly/classroom';
import { createApp } from './lib/app.js';
import { openStore } from './lib/store.js';
import { encryptionKey } from './lib/config.js';

if (existsSync('.env')) process.loadEnvFile();
const production = process.env.NODE_ENV === 'production';
const appUrl = process.env.APP_URL || 'http://localhost:3000';
if (production && (!appUrl.startsWith('https://') || !process.env.SMTP_URL || !process.env.MAIL_FROM || !process.env.OPERATOR_NAME || !process.env.SUPPORT_EMAIL || !/^[a-f0-9]{64}$/i.test(process.env.MFA_ENCRYPTION_KEY || ''))) {
  throw new Error('Production requires HTTPS APP_URL, SMTP_URL, MAIL_FROM, OPERATOR_NAME, SUPPORT_EMAIL and a 64-character hex MFA_ENCRYPTION_KEY.');
}
const db = openStore(resolve(process.env.DATABASE_PATH || 'data/itutor.sqlite'), process.env.DEMO_DATA !== '0');
const transport = process.env.SMTP_URL ? nodemailer.createTransport(process.env.SMTP_URL) : null;
const app = createApp({
  video: createClassroom(process.env),
  db, appUrl, production, mfaKey: encryptionKey(),
  trustProxy: process.env.TRUST_PROXY === '1' ? 1 : false,
  leadHours: Number(process.env.BOOKING_LEAD_HOURS || 12),
  responseHours: Number(process.env.RESPONSE_HOURS || 24),
  operatorName: process.env.OPERATOR_NAME || '', supportEmail: process.env.SUPPORT_EMAIL || '',
  sendMail: async ({ to, subject, body }) => {
    if (transport) await transport.sendMail({ from: process.env.MAIL_FROM, to, subject, text: body });
    else console.log(`\n[Development email] To: ${to}\n${subject}\n${body}\n`);
  }
});
const port = Number(process.env.PORT || 3000);
const server = app.listen(port, '127.0.0.1', () => console.log(`Tutorly: ${appUrl}\nMarket: Romania / RON\nCreate an administrator: set ADMIN_EMAIL, ADMIN_NAME, ADMIN_PASSWORD, then npm run admin.`));
server.on('error', error => {
  console.error(`Unable to start Tutorly (${error.code}). Set PORT and APP_URL to an available matching port.`);
  db.close();
  process.exit(1);
});
const tick = setInterval(() => app.locals.tick().catch(() => console.error('Background delivery failed; retry scheduled.')), 30000);
tick.unref();
function shutdown() { clearInterval(tick); server.close(() => { db.close(); process.exit(0); }); }
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
