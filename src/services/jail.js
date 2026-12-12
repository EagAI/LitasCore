const {
  ChannelType,
  PermissionFlagsBits,
  EmbedBuilder,
  ContainerBuilder,
  SectionBuilder,
  TextDisplayBuilder,
  ThumbnailBuilder,
  SeparatorBuilder,
  MessageFlags,
  escapeMarkdown,
} = require('discord.js');
const db = require('../db');
const config = require('../config');
const { isStaff } = require('../utils/permissions');
const { removeXp } = require('./levels');
const { withAllowedMentions } = require('../utils/allowedMentions');
const { pickRandomQuestions, isAnswerCorrect } = require('./jailQuestions');

const SLAP_GIF_URL = 'https://klipy.com/gifs/slap-13622';
const SLAP_TIMEOUT_MS = 5 * 60 * 1000;
const SLAP_XP_PENALTY = 1000;
const AUTO_DELETE_MS = 5000;
const ANSWER_DELETE_MS = 1500; // atsakymas matosi kortelėje, todėl pačią žinutę triname greitai

function isTagAttempt(message) {
  if (message.mentions.everyone) return true;
  if (message.mentions.users.size > 0) return true;
  if (message.mentions.roles.size > 0) return true;
  if (message.mentions.channels.size > 0) return true;
  const content = message.content || '';
  if (/@everyone\b|@here\b/i.test(content)) return true;
  if (/@\S+/i.test(content)) return true;
  if (/<@!?\d+>|<@&\d+>/i.test(content)) return true;
  return false;
}

const jailUserMessageHistory = new Map();

