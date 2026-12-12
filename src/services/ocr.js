const {
  AttachmentBuilder,
  ContainerBuilder,
  SectionBuilder,
  TextDisplayBuilder,
  ThumbnailBuilder,
  MediaGalleryBuilder,
  MediaGalleryItemBuilder,
  SeparatorBuilder,
  MessageFlags,
} = require('discord.js');
const db = require('../db');
const { fetchEvents, analyzeSessions, fmtDurMs } = require('./userStats');
const { getInviteStats } = require('./inviteTracking');
const { countTimeouts } = require('./timeoutHistory');
const { ocrImage } = require('../antiscam/ocrImage');
const { scoreText } = require('../antiscam/scoreText');
const config = require('../config');
const { buildScamLogRow } = require('./scamLogButtons');

const ENABLED = (process.env.SCAM_SCAN_ENABLED ?? 'true') !== 'false';
const THRESHOLD = parseInt(process.env.SCAM_SCORE_THRESHOLD ?? '4', 10);
const TIMEOUT_MS = parseInt(process.env.SCAM_TIMEOUT_MS || String(24 * 60 * 60 * 1000), 10);
/** Vienas admin pranešimas per vartotoją per šį langą (ms). */
const ALERT_COOLDOWN_MS = parseInt(
  process.env.SCAM_ALERT_COOLDOWN_MS || String(2 * 60 * 1000),
  10
);
const MAX_LOG_FILES = 10;
/** Naujas narys (auto ban vietoj timeout): serveryje mažiau nei N dienų ARBA mažiau nei M žinučių. */
const AUTOBAN_MAX_DAYS = parseInt(process.env.SCAM_AUTOBAN_MAX_DAYS || '7', 10);
const AUTOBAN_MAX_MESSAGES = parseInt(process.env.SCAM_AUTOBAN_MAX_MESSAGES || '20', 10);

/** @type {Map<string, number>} guildId:userId -> paskutinio admin alert laikas */
const recentScamAlerts = new Map();

function scamAlertKey(guildId, userId) {
  return `${guildId}:${userId}`;
}

/** Sinchroniškai — tik pirmas suveikimas per cooldown gauna admin postą. */
function claimScamAlert(guildId, userId) {
  const key = scamAlertKey(guildId, userId);
  const now = Date.now();
  const last = recentScamAlerts.get(key);
  if (last != null && now - last < ALERT_COOLDOWN_MS) {
    return false;
  }
  recentScamAlerts.set(key, now);
  if (recentScamAlerts.size > 2000) {
    for (const [k, ts] of recentScamAlerts) {
      if (now - ts >= ALERT_COOLDOWN_MS) recentScamAlerts.delete(k);
    }
  }
  return true;
}

async function applyScamTimeout(member) {
  try {
    await member.timeout(TIMEOUT_MS, 'Automatinis antiscam (OCR) — įtartinas paveikslas');
  } catch (e) {
    if (e?.code === 50013) {
      console.warn(
        '[antiscam] Nėra teisių „Timeout Members“ (Moderate Members) arba narys aukštesnis už botą.'
      );
    } else {
      console.error('[antiscam] Timeout nepavyko:', e?.message || e);
    }
  }
}

function isNewMember(member) {
  const days = member.joinedTimestamp ? (Date.now() - member.joinedTimestamp) / 864e5 : 0;
  const msgs =
    db
      .prepare('SELECT total_messages FROM levels WHERE user_id = ? AND guild_id = ?')
      .get(member.id, member.guild.id)?.total_messages ?? 0;
  return days < AUTOBAN_MAX_DAYS || msgs < AUTOBAN_MAX_MESSAGES;
}

/** @returns {Promise<boolean>} ar pavyko užbaninti */
async function applyScamBan(member) {
  try {
    await member.ban({
      reason: 'Automatinis antiscam (OCR) — naujas narys, įtartinas paveikslas',
      deleteMessageSeconds: 3600, // išvalo ir kitas paskutinės valandos jo žinutes
    });
    return true;
  } catch (e) {
    console.warn('[antiscam] Auto ban nepavyko, dedamas timeout:', e?.message || e);
    return false;
  }
}

