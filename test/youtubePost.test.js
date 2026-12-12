const test = require('node:test');
const assert = require('node:assert');
const { buildYoutubePayload } = require('../src/services/liveStreams');
const { isYoutubeShort } = require('../src/services/youtubeLive');

const video = { videoId: 'abc123', title: 'Dyzeliui [nepatiko] Hulijus', url: 'https://www.youtube.com/watch?v=abc123', published: '2026-12-12T10:00:00Z' };
const json = p => JSON.stringify(p.components.map(c => c.toJSON()));

test('video post is a V2 card that pings everyone', () => {
  const p = buildYoutubePayload(video, { kind: 'video', text: 'Opa @everyone, naujas' });
  assert.strictEqual(p.flags, 32768);
  assert.deepStrictEqual(p.allowedMentions, { parse: ['everyone'] });
  const t = json(p);
  assert.match(t, /Opa @everyone/);
  assert.match(t, /hqdefault\.jpg/);
  assert.match(t, /\(https:\/\/www\.youtube\.com\/watch\?v=abc123\)/);
  assert.doesNotMatch(t, /\[nepatiko\]/, 'brackets would break the link');
  assert.match(t, /Naujas video/);
});

test('short uses given vertical image; live has header, 1+ buttons; test does not ping', () => {
  const s = json(buildYoutubePayload(video, { kind: 'short', text: 'x', imageUrl: 'https://i.ytimg.com/vi/abc123/oardefault.jpg' }));
  assert.match(s, /oardefault/);
  assert.match(s, /Short/);
  const live = buildYoutubePayload(video, { kind: 'live', text: 'LITAS dabar LIVE', ping: false });
  assert.deepStrictEqual(live.allowedMentions, { parse: [] });
  assert.match(json(live), /LITAS DABAR LIVE/);
});

test('isYoutubeShort: 200 → short, redirect or error → not', async () => {
  assert.strictEqual(await isYoutubeShort('a', async () => ({ status: 200 })), true);
  assert.strictEqual(await isYoutubeShort('a', async () => ({ status: 303 })), false);
  assert.strictEqual(await isYoutubeShort('a', async () => { throw new Error('x'); }), false);
});
