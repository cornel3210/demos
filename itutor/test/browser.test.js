import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';
import { createApp } from '../lib/app.js';
import { openStore } from '../lib/store.js';
import { createClassroom } from '@tutorly/classroom';
import { hashPassword, token, newMfaSecret, encrypt, totp } from '../lib/security.js';

const require = createRequire(import.meta.url);
const PASSWORD = 'browser test long passphrase';
test('desktop/mobile, learner, tutor and administrator browser journeys', { timeout: 120000 }, async t => {
  const db = openStore(':memory:', true);
  const key = token();
  const secret = newMfaSecret();
  db.prepare("INSERT INTO users(name,email,password_hash,role,verified,mfa_secret) VALUES('Admin','admin@browser.test',?,'admin',1,?)").run(await hashPassword(PASSWORD), encrypt(secret, key));
  const mail = [];
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const video = createClassroom({ VIDEO_PROVIDER: 'daily', DAILY_API_KEY: 'fixture' }, async (url, options) => {
    if (options.method === 'GET') return new Response(null, { status: 404 });
    const { name, properties } = JSON.parse(options.body);
    return Response.json(name ? { name, privacy: 'private', url: `https://test.daily.co/${name}`, config: properties } : { token: 'test-ticket' });
  });
  const app = createApp({ db, video, appUrl: base, mfaKey: key, leadHours: 0, sendMail: async message => mail.push(message) });
  server.on('request', (req, res) => {
    if (req.url === '/test-axe.js') {
      res.setHeader('Content-Type', 'application/javascript');
      res.end(readFileSync(require.resolve('axe-core/axe.min.js')));
    } else app(req, res);
  });
  const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || 'msedge', headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1050 }, timezoneId: 'Europe/Bucharest' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  async function route(path) {
    await page.goto(`${base}/#${path}`);
    await page.waitForFunction(() => !document.querySelector('.loading'));
  }
  async function auth(address, role) {
    await page.getByRole('button', { name: /Get started/ }).click();
    await page.locator(`input[name=role][value="${role}"]`).check();
    await page.locator('#dialog input[name=name]').fill(role === 'tutor' ? 'Real Tutor' : 'Real Learner');
    await page.locator('#dialog input[name=email]').fill(address);
    await page.locator('#dialog input[name=password]').fill(PASSWORD);
    await page.locator('#dialog input[name=adult]').check();
    await page.locator('#dialog input[name=consent]').check();
    await page.getByRole('button', { name: 'Create account' }).click();
    await page.waitForFunction(() => document.querySelector('#dialog input[name=code]'));
    const link = mail.find(m => m.to === address)?.body.match(/token=([a-f0-9]+)/)?.[1];
    assert.ok(link);
    await page.keyboard.press('Escape');
    await route(`verify?token=${link}`);
    await page.getByRole('button', { name: 'Verify email', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('#dialog input[name=code]'));
    await page.locator('#dialog input[name=email]').fill(address);
    await page.locator('#dialog input[name=password]').fill(PASSWORD);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByRole('heading', { name: 'Welcome back, Real.' }).waitFor();
  }
  try {
    await t.test('discovery, filters, sample profiles, accessible desktop and mobile', async () => {
      await route('find');
      assert.equal(await page.locator('.tutor-card').count(), 9);
      await page.locator('.pagination').getByRole('button', { name: 'Next' }).click();
      await page.getByRole('link', { name: 'Adrian Luca' }).waitFor();
      await page.locator('.subject-strip').getByRole('button', { name: 'Mathematics' }).click();
      await page.waitForFunction(() => document.querySelector('.results-toolbar')?.textContent.includes('4 tutors'));
      await page.locator('.tutor-card').filter({ hasText: 'Ana Popescu' }).getByRole('link', { name: /View tutor/ }).click();
      await page.getByRole('heading', { name: 'Ana Popescu' }).waitFor();
      assert.equal(await page.getByRole('button', { name: /Request a lesson/ }).isDisabled(), true);
      assert.ok(await page.locator('#startsAt option').count() > 1);
      await route('find');
      await page.addScriptTag({ url: `${base}/test-axe.js` });
      const accessibility = await page.evaluate(async () => {
        const { violations } = await axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'] } });
        return violations.map(v => ({ id: v.id, impact: v.impact, nodes: v.nodes.map(n => n.target.join(' ')) }));
      });
      assert.deepEqual(accessibility, []);
      await page.setViewportSize({ width: 390, height: 844 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      await page.getByRole('button', { name: /Get started/ }).click();
      assert.equal(await page.locator('#dialog').isVisible(), true);
      await page.keyboard.press('Escape');
      await page.setViewportSize({ width: 1440, height: 1050 });
    });
    await t.test('tutor registration, verified login, profile, offers, availability and submission', async () => {
      await auth('tutor@browser.test', 'tutor');
      await route('profile');
      await page.locator('form[data-form=profile] input[name=headline]').fill('Your maths breakthrough');
      await page.locator('form[data-form=profile] textarea[name=bio]').fill('Patient exam preparation and clear explanations.');
      await page.locator('form[data-form=profile] input[name=city]').fill('Bucharest');
      await page.locator('form[data-form=profile] textarea[name=credentials]').fill('MSc Mathematics');
      await page.getByRole('button', { name: 'Save draft', exact: true }).click();
      await page.getByRole('heading', { name: 'Add something you teach' }).waitFor();
      const offer = page.locator('form[data-form=offer]');
      await offer.locator('[name=subject]').selectOption('Mathematics');
      await offer.locator('[name=specialty]').fill('Algebra');
      await offer.locator('[name=exam]').fill('Bacalaureat');
      await offer.locator('[name=level]').selectOption('High school');
      await offer.locator('[name=mode]').selectOption('Online');
      await offer.getByRole('button', { name: 'Add offer', exact: true }).click();
      await page.getByRole('heading', { name: 'Mathematics: Algebra' }).waitFor();
      await route('availability');
      await page.locator('[name=day-1]').check();
      await page.locator('[name=start-1]').fill('09:00');
      await page.locator('[name=end-1]').fill('18:00');
      await page.getByRole('button', { name: 'Save availability' }).click();
      await page.waitForFunction(() => document.querySelector('#toast')?.textContent.includes('Availability saved'));
      await route('profile');
      await page.getByRole('button', { name: 'Submit application' }).click();
      await page.waitForFunction(() => document.querySelector('main .notice')?.textContent.includes('pending'));
      const tutorId = db.prepare("SELECT id FROM users WHERE email='tutor@browser.test'").get().id;
      const full = JSON.stringify(Array.from({ length: 7 }, (_, day) => ({ day, start: '00:00', end: '23:59' })));
      db.prepare("UPDATE profiles SET status='approved',availability=? WHERE user_id=?").run(full, tutorId);
      await page.getByRole('button', { name: 'Sign out', exact: true }).click();
      await page.getByRole('button', { name: /Get started/ }).waitFor();
    });
    let bookingId;
    await t.test('learner registration, saved tutor, real booking and private messages', async () => {
      await auth('learner@browser.test', 'student');
      const tutorId = db.prepare("SELECT id FROM users WHERE email='tutor@browser.test'").get().id;
      await route(`tutor/${tutorId}`);
      await page.getByRole('button', { name: 'Save this tutor', exact: true }).click();
      await page.getByRole('button', { name: 'Remove saved tutor', exact: true }).waitFor();
      const options = await page.locator('#startsAt option').all();
      await page.locator('#startsAt').selectOption(await options.at(-1).getAttribute('value'));
      await page.locator('textarea[name=message]').fill('Bacalaureat preparation, please.');
      await page.getByRole('button', { name: /Request a lesson/ }).click();
      await page.getByRole('heading', { name: /Lesson #/ }).waitFor();
      bookingId = db.prepare('SELECT id FROM bookings').get().id;
      await page.locator('form[data-form=message] textarea').fill('Hello! Looking forward to learning.');
      await page.getByRole('button', { name: /Send message/ }).click();
      await page.getByText('Hello! Looking forward to learning.', { exact: true }).waitFor();
      await route('account');
      await page.locator('input[name=messages_email]').uncheck();
      await page.getByRole('button', { name: 'Save email preferences', exact: true }).click();
      await page.waitForFunction(() => document.querySelector('#toast')?.textContent.includes('preferences saved'));
      assert.equal(db.prepare("SELECT messages_email FROM users WHERE email='learner@browser.test'").get().messages_email, 0);
      await page.addScriptTag({ url: `${base}/test-axe.js` });
      const violations = await page.evaluate(async () => (await axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'] } })).violations.map(v => ({ id: v.id, nodes: v.nodes.map(n => n.target.join(' ')) })));
      assert.deepEqual(violations, []);
      await page.getByRole('button', { name: 'Sign out', exact: true }).click();
      await page.getByRole('button', { name: /Get started/ }).waitFor();
    });
    await t.test('tutor accepts a lesson in the browser', async () => {
      if (await page.getByRole('button', { name: 'Sign out', exact: true }).count()) {
        await page.getByRole('button', { name: 'Sign out', exact: true }).click();
        await page.getByRole('button', { name: /Get started/ }).waitFor();
      }
      await page.getByRole('button', { name: 'Log in', exact: true }).click();
      await page.locator('#dialog input[name=email]').fill('tutor@browser.test');
      await page.locator('#dialog input[name=password]').fill(PASSWORD);
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await page.getByRole('heading', { name: 'Welcome back, Real.' }).waitFor();
      await route(`booking/${bookingId}`);
      await page.getByRole('button', { name: 'Accept request', exact: true }).click();
      await page.waitForFunction(() => document.querySelector('.booking-summary') && document.querySelector('main .panel .tag')?.textContent === 'accepted');
      assert.equal(db.prepare('SELECT status FROM bookings WHERE id=?').get(bookingId).status, 'accepted');
      const join = page.getByRole('button', { name: 'Join classroom' });
      await join.waitFor();
      assert.ok(await join.isDisabled());
      db.prepare('UPDATE bookings SET starts_at=?, ends_at=? WHERE id=?').run(new Date().toISOString(), new Date(Date.now() + 3600000).toISOString(), bookingId);
      await page.route('**/daily.js', async route => {
        const response = await route.fetch();
        await route.fulfill({ response, body: await response.text() + `
          ;const createFrame = Daily.createFrame.bind(Daily);
          Daily.createFrame = (...args) => {
            const call = createFrame(...args);
            call.join = async ({token}) => { if (token === 'test-ticket') call.iframe().dataset.joined = 'true'; };
            return call;
          };` });
      });
      await page.reload();
      await join.click({ timeout: 8000 });
      await page.locator('iframe[data-joined=true]').waitFor({ timeout: 5000 });
      await page.getByRole('button', { name: 'Leave classroom' }).click();
      await page.locator('.classroom').waitFor({ state: 'detached' });
      await page.getByRole('button', { name: 'Sign out', exact: true }).click();
      await page.getByRole('button', { name: /Get started/ }).waitFor();
    });
    await t.test('administrator MFA, dashboard and evidence-review workflow are reachable', async () => {
      if (await page.getByRole('button', { name: 'Sign out', exact: true }).count()) {
        await page.getByRole('button', { name: 'Sign out', exact: true }).click();
        await page.getByRole('button', { name: /Get started/ }).waitFor();
      }
      await page.getByRole('button', { name: 'Log in', exact: true }).click();
      await page.locator('#dialog input[name=email]').fill('admin@browser.test');
      await page.locator('#dialog input[name=password]').fill(PASSWORD);
      await page.locator('#dialog input[name=code]').fill(totp(secret).generate());
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await page.getByRole('heading', { name: 'Welcome back, Admin.' }).waitFor();
      await route('admin');
      await page.getByRole('heading', { name: 'Tutor application queue' }).waitFor();
      await page.locator('#admin-code').fill(totp(secret).generate({ timestamp: Date.now() + 30000 }));
      await page.locator('form[data-form=scheduling-settings] input[name=leadHours]').fill('6');
      await page.getByRole('button', { name: 'Update scheduling rules', exact: true }).click();
      await page.waitForFunction(() => document.querySelector('#toast')?.textContent.includes('Scheduling defaults updated'));
      assert.equal(db.prepare("SELECT value FROM settings WHERE key='leadHours'").get().value, '6');
    });
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    server.closeAllConnections();
    await new Promise(r => server.close(r));
    db.close();
  }
});
