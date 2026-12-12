const test = require('node:test');
const assert = require('node:assert');
const Database = require('better-sqlite3');
const { AttachmentBuilder } = require('discord.js');
const { setupSchema } = require('../src/db/schema');

const memDb = new Database(':memory:');
setupSchema(memDb);
const dbPath = require.resolve('../src/db');
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: memDb };

const { recordLastMessage } = require('../src/services/lastMessage');
const { buildScamAlertPayload } = require('../src/services/ocr');
const { replaceScamButtonRow } = require('../src/services/scamLogButtons');

const guild = { id: 'g' };
const author = { id: 'u1', createdTimestamp: Date.now() - 2 * 864e5, toString: () => '<@u1>', displayAvatarURL: () => 'https://cdn.discordapp.com/embed/avatars/0.png' };
const msg = (content, at) => ({ guild, author, channel: { id: 'c1' }, content, attachments: new Map(), createdTimestamp: at });

test('recordLastMessage returns the previous message, then stores the new one', () => {
  assert.strictEqual(recordLastMessage(msg('labas', 1000)), null);
  const prev = recordLastMessage(msg('scam', 2000));
  assert.strictEqual(prev.content, 'labas');
  assert.strictEqual(prev.at_ms, 1000);
});

test('scam alert builds a valid V2 card without pings, and done row swaps inside the container', () => {
  const roles = new Map([['r1', { id: 'r1', position: 1, toString: () => '<@&r1>' }]]);
  roles.filter = fn => { const m = new Map([...roles].filter(([, v]) => fn(v))); m.sort = () => ({ map: f => [...m.values()].map(f) }); return m; };
  const member = { id: 'u1', guild, user: author, joinedTimestamp: Date.now() - 14 * 60e3, roles: { cache: roles } };
  const message = { author, guildId: 'g', channel: { toString: () => '<#c1>' } };
  const files = [1, 2, 3].map(i => new AttachmentBuilder(Buffer.from('x'), { name: `scam-1-${i}.png` }));

  const p = buildScamAlertPayload({ message, member, files, previousMessage: { channel_id: 'c2', content: 'sveiki', attachments: 0, at_ms: Date.now() - 180e3 }, bestScore: 31, skippedFiles: 0 });
  const json = p.components.map(c => c.toJSON());
  assert.deepStrictEqual(p.allowedMentions, { parse: [] });
  const text = JSON.stringify(json);
  assert.match(text, /attachment:\/\/scam-1-3\.png/);
  assert.match(text, /> sveiki/);
  assert.match(text, /scam:ban:g:u1/);

  const swapped = replaceScamButtonRow(json, { type: 1, components: [{ type: 2, custom_id: 'scam:done:0', label: 'Užbaninta — mod', style: 2, disabled: true }] });
  const out = JSON.stringify(swapped);
  assert.doesNotMatch(out, /scam:ban:g:u1/);
  assert.match(out, /Užbaninta — mod/);
  assert.match(out, /attachment:\/\/scam-1-1\.png/, 'gallery kept');
});

test('banned alert shows auto-ban text and only an Unban button', () => {
  const roles = new Map();
  roles.filter = () => { const m = new Map(); m.sort = () => ({ map: () => [] }); return m; };
  const member = { id: 'u1', guild, user: author, joinedTimestamp: Date.now() - 60e3, roles: { cache: roles } };
  const message = { author, guildId: 'g', channel: { toString: () => '<#c1>' } };
  const p = buildScamAlertPayload({ message, member, files: [], previousMessage: null, bestScore: 9, skippedFiles: 0, banned: true });
  const text = JSON.stringify(p.components.map(c => c.toJSON()));
  assert.match(text, /Automatiškai užbanintas/);
  assert.match(text, /scam:unban:g:u1/);
  assert.doesNotMatch(text, /scam:ban:|scam:untimeout:/);
  assert.match(text, /pirma jo žinutė/);
});
