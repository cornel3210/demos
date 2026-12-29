import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { browserPath, createClassroom } from '@tutorly/classroom';
import { parseEnv } from 'node:util';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';

const env = parseEnv(readFileSync(new URL('../classroom/jitsi/.env', import.meta.url), 'utf8'));
assert.equal(env.JITSI_URL, 'https://localhost:8843');
const video = createClassroom({ ...env, VIDEO_PROVIDER: 'jitsi' });
const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || 'msedge',
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
const server = createServer((req, res) => {
  const script = req.url === '/classroom.js';
  res.setHeader('Content-Type', script ? 'text/javascript' : 'text/html');
  res.end(script ? readFileSync(browserPath) : '<div></div>');
}).listen(0, '127.0.0.1');
try {
  await once(server, 'listening');
  const room = randomUUID().replaceAll('-', '');
  const frames = [];
  for (const moderator of [false, true]) {
    const page = await browser.newPage({ ignoreHTTPSErrors: true });
    const access = await video.join({ room, name: moderator ? 'Tutor' : 'Learner', userId: moderator ? 2 : 1,
      moderator, closesAt: Date.now() + 600000 });
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.evaluate(async access => {
      const { mount } = await import('/classroom.js');
      window.leave = await mount(document.querySelector('div'), access);
    }, access);
    const frame = page.frames()[1];
    await frame.waitForFunction(() => !!window.APP?.store?.getState()['features/base/conference']?.conference, null, { timeout: 20000 });
    frames.push(frame);
  }
  for (const [i, frame] of frames.entries()) {
    await frame.waitForFunction(() => window.APP.store.getState()['features/base/participants'].remote.size === 1);
    const role = await frame.evaluate(() => window.APP.store.getState()['features/base/participants'].local.role);
    console.log(i ? 'Tutor' : 'Learner', role);
    assert.equal(role === 'moderator', i === 1);
  }
} finally {
  server.close();
  await browser.close();
}
