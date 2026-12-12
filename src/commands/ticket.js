const {
  SlashCommandBuilder,
  PermissionFlagsBits,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  TextDisplayBuilder,
  MessageFlags,
} = require('discord.js');
const { isStaff } = require('../utils/permissions');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('ticket')
    .setDescription('Tiketų sistema')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
    .addSubcommand(sub =>
      sub.setName('panel').setDescription('Išsiųsti tiketų skydelį šiame kanale')
    ),

  async execute(interaction) {
    if (!isStaff(interaction.member)) {
      return interaction.reply({ content: 'Tik staff gali naudoti šią komandą.', ephemeral: true });
    }

    const panel = new ContainerBuilder()
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          `## Pagalba\nJeigu turite nusiskundimų, klausimų ar norite kažką mums pranešti, susisiekite su **${interaction.guild.name}** komanda paspausdami **„Atidaryti ticket"**.`
        )
      )
      .addActionRowComponents(
        new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setCustomId('ticket_open')
            .setLabel('Atidaryti ticket')
            .setStyle(ButtonStyle.Primary)
            .setEmoji('📩')
        )
      );

    await interaction.channel.send({ components: [panel], flags: MessageFlags.IsComponentsV2 });
    return interaction.reply({ content: 'Tiketų skydelis išsiųstas.', ephemeral: true });
  },
};
