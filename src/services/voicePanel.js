const {
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  SectionBuilder,
  TextDisplayBuilder,
  MessageFlags,
} = require('discord.js');

function buildVoicePanel(locked, channelName = 'Voice kanalas') {
  const section = new SectionBuilder()
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `### ⚙️ ${channelName}\n` +
          (locked
            ? '🔒 Kanalas **užrakintas** — nauji nariai negali prisijungti.'
            : '🔓 Kanalas **atviras** — visi gali prisijungti.')
      )
    )
    .setButtonAccessory(
      new ButtonBuilder()
        .setCustomId(locked ? 'vc_unlock' : 'vc_lock')
        .setLabel(locked ? 'Atrakinti' : 'Užrakinti')
        .setEmoji(locked ? '🔓' : '🔒')
        .setStyle(locked ? ButtonStyle.Success : ButtonStyle.Danger)
    );

  return {
    // embeds: [] — kad senos (embed) panelės paspaudus persijungtų į naują išvaizdą.
    embeds: [],
    components: [new ContainerBuilder().addSectionComponents(section)],
    flags: MessageFlags.IsComponentsV2,
  };
}

module.exports = { buildVoicePanel };
