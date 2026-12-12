const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const Database = require('better-sqlite3');
const { setupSchema } = require('../src/db/schema');

// In-memory DB instead of data/euras.db.
const memDb = new Database(':memory:');
setupSchema(memDb);
const dbPath = require.resolve('../src/db');
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: memDb };

const { handleJailMemberLeave, handleJailMemberRejoin } = require('../src/services/jail');

function fakeGuild() {
  const channels = new Map();
  let nextId = 100;
  const deleted = [];
  const sent = [];
  const mkChannel = (id, extra = {}) => ({
    id,
    parentId: null,
    ...extra,
    permissionOverwrites: { edit: async () => {}, delete: async () => {} },
    send: async msg => {
      sent.push(msg);
      return { id: `msg-${id}` };
    },
    delete: async () => {
      deleted.push(id);
      channels.delete(id);
    },
  });
  const guild = {
    id: 'g1',
    members: { me: { id: 'bot' } },
    channels: {
      cache: channels,
      fetch: async id => (id === undefined ? channels : channels.get(id) || null),
      create: async opts => {
        const ch = mkChannel(String(nextId++), { name: opts.name, parentId: opts.parent });
        channels.set(ch.id, ch);
        return ch;
      },
    },
  };
  return { guild, channels, deleted, sent, mkChannel };
}

test('leave deletes jail channel but keeps progress; rejoin resumes at same question', async () => {
  const { guild, channels, deleted, sent, mkChannel } = fakeGuild();
  channels.set('jail1', mkChannel('jail1'));
  const questions = Array.from({ length: 100 }, (_, i) => ({ question: `Q${i + 1}`, answers: ['a'] }));

  memDb
    .prepare(
      `INSERT INTO jail_sessions (guild_id, user_id, channel_id, jailed_by, current_question_index, questions_data, created_at)
       VALUES ('g1', 'u1', 'jail1', 'mod', 19, ?, 0)`
    )
    .run(JSON.stringify(questions));

  await handleJailMemberLeave(guild, 'u1');

  assert.deepStrictEqual(deleted, ['jail1']);
  let row = memDb.prepare("SELECT * FROM jail_sessions WHERE user_id = 'u1'").get();
  assert.strictEqual(row.status, 'active');
  assert.strictEqual(row.channel_id, '');
  assert.strictEqual(row.current_question_index, 19);

  const member = { id: 'u1', guild, user: { username: 'Tester', tag: 'Tester#0' }, toString: () => '<@u1>' };
  await handleJailMemberRejoin(member);

  row = memDb.prepare("SELECT * FROM jail_sessions WHERE user_id = 'u1'").get();
  assert.ok(row.channel_id && row.channel_id !== 'jail1', 'new channel created');
  assert.ok(channels.has(row.channel_id));
  assert.strictEqual(row.current_question_index, 19, 'progress kept');
  assert.match(sent[0].content, /20\/100/);
  assert.match(sent[0].embeds[0].data.description, /20\/100 Klausimas/);
});

test('leave without active session does nothing', async () => {
  const { guild, deleted } = fakeGuild();
  await handleJailMemberLeave(guild, 'nobody');
  assert.deepStrictEqual(deleted, []);
});
