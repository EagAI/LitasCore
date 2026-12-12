const { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, ComponentType } = require('discord.js');
const { isStaff } = require('../utils/permissions');

const PREFIX = 'scam:';

function parseScamLogId(customId) {
  const parts = customId.split(':');
  if (parts.length < 4 || parts[0] !== 'scam') return null;
  const action = parts[1];
  const guildId = parts[2];
  const userId = parts[3];
  if (action !== 'ban' && action !== 'untimeout' && action !== 'unban') return null;
  return { action, guildId, userId };
}

/**
 * @param {import('discord.js').ButtonInteraction} interaction
 */
async function handleScamLogButton(interaction) {
  if (!isStaff(interaction.member)) {
    return interaction.reply({ content: 'Neturi teisių.', ephemeral: true });
  }

  const parsed = parseScamLogId(interaction.customId);
  if (!parsed) {
    return interaction.reply({ content: 'Neteisingi duomenys.', ephemeral: true });
  }

  const { action, userId, guildId } = parsed;
  if (guildId !== interaction.guildId) {
    return interaction.reply({ content: 'Netinkama serverio kontekstas.', ephemeral: true });
  }

  if (action === 'ban') {
    try {
      const member = await interaction.guild.members.fetch(userId).catch(() => null);
      if (member) {
        await member.ban({ reason: `Admin log: ${interaction.user.tag}` });
      } else {
        await interaction.guild.bans.create(userId, { reason: `Admin log: ${interaction.user.tag}` });
      }
    } catch (e) {
      return interaction.reply({ content: `Nepavyko užbaninti: ${e?.message || e}`, ephemeral: true });
    }
  }

  if (action === 'untimeout') {
    const member = await interaction.guild.members.fetch(userId).catch(() => null);
    if (!member) {
      return interaction.reply({ content: 'Narys nerastas (gal paliko serverį).', ephemeral: true });
    }
    try {
      await member.timeout(null, `Timeout nuimtas: ${interaction.user.tag}`);
    } catch (e) {
      return interaction.reply({ content: `Nepavyko nuimti timeout: ${e?.message || e}`, ephemeral: true });
    }
  }

  if (action === 'unban') {
    try {
      await interaction.guild.bans.remove(userId, `Unban (antiscam klaida): ${interaction.user.tag}`);
    } catch (e) {
      return interaction.reply({ content: `Nepavyko atbaninti: ${e?.message || e}`, ephemeral: true });
    }
  }

  const statusLabel = { ban: 'Užbaninta', untimeout: 'Timeout nuimtas', unban: 'Atbaninta' }[action];
  const doneRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('scam:done:0')
      .setLabel(`${statusLabel} — ${interaction.user.tag}`.slice(0, 80))
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(true)
  );

  // V2 pranešime mygtukai yra bloko viduje — keičiam tik jų eilutę, likusį turinį paliekam.
  const isV2 = interaction.message.flags?.has(MessageFlags.IsComponentsV2);
  const components = isV2
    ? replaceScamButtonRow(interaction.message.components.map(c => c.toJSON()), doneRow.toJSON())
    : [doneRow];

  try {
    await interaction.update({ components });
  } catch {
    await interaction.message.edit({ components }).catch(() => {});
  }
}

function isScamButtonRow(c) {
  return (
    c.type === ComponentType.ActionRow &&
    c.components?.some(b => typeof b.custom_id === 'string' && b.custom_id.startsWith(PREFIX))
  );
}

/** Rekursiškai pakeičia eilutę su scam: mygtukais (bet kuriame konteineryje) į doneRow. */
function replaceScamButtonRow(components, doneRowJson) {
  return components.map(c => {
    if (isScamButtonRow(c)) return doneRowJson;
    if (c.type === ComponentType.Container && Array.isArray(c.components)) {
      return { ...c, components: replaceScamButtonRow(c.components, doneRowJson) };
    }
    return c;
  });
}

function buildScamLogRow(guildId, userId, { banned = false } = {}) {
  if (banned) {
    return new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`${PREFIX}unban:${guildId}:${userId}`)
        .setLabel('Unban')
        .setStyle(ButtonStyle.Success)
        .setEmoji('🔓')
    );
  }
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`${PREFIX}ban:${guildId}:${userId}`)
      .setLabel('Užbaninti')
      .setStyle(ButtonStyle.Danger)
      .setEmoji('🔨'),
    new ButtonBuilder()
      .setCustomId(`${PREFIX}untimeout:${guildId}:${userId}`)
      .setLabel('Nuimti timeout')
      .setStyle(ButtonStyle.Secondary)
      .setEmoji('🔓')
  );
}

module.exports = { handleScamLogButton, buildScamLogRow, parseScamLogId, replaceScamButtonRow };
