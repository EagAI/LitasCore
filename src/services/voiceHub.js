const { ChannelType, PermissionFlagsBits } = require('discord.js');
const db = require('../db');
const config = require('../config');

function getStoredHubId(guildId) {
  const row = db
    .prepare('SELECT value FROM bot_config WHERE key = ?')
    .get(`voice_hub_${guildId}`);
  return row?.value || null;
}

function storeHubId(guildId, channelId) {
  db.prepare('INSERT OR REPLACE INTO bot_config (key, value) VALUES (?, ?)').run(
    `voice_hub_${guildId}`,
    channelId
  );
}

async function ensureVoiceHub(client) {
  for (const [, guild] of client.guilds.cache) {
    const storedId = getStoredHubId(guild.id);

    if (storedId) {
      const existing = guild.channels.cache.get(storedId)
        || await guild.channels.fetch(storedId).catch(() => null);
      if (existing) continue;
    }

    const hub = await guild.channels.create({
      name: '➕ Sukurti kanalą',
      type: ChannelType.GuildVoice,
      parent: config.voiceCategoryId || null,
      permissionOverwrites: [
        {
          id: guild.id,
          allow: [PermissionFlagsBits.Connect, PermissionFlagsBits.ViewChannel],
        },
      ],
    });

    storeHubId(guild.id, hub.id);
  }
}

function getHubChannelId(guildId) {
  return getStoredHubId(guildId);
}

/** Paleidimo metu: ištrina tuščius laikinus voice kanalus (paskutinis išėjo, kol botas buvo išjungtas). */
async function cleanupEmptyVoiceChannels(client) {
  const rows = db.prepare('SELECT channel_id, guild_id FROM voice_channels').all();
  for (const row of rows) {
    const guild = client.guilds.cache.get(row.guild_id);
    if (!guild) continue;
    const ch = await guild.channels.fetch(row.channel_id).catch(err => (err?.code === 10003 ? 'gone' : null));
    if (ch === null) continue; // tinklo klaida — nieko neliečiam
    if (ch !== 'gone') {
      if (ch.members.size > 0) continue;
      const ok = await ch.delete('Tuščias laikinas voice kanalas').then(() => true, () => false);
      if (!ok) continue;
    }
    db.prepare('DELETE FROM voice_channels WHERE channel_id = ?').run(row.channel_id);
  }
}

module.exports = { ensureVoiceHub, getHubChannelId, cleanupEmptyVoiceChannels };