async function deleteScamMessage(message) {
  try {
    await message.delete();
  } catch (e) {
    if (e?.code === 50013) {
      console.warn(
        '[antiscam] Nepavyko ištrinti originalios žinutės — reikia „Manage Messages“ kanale, kur buvo postas.'
      );
    } else if (e?.code !== 10008) {
      // 10008 = žinutė jau ištrinta (pvz. ban'as išvalė)
      console.error('[antiscam] Nepavyko ištrinti žinutės:', e?.message || e);
    }
  }
}

const ALLOWED_CHANNELS = process.env.SCAM_SCAN_CHANNEL_IDS
  ? new Set(process.env.SCAM_SCAN_CHANNEL_IDS.split(',').map(s => s.trim()).filter(Boolean))
  : null;

/**
 * Paveikslų OCR + įvertinimas. Jei suveikia — 24h timeout, be reakcijos ir be viešo atsakymo;
 * pranešimas į admin/mod kanalą (adminActionsChannelId) su priedais ir mygtukais.
 * @param {import('discord.js').Message} message
 */
async function handleAntiScam(message, previousMessage = null) {
  if (!ENABLED) return;
  if (message.webhookId) return;
  if (ALLOWED_CHANNELS && !ALLOWED_CHANNELS.has(message.channelId)) return;

  const imageAttachments = message.attachments.filter(att => {
    const mime = (att.contentType ?? '').split(';')[0].trim().toLowerCase();
    return mime.startsWith('image/') && mime !== 'image/gif' && att.size > 0;
  });

  if (imageAttachments.size === 0) return;

  let anyTriggered = false;
  let bestScore = 0;
  const allReasons = new Set();
  for (const [, att] of imageAttachments) {
    let text;
    try {
      text = await ocrImage(att.url, att.contentType, att.size);
    } catch (err) {
      console.error('[antiscam] OCR error', err?.message);
      continue;
    }
    if (!text) continue;
    const { score, reasons, triggered } = scoreText(text);
    if (triggered) anyTriggered = true;
    if (score > bestScore) bestScore = score;
    for (const r of reasons) allReasons.add(r);
  }

  if (!anyTriggered) return;

  const member = message.member;
  if (!member) return;

  const postAlert = claimScamAlert(message.guildId, message.author.id);

  // Nauji nariai (greičiausiai scam botai) — auto ban; aktyvūs (greičiausiai nulaužti) — timeout.
  const banned = isNewMember(member) && (await applyScamBan(member));
  if (!banned) await applyScamTimeout(member);
  if (!postAlert) {
    await deleteScamMessage(message);
    return;
  }

  const targetChannelId = config.adminActionsChannelId || config.logChannelId;
  if (!config.adminActionsChannelId) {
    console.warn(
      '[antiscam] ADMIN_ACTIONS_CHANNEL_ID nenustatytas — naudojamas logChannelId. Rekomenduojama atskiras admin kanalas.'
    );
  }
  const logCh = message.guild.channels.cache.get(targetChannelId);
  if (!logCh?.isTextBased()) {
    console.error(
      '[antiscam] Admin/log kanalas nerastas (adminActionsChannelId / logChannelId).'
    );
  }

  const files = [];
  let idx = 0;
  for (const [, att] of imageAttachments) {
    if (idx >= MAX_LOG_FILES) break;
    try {
      const res = await fetch(att.url);
      if (!res.ok) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      const ext =
        (att.name && att.name.includes('.')) ? att.name.split('.').pop() : 'png';
      files.push(
        new AttachmentBuilder(buf, { name: `scam-${message.id}-${idx + 1}.${ext}` })
      );
      idx++;
    } catch (err) {
      console.error('[antiscam] Nepavyko atsisiųsti priedo', err?.message);
    }
  }

  if (imageAttachments.size > MAX_LOG_FILES) {
    // still noted in embed
  }

  const payload = buildScamAlertPayload({
    message,
    member,
    files,
    previousMessage,
    bestScore,
    skippedFiles: Math.max(0, imageAttachments.size - MAX_LOG_FILES),
    banned,
  });

  if (logCh?.isTextBased()) {
    try {
      await logCh.send(payload);
    } catch (e) {
      if (e?.code === 50013) {
        console.warn('[antiscam] Log kanale nėra teisių: Send Messages, Attach Files, Embed.');
      } else {
        console.error('[antiscam] Siuntimas į log kanalą nepavyko:', e?.message || e);
      }
    }
  }

  await deleteScamMessage(message);
}