function isRandomGibberish(text) {
  if (!text || typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (!trimmed) return false;

  // 1. 5+ pasikartojančių tų pačių simbolių iš eilės (pvz. aaaaa, ddddd, .......)
  if (/(.)\1{4,}/i.test(trimmed)) return true;

  // 2. 6+ priebalsių iš eilės be balsių (pvz. sdfghj, qwrtyp)
  if (/[bcdfghjklmnpqrstvwxz]{6,}/i.test(trimmed)) return true;

  // 3. Klaviatūros eilių braukimas (asdf, qwer, zxcvb, asdasd) su ilgiu >= 4
  if (
    /(?:asdf|sdfg|dfgh|fghj|ghjk|hjkl|qwer|wert|erty|rtyu|tyui|uiop|zxcv|xcvb|cvbn|vbnm|asdasd)/i.test(
      trimmed
    ) &&
    trimmed.length >= 4
  ) {
    return true;
  }

  // 4. Žodis iš 5+ raidžių visiškai be balsių (pvz. fgjkl, sdfgh)
  const words = trimmed.split(/\s+/);
  for (const w of words) {
    const lettersOnly = w.replace(/[^a-zA-ZąčęėįšųūžĄČĘĖĮŠŲŪŽ]/g, '');
    if (lettersOnly.length >= 5 && !/[aeiouyąęėįųū]/i.test(lettersOnly)) {
      return true;
    }
  }

  // 5. 6+ simbolių/skyrybos ženklų be jokių raidžių ar skaitmenų (pvz. !@#$%^, ???????)
  const noLettersOrDigits = trimmed.replace(/[a-zA-Z0-9ąčęėįšųūžĄČĘĖĮŠŲŪŽ\s]/g, '');
  if (
    noLettersOrDigits.length >= 6 &&
    noLettersOrDigits.length === trimmed.replace(/\s+/g, '').length
  ) {
    return true;
  }

  return false;
}

function checkJailSpam(userId, messageContent) {
  const now = Date.now();
  const history = (jailUserMessageHistory.get(userId) || []).filter(
    item => now - item.timestamp < 15000
  );

  const content = (messageContent || '').trim();

  // 1. Random / gibberish tekstas
  if (isRandomGibberish(content)) {
    jailUserMessageHistory.delete(userId);
    return true;
  }

  // 2. Dubliuotas pranešimas greitai (tas pats tekstas 2 kartus per 5s arba 3 kartus per 15s)
  const exactDuplicatesRecent = history.filter(
    item => item.content.toLowerCase() === content.toLowerCase() && now - item.timestamp < 5000
  );
  if (exactDuplicatesRecent.length >= 1) {
    jailUserMessageHistory.delete(userId);
    return true;
  }
  const exactDuplicates15s = history.filter(
    item => item.content.toLowerCase() === content.toLowerCase()
  );
  if (exactDuplicates15s.length >= 2) {
    jailUserMessageHistory.delete(userId);
    return true;
  }

  // 3. Flood rate limits:
  // - 3 žinutės per 3.5 sekundės
  const in35s = history.filter(item => now - item.timestamp < 3500);
  if (in35s.length >= 2) {
    jailUserMessageHistory.delete(userId);
    return true;
  }

  // - 4 žinutės per 7 sekundes
  const in7s = history.filter(item => now - item.timestamp < 7000);
  if (in7s.length >= 3) {
    jailUserMessageHistory.delete(userId);
    return true;
  }

  // - 5 žinutės per 12 sekundžių
  if (history.length >= 4) {
    jailUserMessageHistory.delete(userId);
    return true;
  }

  history.push({ timestamp: now, content });
  jailUserMessageHistory.set(userId, history);
  return false;
}

async function penalizeJailMember(message, reasonText, auditReason) {
  try {
    const gifMsg = await message.reply({ content: SLAP_GIF_URL }).catch(() => null);

    const member =
      message.member ||
      (await message.guild.members.fetch(message.author.id).catch(() => null));

    if (member?.moderatable) {
      await member.timeout(SLAP_TIMEOUT_MS, auditReason).catch(() => {});
    }

    if (member) {
      await removeXp(member, SLAP_XP_PENALTY).catch(() => {});
    }

    const warnMsg = await message.channel
      .send(withAllowedMentions({ content: `${message.author}, ${reasonText}` }, { pingUsers: true }))
      .catch(() => null);

    setTimeout(() => message.delete().catch(() => {}), AUTO_DELETE_MS);
    if (gifMsg) setTimeout(() => gifMsg.delete().catch(() => {}), AUTO_DELETE_MS);
    if (warnMsg) setTimeout(() => warnMsg.delete().catch(() => {}), AUTO_DELETE_MS);
  } catch (e) {
    console.error(`[jail penalty error - ${auditReason}]`, e);
  }
}

function getActiveJailSession(guildId, userId) {
  try {
    return db
      .prepare('SELECT * FROM jail_sessions WHERE guild_id = ? AND user_id = ? AND status = ?')
      .get(guildId, userId, 'active');
  } catch (_) {
    return null;
  }
}

function getJailSessionByChannel(channelId) {
  try {
    return db
      .prepare('SELECT * FROM jail_sessions WHERE channel_id = ? AND status = ?')
      .get(channelId, 'active');
  } catch (_) {
    return null;
  }
}

async function hideGuildChannelsForMember(guild, memberId, jailChannelId, jailCategoryId) {
  const hiddenChannelIds = [];
  const channels = await guild.channels.fetch().catch(() => guild.channels.cache);

  for (const [id, ch] of channels) {
    if (!ch) continue;
    if (id === jailChannelId) continue;
    if (id === jailCategoryId || ch.parentId === jailCategoryId) continue;
    if (typeof ch.isThread === 'function' && ch.isThread()) continue;

    try {
      await ch.permissionOverwrites.edit(
        memberId,
        { ViewChannel: false },
        { reason: 'Jail — paslėpti serverio kanalus' }
      );
      hiddenChannelIds.push(id);
    } catch (_) {
      /* ignore if bot lacks permission or channel cannot be edited */
    }
  }

  return hiddenChannelIds;
}

async function restoreGuildChannelsForMember(guild, memberId, hiddenChannelIds) {
  for (const chId of hiddenChannelIds) {
    const ch = guild.channels.cache.get(chId) || (await guild.channels.fetch(chId).catch(() => null));
    if (!ch) continue;
    try {
      await ch.permissionOverwrites.delete(memberId, 'Jail — atkurtos teisės');
    } catch (_) {
      /* ignore */
    }
  }
}

/**
 * Kalinio kortelė (Components V2). Viena žinutė, kuri atsinaujina po kiekvieno atsakymo.
 * @param {object} p
 * @param {import('discord.js').GuildMember|import('discord.js').User} p.member
 * @param {{ created_at:number, jailed_by:string, wrong_count?:number, streak?:number }} p.session
 */
function buildJailCard({ member, session, questions, index, lastLine, pingUserId = null }) {
  const total = questions.length;
  const q = questions[index];
  const name = member.displayName || member.globalName || member.username || 'Kalinys';
  const avatar = member.displayAvatarURL({ size: 128 });
  const since = Math.floor(Number(session.created_at) / 1000);

  const container = new ContainerBuilder()
    .addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(
          new TextDisplayBuilder().setContent(
            [
              `### 🚨 Kalinys · ${escapeMarkdown(name)}`,
              `-# Sėdi nuo <t:${since}:R> · pasodino <@${session.jailed_by}>`,
              `Klausimas **${index + 1} / ${total}**`,
              `-# Teisingai ${index} · klaidų ${session.wrong_count || 0} · iš eilės 🔥 ${session.streak || 0}`,
            ].join('\n')
          )
        )
        .setThumbnailAccessory(new ThumbnailBuilder().setURL(avatar))
    )
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(`### 👉 ${q ? q.question : '—'}`))
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(lastLine));

  return {
    content: '',
    embeds: [],
    components: [container],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: pingUserId ? { users: [pingUserId] } : { parse: [] },
  };
}

