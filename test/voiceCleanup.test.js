const test = require('node:test');
const assert = require('node:assert');
const Database = require('better-sqlite3');
const { setupSchema } = require('../src/db/schema');

const memDb = new Database(':memory:');
setupSchema(memDb);
const dbPath = require.resolve('../src/db');
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: memDb };

const { cleanupEmptyVoiceChannels } = require('../src/services/voiceHub');

test('startup cleanup deletes empty temp channels, keeps occupied ones and unknown errors', async () => {
  const deleted = [];
  const ch = (id, members) => ({ id, members: { size: members }, delete: async () => deleted.push(id) });
  const channels = { empty: ch('empty', 0), busy: ch('busy', 2) };
  const guild = {
    channels: {
      fetch: async id => {
        if (channels[id]) return channels[id];
        if (id === 'gone') throw Object.assign(new Error('Unknown Channel'), { code: 10003 });
        throw new Error('network');
      },
    },
  };
  const client = { guilds: { cache: new Map([['g', guild]]) } };
  const ins = memDb.prepare("INSERT INTO voice_channels (channel_id, guild_id, owner_id) VALUES (?, 'g', 'o')");
  for (const id of ['empty', 'busy', 'gone', 'flaky']) ins.run(id);

  await cleanupEmptyVoiceChannels(client);

  assert.deepStrictEqual(deleted, ['empty']);
  const left = memDb.prepare('SELECT channel_id FROM voice_channels ORDER BY channel_id').all().map(r => r.channel_id);
  assert.deepStrictEqual(left, ['busy', 'flaky']);
});
