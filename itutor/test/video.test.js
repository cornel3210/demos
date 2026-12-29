import test from 'node:test';
import assert from 'node:assert/strict';
import { createClassroom } from '@tutorly/classroom';
import jwt from 'jsonwebtoken';

const participant = { room: 'abc123'.repeat(6), name: 'Learner', userId: 7, closesAt: Date.now() + 3600000 };

test('startup fails closed and Jitsi grants room-specific roles for a short time', async () => {
  assert.equal(createClassroom().join, undefined);
  for (const VIDEO_PROVIDER of ['unknown', 'daily', 'jitsi']) assert.throws(() => createClassroom({ VIDEO_PROVIDER }));
  const env = { VIDEO_PROVIDER: 'jitsi', JITSI_URL: 'https://meet.example.com', JITSI_APP_ID: 'test', JITSI_APP_SECRET: 'x'.repeat(48) };
  assert.throws(() => createClassroom({ ...env, JITSI_URL: 'http://example.com' }));
  const video = createClassroom(env);
  for (const moderator of [false, true]) {
    const result = await video.join({ ...participant, moderator });
    const claims = jwt.verify(result.token, env.JITSI_APP_SECRET, { algorithms: ['HS256'], audience: 'jitsi', issuer: 'test', subject: 'meet.jitsi' });
    assert.equal(claims.room, participant.room);
    assert.equal(claims.context.user.moderator, moderator);
    assert.ok(claims.exp - claims.iat <= 180);
    assert.throws(() => jwt.verify(result.token, env.JITSI_APP_SECRET, { clockTimestamp: claims.exp }));
  }
  await assert.rejects(video.join({ ...participant, room: '*' }));
  await assert.rejects(video.join({ ...participant, closesAt: Date.now() - 1 }));
});

test('concurrent Daily joins share one private room but not credentials', async () => {
  let creates = 0, room;
  const grants = [];
  const video = createClassroom({ VIDEO_PROVIDER: 'daily', DAILY_API_KEY: 'server-only' }, async (url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer server-only');
    if (options.method === 'GET') return room ? Response.json(room) : new Response(null, { status: 404 });
    const data = JSON.parse(options.body);
    if (url.endsWith('/rooms')) {
      creates++;
      assert.equal(data.privacy, 'private');
      assert.equal(data.properties.eject_at_room_exp, true);
      assert.equal(data.properties.enable_knocking, false);
      room = { ...data, config: data.properties, url: `https://test.daily.co/${data.name}` };
      return Response.json(room);
    }
    assert.equal(url, 'https://api.daily.co/v1/meeting-tokens');
    grants.push(data.properties);
    return Response.json({ token: `access-${data.properties.user_id}` });
  });
  const [a, b] = await Promise.all([video.join(participant), video.join({ ...participant, userId: 8, moderator: true })]);
  assert.equal(a.url, b.url);
  assert.notEqual(a.token, b.token);
  assert.deepEqual(grants.map(g => g.is_owner), [false, true]);
  assert.ok(grants.every(g => g.room_name === participant.room && g.exp < room.config.exp));
  await video.join(participant);
  assert.equal(creates, 1);
  room.privacy = 'public';
  await assert.rejects(video.join(participant));
});