function quoteAnswer(text) {
  const clean = escapeMarkdown(String(text || '').replace(/\s+/g, ' ').trim()).slice(0, 80);
  return clean ? `„${clean}“` : '';
}

/** Atnaujina kortelę; jei senos žinutės nėra ar jos redaguoti nepavyksta — siunčia naują. */
async function updateJailCard(channel, session, payload) {
  let mainMsg = null;
  if (session.question_message_id) {
    mainMsg = await channel.messages.fetch(session.question_message_id).catch(() => null);
  }
  if (mainMsg) {
    const ok = await mainMsg.edit(payload).then(() => true, () => false);
    if (ok) return;
    await mainMsg.delete().catch(() => {});
  }
  const sent = await channel.send(payload).catch(() => null);
  if (sent) {
    db.prepare('UPDATE jail_sessions SET question_message_id = ? WHERE id = ?').run(sent.id, session.id);
  }
}

async function jailMember(interaction, targetUser, questionCount = 5) {
  if (!interaction.guild) {
    return interaction.reply({ content: 'Komanda veikia tik serveryje.', ephemeral: true });
  }

  const targetMember = await interaction.guild.members.fetch(targetUser.id).catch(() => null);
  if (!targetMember) {
    return interaction.reply({ content: 'Narys nerastas šiame serveryje.', ephemeral: true });
  }

  if (targetMember.user.bot) {
    return interaction.reply({ content: 'Negalima pasodinti boto į kalėjimą.', ephemeral: true });
  }

  if (targetMember.id === interaction.user.id) {
    return interaction.reply({ content: 'Negalima pasodinti savęs į kalėjimą.', ephemeral: true });
  }

  if (isStaff(targetMember)) {
    return interaction.reply({ content: 'Negalima pasodinti staff nario į kalėjimą.', ephemeral: true });
  }

  const active = getActiveJailSession(interaction.guild.id, targetMember.id);
  if (active) {
    return interaction.reply({
      content: `Šis narys jau yra kalėjime: <#${active.channel_id}>.`,
      ephemeral: true,
    });
  }

  await interaction.deferReply({ ephemeral: true });

  const guild = interaction.guild;
  const categoryId = config.jailCategoryId || '1548398697577185421';

  let jailChannel;
  try {
    jailChannel = await createJailChannel(guild, targetMember);
  } catch (err) {
    console.error('[jail] create channel error:', err);
    return interaction.followUp({
      content: `Nepavyko sukurti kalėjimo kanalo: ${err?.message || err}`,
      ephemeral: true,
    });
  }

  const hiddenChannelIds = await hideGuildChannelsForMember(
    guild,
    targetMember.id,
    jailChannel.id,
    jailChannel.parentId || categoryId
  );

  const pickedQuestions = pickRandomQuestions(questionCount || 5);
  const createdAt = Date.now();

  const mainMsg = await jailChannel
    .send(
      buildJailCard({
        member: targetMember,
        session: { created_at: createdAt, jailed_by: interaction.user.id },
        questions: pickedQuestions,
        index: 0,
        lastLine: `${targetMember}, kiti kanalai tau paslėpti. Kad sugrįžtum, teisingai atsakyk į **visus ${pickedQuestions.length} klausimus** — rašyk atsakymą šiame kanale.`,
        pingUserId: targetMember.id,
      })
    )
    .catch(() => null);

  db.prepare(`
    INSERT INTO jail_sessions (
      guild_id, user_id, channel_id, jailed_by, current_question_index, questions_data, hidden_channel_ids, question_message_id, created_at, status
    ) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, 'active')
  `).run(
    guild.id,
    targetMember.id,
    jailChannel.id,
    interaction.user.id,
    JSON.stringify(pickedQuestions),
    JSON.stringify(hiddenChannelIds),
    mainMsg ? mainMsg.id : null,
    createdAt
  );

  const logChannel = guild.channels.cache.get(config.logChannelId);
  if (logChannel) {
    const logEmbed = new EmbedBuilder()
      .setTitle('🔒 Narys pasodintas į kalėjimą')
      .setColor(0xed4245)
      .addFields(
        { name: 'Narys', value: `${targetMember.user.tag} (<@${targetMember.id}>)`, inline: true },
        { name: 'Moderatorius', value: `${interaction.user.tag} (<@${interaction.user.id}>)`, inline: true },
        { name: 'Kanalas', value: `<#${jailChannel.id}>`, inline: true },
        { name: 'Klausimų skaičius', value: `${pickedQuestions.length}`, inline: true }
      )
      .setTimestamp();
    await logChannel.send(withAllowedMentions({ embeds: [logEmbed] })).catch(() => {});
  }

  return interaction.followUp({
    content: `✅ ${targetMember} sėkmingai pasodintas į kalėjimą: <#${jailChannel.id}> (${pickedQuestions.length} klausimai). Visi kiti kanalai paslėpti.`,
    ephemeral: true,
  });
}