function memberSummary(member) {
  const guildId = member.guild.id;
  const userId = member.id;
  const now = Date.now();
  const lv = db
    .prepare('SELECT xp, level, total_messages FROM levels WHERE user_id = ? AND guild_id = ?')
    .get(userId, guildId);

  const { completed, openJoin } = analyzeSessions(fetchEvents(guildId, userId));
  let inServerMs = completed.reduce((sum, x) => sum + (x.leave - x.join), 0);
  if (openJoin !== null) inServerMs += now - openJoin;
  if (inServerMs <= 0 && member.joinedTimestamp) inServerMs = now - member.joinedTimestamp;

  const ago = ms => (ms > 0 ? `prieš ${fmtDurMs(ms)}` : '—');
  return [
    `Paskyra sukurta   ${ago(now - member.user.createdTimestamp)}`,
    `Serveryje nuo     ${member.joinedTimestamp ? ago(now - member.joinedTimestamp) : '—'}`,
    `Lygis / XP        ${lv?.level ?? 0} / ${Number(lv?.xp ?? 0).toLocaleString('lt-LT')}`,
    `Žinučių           ${(lv?.total_messages ?? 0).toLocaleString('lt-LT')}`,
    `Laikas serveryje  ${fmtDurMs(inServerMs)}`,
    `Pakvietimai       ${getInviteStats(userId, guildId).validCount}`,
    `Timeout istorija  ${countTimeouts(guildId, userId)}`,
  ].join('\n');
}

function previousMessageText(prev) {
  if (!prev) return '**Paskutinė žinutė prieš tai**\n_Ankstesnių žinučių nėra — tai pirma jo žinutė, kurią matė botas._';
  const ts = Math.floor(prev.at_ms / 1000);
  const head = `**Paskutinė žinutė prieš tai** · <#${prev.channel_id}> · <t:${ts}:R>`;
  const text = (prev.content || '').trim();
  const body = text
    ? text.split('\n').slice(0, 6).map(l => `> ${l}`).join('\n')
    : `> _[tik priedai: ${prev.attachments}]_`;
  return `${head}\n${body}`;
}

/** Components V2 admin pranešimas (variantas „A — nario kortelė“). */
function buildScamAlertPayload({ message, member, files, previousMessage, bestScore, skippedFiles, banned = false }) {
  const hours = Math.round(TIMEOUT_MS / 3600000);
  const roles = member.roles.cache
    .filter(r => r.id !== member.guild.id)
    .sort((x, y) => y.position - x.position)
    .map(r => r.toString())
    .join(', ');

  const container = new ContainerBuilder().addSectionComponents(
    new SectionBuilder()
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          `### 🚨 Įtartinas scam paveikslas\n${message.author} · \`${message.author.id}\`\n` +
            (banned
              ? `**Automatiškai užbanintas** (naujas narys) · žinutė ištrinta · ${message.channel}`
              : `Gavo **${hours} val. timeout** · žinutė ištrinta · ${message.channel}`)
        )
      )
      .setThumbnailAccessory(
        new ThumbnailBuilder().setURL(message.author.displayAvatarURL({ size: 128 }))
      )
  );

  if (files.length) {
    container.addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(
        files.map(file => new MediaGalleryItemBuilder().setURL(`attachment://${file.name}`))
      )
    );
  }

  container
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `**Apie narį**\n\`\`\`\n${memberSummary(member)}\n\`\`\`\n**Rolės:** ${(roles || '_tik @everyone_').slice(0, 900)}`
      )
    )
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(previousMessageText(previousMessage)))
    .addSeparatorComponents(new SeparatorBuilder())
    .addActionRowComponents(buildScamLogRow(message.guildId, message.author.id, { banned }))
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `-# Balas ${bestScore} / slenkstis ${THRESHOLD} · Automatinis skenavimas — gali klysti` +
          (skippedFiles ? ` · rodyti tik pirmi ${MAX_LOG_FILES} priedai` : '')
      )
    );

  return {
    components: [container],
    files,
    flags: MessageFlags.IsComponentsV2,
    // Paminėjimai V2 tekste pinguotų (rolės, narys, citata) — admin kanale niekam nepinguojam.
    allowedMentions: { parse: [] },
  };
}

module.exports = { handleAntiScam, buildScamAlertPayload };