async function createJailChannel(guild, targetMember) {
  const categoryId = config.jailCategoryId || '1548398697577185421';
  let category = guild.channels.cache.get(categoryId);
  if (!category) {
    category = await guild.channels.fetch(categoryId).catch(() => null);
  }

  const cleanName =
    targetMember.user.username.toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 20) || 'narys';

  const overwrites = [
    {
      id: guild.id,
      deny: [PermissionFlagsBits.ViewChannel],
    },
    {
      id: targetMember.id,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
      ],
    },
    {
      id: guild.members.me.id,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.ManageChannels,
        PermissionFlagsBits.ManageMessages,
        PermissionFlagsBits.EmbedLinks,
        PermissionFlagsBits.AttachFiles,
      ],
    },
  ];

  for (const roleId of config.staffRoleIds) {
    overwrites.push({
      id: roleId,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.ManageMessages,
      ],
    });
  }

  return guild.channels.create({
    name: `kalejimas-${cleanName}`,
    type: ChannelType.GuildText,
    parent: category ? category.id : null,
    permissionOverwrites: overwrites,
    topic: `Jail sesija — ${targetMember.user.tag} (${targetMember.id})`,
  });
}

async function releaseFromJail(session, guild, reason = 'completed', memberMaybe = null) {
  jailUserMessageHistory.delete(session.user_id);

  let hiddenChannelIds = [];
  try {
    hiddenChannelIds = JSON.parse(session.hidden_channel_ids || '[]');
  } catch (_) {
    hiddenChannelIds = [];
  }

  await restoreGuildChannelsForMember(guild, session.user_id, hiddenChannelIds);

  db.prepare('UPDATE jail_sessions SET status = ? WHERE id = ?').run(reason, session.id);

  // channel_id tuščias, kai kanalas ištrintas nariui išėjus (fetch('') grąžintų visus kanalus).
  const jailChannel = session.channel_id
    ? guild.channels.cache.get(session.channel_id) ||
      (await guild.channels.fetch(session.channel_id).catch(() => null))
    : null;

  if (jailChannel) {
    if (reason === 'completed') {
      await jailChannel
        .send('🎉 **Sveikinu!** Teisingai atsakei į visus klausimus.\nPrieiga prie serverio atkurta! Šis kanalas bus ištrintas po 6 sekundžių.')
        .catch(() => {});
      setTimeout(() => jailChannel.delete('Jail baigtas teisingai atsakius').catch(() => {}), 6000);
    } else {
      await jailChannel
        .send('🔓 Buvai išleistas iš kalėjimo moderatorius sprendimu. Šis kanalas bus ištrintas po 4 sekundžių.')
        .catch(() => {});
      setTimeout(() => jailChannel.delete('Jail unjailed').catch(() => {}), 4000);
    }
  }

  const logChannel = guild.channels.cache.get(config.logChannelId);
  if (logChannel) {
    const logEmbed = new EmbedBuilder()
      .setTitle('🔓 Narys paleistas iš kalėjimo')
      .setColor(0x57f287)
      .addFields(
        { name: 'Narys', value: `<@${session.user_id}>`, inline: true },
        {
          name: 'Priežastis',
          value: reason === 'completed' ? 'Teisingai atsakė į visus klausimus' : 'Paleistas moderatoriaus rankiniu būdu',
          inline: true,
        }
      )
      .setTimestamp();
    await logChannel.send(withAllowedMentions({ embeds: [logEmbed] })).catch(() => {});
  }
}

async function unjailMember(interaction, targetUser) {
  if (!interaction.guild) {
    return interaction.reply({ content: 'Komanda veikia tik serveryje.', ephemeral: true });
  }

  const active = getActiveJailSession(interaction.guild.id, targetUser.id);
  if (!active) {
    return interaction.reply({ content: 'Šis narys šiuo metu nėra kalėjime.', ephemeral: true });
  }

  await interaction.deferReply({ ephemeral: true });
  await releaseFromJail(active, interaction.guild, 'released');

  return interaction.followUp({
    content: `✅ <@${targetUser.id}> sėkmingai paleistas iš kalėjimo, visi kanalai atkurti.`,
    ephemeral: true,
  });
}

async function handleJailMessage(message) {
  if (!message.guild || message.author.bot) return false;

  const session = getJailSessionByChannel(message.channel.id);
  if (!session) return false;

  // Tik kalinio žinutės skaitomos kaip atsakymai ar baudžiamas taginimas
  if (message.author.id !== session.user_id) return false;

  // 1. Tikrinam ar bando taginti (@here, @everyone, vartotojus, roles)
  if (isTagAttempt(message)) {
    jailUserMessageHistory.delete(session.user_id);
    await penalizeJailMember(message, 'tu neturi teisės taginti -1k.', 'Jail — bandymas taginti');
    return true;
  }

  // 2. Tikrinam ar spamina random kažką / floodina
  if (checkJailSpam(session.user_id, message.content)) {
    await penalizeJailMember(message, 'apsiramink... -1k', 'Jail — spamina random kažką');
    return true;
  }

  // 3. Tikrinam klausimo atsakymą
  let questions = [];
  try {
    questions = JSON.parse(session.questions_data);
  } catch (_) {
    questions = [];
  }

  if (!questions.length) return false;

  const currentIndex = session.current_question_index;
  const currentQ = questions[currentIndex];
  if (!currentQ) return false;

  const correct = isAnswerCorrect(message.content, currentQ.answers);
  const answer = quoteAnswer(message.content);
  const cardMember =
    message.member || (await message.guild.members.fetch(session.user_id).catch(() => null)) || message.author;

  if (!correct) {
    const wrong = (session.wrong_count || 0) + 1;
    db.prepare('UPDATE jail_sessions SET wrong_count = ?, streak = 0 WHERE id = ?').run(wrong, session.id);
    await updateJailCard(
      message.channel,
      session,
      buildJailCard({
        member: cardMember,
        session: { ...session, wrong_count: wrong, streak: 0 },
        questions,
        index: currentIndex,
        lastLine: `❌ Neteisingai${answer ? ` — ${answer}` : ''}. Bandyk dar kartą.`,
      })
    );
    setTimeout(() => message.delete().catch(() => {}), ANSWER_DELETE_MS);
    return true;
  }

  const nextIndex = currentIndex + 1;
  const streak = (session.streak || 0) + 1;

  if (nextIndex < questions.length) {
    db.prepare('UPDATE jail_sessions SET current_question_index = ?, streak = ? WHERE id = ?').run(
      nextIndex,
      streak,
      session.id
    );
    await updateJailCard(
      message.channel,
      session,
      buildJailCard({
        member: cardMember,
        session: { ...session, streak },
        questions,
        index: nextIndex,
        lastLine: `✅ Paskutinis atsakymas **teisingas**${answer ? ` — ${answer}` : ''}`,
      })
    );
    setTimeout(() => message.delete().catch(() => {}), ANSWER_DELETE_MS);
    return true;
  }

  // Visi klausimai atsakyti teisingai!
  setTimeout(() => message.delete().catch(() => {}), 1500);
  await releaseFromJail(session, message.guild, 'completed', message.member);
  return true;
}

/**
 * Narys išėjo būdamas kalėjime: kanalą triname, o sesija (klausimai + progresas) lieka „active“,
 * kad grįžus tęstų nuo to paties klausimo.
 */
async function handleJailMemberLeave(guild, userId) {
  const active = getActiveJailSession(guild.id, userId);
  if (!active?.channel_id) return;

  jailUserMessageHistory.delete(userId);
  db.prepare("UPDATE jail_sessions SET channel_id = '', question_message_id = NULL WHERE id = ?").run(
    active.id
  );

  const ch =
    guild.channels.cache.get(active.channel_id) ||
    (await guild.channels.fetch(active.channel_id).catch(() => null));
  if (ch) await ch.delete('Jail — narys išėjo iš serverio, progresas išsaugotas').catch(() => {});
}

async function handleJailMemberRejoin(member) {
  const active = getActiveJailSession(member.guild.id, member.id);
  if (!active) return;

  const guild = member.guild;
  let jailChannel = active.channel_id
    ? guild.channels.cache.get(active.channel_id) ||
      (await guild.channels.fetch(active.channel_id).catch(() => null))
    : null;

  if (jailChannel) {
    await jailChannel.permissionOverwrites
      .edit(member.id, {
        ViewChannel: true,
        SendMessages: true,
        ReadMessageHistory: true,
      })
      .catch(() => {});
  } else {
    jailChannel = await createJailChannel(guild, member).catch(err => {
      console.error('[jail] rejoin create channel error:', err?.message || err);
      return null;
    });
    if (!jailChannel) return;

    let questions = [];
    try {
      questions = JSON.parse(active.questions_data);
    } catch (_) {
      questions = [];
    }
    const index = Math.min(active.current_question_index, Math.max(questions.length - 1, 0));
    const mainMsg = questions.length
      ? await jailChannel
          .send(
            buildJailCard({
              member,
              session: active,
              questions,
              index,
              lastLine: `🔁 ${member}, grįžai — progresas išsaugotas, tęsi nuo **${index + 1} / ${questions.length}** klausimo.`,
              pingUserId: member.id,
            })
          )
          .catch(() => null)
      : null;

    db.prepare('UPDATE jail_sessions SET channel_id = ?, question_message_id = ? WHERE id = ?').run(
      jailChannel.id,
      mainMsg ? mainMsg.id : null,
      active.id
    );
  }

  const hiddenChannelIds = await hideGuildChannelsForMember(
    guild,
    member.id,
    jailChannel.id,
    jailChannel.parentId || config.jailCategoryId
  );

  db.prepare('UPDATE jail_sessions SET hidden_channel_ids = ? WHERE id = ?').run(
    JSON.stringify(hiddenChannelIds),
    active.id
  );
}

/** Paleidimo metu: perpiešia visų aktyvių kalinių korteles (pvz. senas embed panelės → nauja kortelė). */
async function refreshJailCards(client) {
  const rows = db
    .prepare("SELECT * FROM jail_sessions WHERE status = 'active' AND channel_id != ''")
    .all();
  for (const session of rows) {
    const guild = client.guilds.cache.get(session.guild_id);
    if (!guild) continue;
    const channel = await guild.channels.fetch(session.channel_id).catch(() => null);
    const member = await guild.members.fetch(session.user_id).catch(() => null);
    if (!channel || !member) continue;
    let questions = [];
    try {
      questions = JSON.parse(session.questions_data);
    } catch (_) {
      continue;
    }
    if (!questions.length) continue;
    const index = Math.min(session.current_question_index, questions.length - 1);
    await updateJailCard(
      channel,
      session,
      buildJailCard({
        member,
        session,
        questions,
        index,
        lastLine: `Rašyk atsakymą šiame kanale. Kad sugrįžtum, atsakyk į visus ${questions.length} klausimus.`,
      })
    );
  }
}

/** Paleidimo metu: ištrina kanalus tų kalinių, kurie išėjo kol botas buvo išjungtas (ar prieš šį pakeitimą). */
async function cleanupLeftJailChannels(client) {
  const rows = db
    .prepare("SELECT guild_id, user_id FROM jail_sessions WHERE status = 'active' AND channel_id != ''")
    .all();
  for (const row of rows) {
    const guild = client.guilds.cache.get(row.guild_id);
    if (!guild) continue;
    // Triname tik kai Discord aiškiai sako „Unknown Member“ — ne esant tinklo klaidai.
    const gone = await guild.members
      .fetch(row.user_id)
      .then(() => false)
      .catch(err => err?.code === 10007);
    if (gone) await handleJailMemberLeave(guild, row.user_id);
  }
}

module.exports = {
  jailMember,
  unjailMember,
  handleJailMessage,
  handleJailMemberRejoin,
  handleJailMemberLeave,
  cleanupLeftJailChannels,
  refreshJailCards,
  buildJailCard,
  getActiveJailSession,
  checkJailSpam,
  isRandomGibberish,
};
