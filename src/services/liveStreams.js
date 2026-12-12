const {
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  TextDisplayBuilder,
  SeparatorBuilder,
  MediaGalleryBuilder,
  MediaGalleryItemBuilder,
  MessageFlags,
  escapeMarkdown,
} = require('discord.js');
const { XMLParser } = require('fast-xml-parser');
const db = require('../db');
const config = require('../config');
const { checkLive, checkVideoKind, isYoutubeShort, shortThumbnailUrl } = require('./youtubeLive');

const RSS_BASE = 'https://www.youtube.com/feeds/videos.xml?channel_id=';
const RSS_POLL_MS_DEFAULT = 2 * 60 * 1000;

const announceContent =
  'Opa @everyone, LITAS ką tik naujo kontento įkėlė❗ Pažiūrim😱';

const shortContent = 'Opa @everyone, LITAS ką tik naują short\'ą įkėlė❗ Pažiūrim😱';

const liveContent =
  'Opa @everyone, LITAS ką tik pakūrė tiesioginę transliaciją❗ Pažiūrim😱';

const adminLiveTestContent = 'LITAS dabar LIVE ❗ Pažiūrim😱';

const YT_FETCH_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  Accept: 'application/atom+xml,application/xml,text/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
};

const parser = new XMLParser({ ignoreAttributes: false });

function lastResortImageUrl(videoId) {
  return `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
}

// TikTok / Kick mygtukai tik live skelbimuose.
function buildWatchButtons(videoUrl, { live = false } = {}) {
  const buttons = [
    new ButtonBuilder()
      .setLabel(live ? 'YouTube' : 'Žiūrėti per YouTube')
      .setStyle(ButtonStyle.Link)
      .setURL(videoUrl)
      .setEmoji('🔴'),
  ];

  if (live && config.tiktokUrl) {
    buttons.push(
      new ButtonBuilder()
        .setLabel('TikTok')
        .setStyle(ButtonStyle.Link)
        .setURL(config.tiktokUrl)
        .setEmoji('⚫')
    );
  }

  if (live && config.kickUrl) {
    buttons.push(
      new ButtonBuilder()
        .setLabel('KICK')
        .setStyle(ButtonStyle.Link)
        .setURL(config.kickUrl)
        .setEmoji('🟢')
    );
  }

  return new ActionRowBuilder().addComponents(...buttons);
}

const KIND_LINE = { video: '🎬 Naujas video · LITASTV', short: '📱 Short · LITASTV', live: '📡 Transliacija prasidėjo' };

/**
 * Skelbimas kaip Components V2 kortelė. kind: 'video' | 'short' | 'live'.
 * ping=false — tas pats tekstas, bet @everyone nepingina (admin testas).
 */
function buildYoutubePayload(video, { kind = 'video', text, imageUrl, ping = true } = {}) {
  const title = escapeMarkdown(String(video.title || 'Naujas video').replace(/[[\]]/g, '')).slice(0, 200);
  const ts = Math.floor((Date.parse(video.published) || Date.now()) / 1000);
  const when = kind === 'live' ? ` <t:${ts}:R>` : ` · <t:${ts}:R>`;

  const container = new ContainerBuilder();
  if (kind === 'live') {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent('### 🔴 LITAS DABAR LIVE'));
  }
  container
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(text))
    .addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(
        new MediaGalleryItemBuilder().setURL(imageUrl || lastResortImageUrl(video.videoId)).setDescription(title.slice(0, 100))
      )
    )
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`### [${title}](${video.url})\n-# ${KIND_LINE[kind]}${when}`)
    )
    .addSeparatorComponents(new SeparatorBuilder())
    .addActionRowComponents(buildWatchButtons(video.url, { live: kind === 'live' }));

  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: ping ? ['everyone'] : [] },
  };
}

function formatYoutubePublishedForLog(published) {
  if (!published || typeof published !== 'string') return '—';
  const t = new Date(published).getTime();
  if (!Number.isFinite(t)) return published.slice(0, 160);
  return `<t:${Math.floor(t / 1000)}:F>`;
}

function buildYoutubeStaffLogEmbed(video) {
  const titleTrunc =
    video.title.length > 1000
      ? `${video.title.slice(0, 997)}…`
      : (video.title || '*(be pavadinimo)*');

  return new EmbedBuilder()
    .setTitle('Naujas kontentas')
    .setURL(video.url)
    .setColor(0x5865f2)
    .addFields(
      { name: 'Video ID', value: `\`${video.videoId}\``, inline: true },
      { name: 'Pavadinimas', value: titleTrunc, inline: false },
      {
        name: 'RSS „published“',
        value: formatYoutubePublishedForLog(video.published),
        inline: true,
      }
    )
    .setFooter({ text: 'YouTube RSS' })
    .setTimestamp();
}

async function logYoutubeAnnouncementDebug(client, video) {
  const id = config.logChannelId;
  if (!id) return;
  const ch = client.channels.cache.get(id);
  if (!ch?.send) return;
  try {
    await ch.send({ embeds: [buildYoutubeStaffLogEmbed(video)] });
  } catch (e) {
    console.warn('[youtube] nepavyko išsiųsti į LOG_CHANNEL_ID:', e?.message || e);
  }
}

function formatLiveTestError(err) {
  const msg = String(err?.message || err || 'Nežinoma klaida');
  if (err?.name === 'TimeoutError' || /timeout/i.test(msg)) {
    return `Timeout — ${msg}`;
  }
  return msg.slice(0, 500);
}

function describeRssCheck(check) {
  if (check.status === 'found') return '✅ naujausias įrašas gautas';
  if (check.status === 'empty') return '⚪ feed tuščias';
  if (check.status === 'error') return `❌ ${check.error}`;
  return '—';
}

function buildAdminLiveActionLogEmbed(data) {
  const { kind, ok, reason, video, checks, requestedBy, message, announced } = data;
  const isTest = kind === 'test';
  const label = isTest ? 'Admin test live' : 'Admin live check';
  const footer = isTest ? '/admin test live' : '/admin live check';

  let color = 0x5865f2;
  if (ok && reason === 'already_posted') color = 0xfaa61a;
  else if (ok) color = 0x57f287;
  else if (reason === 'not_new') color = 0xfaa61a;
  else color = 0xed4245;

  const embed = new EmbedBuilder()
    .setTitle(ok ? `${label} — sėkmė` : `${label} — nesėkmė`)
    .setColor(color)
    .setTimestamp()
    .setFooter({ text: footer });

  if (requestedBy) {
    embed.addFields({ name: 'Paleido', value: requestedBy, inline: true });
  }

  embed.addFields({
    name: 'YouTube RSS',
    value: describeRssCheck(checks.rss),
    inline: false,
  });

  if (video) {
    const titleTrunc =
      video.title.length > 1000 ? `${video.title.slice(0, 997)}…` : (video.title || '*(be pavadinimo)*');
    embed.addFields(
      { name: 'Video ID', value: `\`${video.videoId}\``, inline: true },
      { name: 'Pavadinimas', value: titleTrunc, inline: false },
      { name: 'Nuoroda', value: video.url, inline: false }
    );
  }

  if (typeof announced === 'boolean') {
    const announceText = announced
      ? isTest
        ? 'Išsiųstas (be @everyone)'
        : 'Išsiųstas į announce kanalą (su @everyone)'
      : 'Neišsiųstas';
    embed.addFields({ name: 'Skelbimas', value: announceText, inline: true });
  }

  if (message) {
    embed.addFields({ name: 'Rezultatas', value: message.slice(0, 1000), inline: false });
  }

  return embed;
}

async function logAdminLiveActionResult(client, data) {
  const id = config.logChannelId;
  if (!id) return;
  const ch = client.channels.cache.get(id);
  if (!ch?.send) return;
  try {
    await ch.send({ embeds: [buildAdminLiveActionLogEmbed(data)] });
  } catch (e) {
    console.warn('[youtube][admin] LOG_CHANNEL_ID:', e?.message || e);
  }
}

function parseVideosFromRssXml(xml, limit = 1) {
  const parsed = parser.parse(xml);
  const rawEntries = parsed?.feed?.entry;
  if (!rawEntries) return [];

  const entries = Array.isArray(rawEntries) ? rawEntries : [rawEntries];
  const out = [];

  for (const entry of entries.slice(0, limit)) {
    const videoId = entry['yt:videoId'] || entry.videoId;
    if (!videoId) continue;

    const titleRaw = entry.title;
    const titleStr =
      typeof titleRaw === 'string'
        ? titleRaw
        : titleRaw && typeof titleRaw === 'object' && titleRaw['#text']
          ? String(titleRaw['#text'])
          : 'Naujas video';

    out.push({
      videoId,
      title: titleStr,
      url: `https://www.youtube.com/watch?v=${videoId}`,
      author: entry.author?.name || 'YouTube',
      published: entry.published,
    });
  }

  return out;
}

async function fetchNewestVideoFromChannelRss(ytChannelId) {
  const url = `${RSS_BASE}${ytChannelId}`;
  const res = await fetch(url, {
    signal: AbortSignal.timeout(15000),
    headers: YT_FETCH_HEADERS,
  });

  if (!res.ok) {
    if (res.status === 404) {
      console.warn('[youtube][rss] 404 — patikrink YOUTUBE_CHANNEL_ID (UC…).');
    }
    throw new Error(`RSS HTTP ${res.status}`);
  }

  const xml = await res.text();
  const entries = parseVideosFromRssXml(xml, 1);
  return entries[0] ?? null;
}

async function detectYoutubeFromRss(ytChannelId) {
  const checks = { rss: { status: 'pending', error: null } };

  try {
    const video = await fetchNewestVideoFromChannelRss(ytChannelId);
    checks.rss.status = video ? 'found' : 'empty';
    return { video, checks };
  } catch (e) {
    checks.rss.status = 'error';
    checks.rss.error = formatLiveTestError(e);
    console.warn('[youtube][rss]:', e?.message || e);
    return { video: null, checks };
  }
}

function isYoutubeVideoAlreadyAnnounced(ytChannelId, videoId) {
  const row = db
    .prepare(
      `SELECT 1 FROM youtube_announced_videos
       WHERE yt_channel_id = ? AND video_id = ?`
    )
    .get(ytChannelId, videoId);
  return Boolean(row);
}

function markYoutubeVideoAnnounced(ytChannelId, videoId) {
  db.prepare(
    `INSERT INTO youtube_state (yt_channel_id, last_video_id)
     VALUES (?, ?)
     ON CONFLICT (yt_channel_id) DO UPDATE SET last_video_id = excluded.last_video_id`
  ).run(ytChannelId, videoId);

  db.prepare(
    `INSERT INTO youtube_announced_videos (yt_channel_id, video_id)
     VALUES (?, ?)
     ON CONFLICT (yt_channel_id, video_id) DO NOTHING`
  ).run(ytChannelId, videoId);
}

/**
 * kind 'video' — RSS įrašas; prieš skelbiant tikrinam video puslapį, kad transliacijų
 * (gyvų, suplanuotų, pasibaigusių) neskelbtume kaip naujo kontento.
 * kind 'live' — jau patvirtinta /live patikra.
 * Kiekvienas video ID skelbiamas tik vieną kartą (youtube_announced_videos).
 */
async function maybeAnnounceYoutubeVideo(client, video, kind = 'video') {
  const ytId = config.youtubeChannelId;
  if (!ytId || !video?.videoId) return { posted: false, reason: 'missing_video' };

  const announceChannel = config.youtubeAnnounceChannelId
    ? client.channels.cache.get(config.youtubeAnnounceChannelId)
    : null;

  if (!announceChannel?.send) return { posted: false, reason: 'no_channel' };

  const videoKey = `${ytId}:${video.videoId}`;
  if (announcingVideoKeys.has(videoKey)) return { posted: false, reason: 'in_flight' };
  if (isYoutubeVideoAlreadyAnnounced(ytId, video.videoId)) {
    return { posted: false, reason: 'already_announced_video' };
  }

  announcingVideoKeys.add(videoKey);
  try {
    if (kind === 'video') {
      const check = await checkVideoKind(video.videoId);
      if (check.status === 'ended') {
        // Transliacijos įrašas / premjera — ne naujas kontentas, daugiau netikrinam.
        markYoutubeVideoAnnounced(ytId, video.videoId);
        return { posted: false, reason: 'stream_recording' };
      }
      if (check.status === 'live' || check.status === 'upcoming') {
        return { posted: false, reason: 'is_live' };
      }
      if (check.status !== 'video') {
        console.warn(`[youtube] video ${video.videoId} tipas neaiškus (${check.reason || check.status}) — bandysim vėliau.`);
        return { posted: false, reason: 'kind_unknown' };
      }
    }

    let postKind = kind === 'live' ? 'live' : 'video';
    let imageUrl;
    if (postKind === 'video' && (await isYoutubeShort(video.videoId))) {
      postKind = 'short';
      imageUrl = await shortThumbnailUrl(video.videoId);
    }
    const text = { live: liveContent, short: shortContent, video: announceContent }[postKind];
    await announceChannel.send(buildYoutubePayload(video, { kind: postKind, text, imageUrl }));

    await logYoutubeAnnouncementDebug(client, video);
    markYoutubeVideoAnnounced(ytId, video.videoId);

    return { posted: true };
  } finally {
    announcingVideoKeys.delete(videoKey);
  }
}

async function checkYoutubeLive(client) {
  const status = await checkLive(config.youtubeChannelId);
  if (status.status === 'unknown') {
    console.warn('[youtube][live] būsena neaiški:', status.reason);
    return;
  }
  if (status.status !== 'live') return;

  await maybeAnnounceYoutubeVideo(
    client,
    {
      videoId: status.videoId,
      title: status.title || 'Tiesioginė transliacija',
      url: `https://www.youtube.com/watch?v=${status.videoId}`,
    },
    'live'
  );
}

let rssInFlight = false;
const announcingVideoKeys = new Set();

async function checkYoutubeRss(client) {
  const ytId = config.youtubeChannelId;
  if (!ytId) return;
  if (rssInFlight) return;
  rssInFlight = true;

  try {
    await checkYoutubeLive(client);
  } catch (e) {
    console.error('[youtube][live] poll error:', e?.message || e);
  }

  try {
    const video = await fetchNewestVideoFromChannelRss(ytId);
    if (!video) return;

    await maybeAnnounceYoutubeVideo(client, video);
  } catch (e) {
    console.error('[youtube][rss] poll error:', e?.message || e);
  } finally {
    rssInFlight = false;
  }
}

async function forceTestLiveAnnouncement(client, options = {}) {
  const requestedBy = options.requestedBy || null;
  const checks = { rss: { status: 'pending', error: null } };

  const finish = async result => {
    await logAdminLiveActionResult(client, {
      kind: 'test',
      ...result,
      checks,
      requestedBy,
    });
    return { ok: result.ok, message: result.message };
  };

  try {
    const ytId = config.youtubeChannelId;
    if (!ytId) {
      return finish({
        ok: false,
        reason: 'config',
        message: 'YOUTUBE_CHANNEL_ID nenustatytas .env.',
      });
    }

    // Testas siunčiamas ten, kur paleista komanda; be jos — į skelbimų kanalą.
    const announceChannelId = options.channel?.id || config.youtubeAnnounceChannelId;
    if (!announceChannelId) {
      return finish({
        ok: false,
        reason: 'config',
        message: 'YOUTUBE_ANNOUNCE_CHANNEL_ID nenustatytas .env.',
      });
    }

    const announceChannel = options.channel || client.channels.cache.get(announceChannelId);
    if (!announceChannel?.send) {
      return finish({
        ok: false,
        reason: 'config',
        message: 'Skelbimo kanalas nerastas arba botas negali ten siųsti.',
      });
    }

    const detected = await detectYoutubeFromRss(ytId);
    Object.assign(checks, detected.checks);
    const { video } = detected;

    if (!video) {
      const message =
        checks.rss.status === 'error'
          ? 'RSS klaida — detalės log kanale.'
          : 'RSS feed tuščias arba kanalas nerastas.';
      return finish({
        ok: false,
        reason: checks.rss.status === 'error' ? 'error' : 'not_new',
        message,
        announced: false,
      });
    }

    await announceChannel.send(
      buildYoutubePayload(video, { kind: 'live', text: adminLiveTestContent, ping: false })
    );

    return finish({
      ok: true,
      reason: 'rss',
      video,
      announced: true,
      message: `Naujausias RSS įrašas — testinis skelbimas išsiųstas į ${announceChannel} (be @everyone): **${video.title}** (\`${video.videoId}\`).`,
    });
  } catch (e) {
    const message = formatLiveTestError(e);
    console.error('[youtube][test] fatal:', e?.stack || e?.message || e);
    await logAdminLiveActionResult(client, {
      kind: 'test',
      ok: false,
      reason: 'fatal',
      message,
      checks,
      requestedBy,
      announced: false,
    });
    return { ok: false, message: `Klaida: ${message}` };
  }
}

async function adminLiveCheck(client, options = {}) {
  const requestedBy = options.requestedBy || null;
  const checks = { rss: { status: 'pending', error: null } };

  const finish = async result => {
    await logAdminLiveActionResult(client, {
      kind: 'check',
      ...result,
      checks,
      requestedBy,
    });
    return { ok: result.ok, message: result.message };
  };

  try {
    const ytId = config.youtubeChannelId;
    if (!ytId) {
      return finish({
        ok: false,
        reason: 'config',
        message: 'YOUTUBE_CHANNEL_ID nenustatytas .env.',
      });
    }

    if (!config.youtubeAnnounceChannelId) {
      return finish({
        ok: false,
        reason: 'config',
        message: 'YOUTUBE_ANNOUNCE_CHANNEL_ID nenustatytas .env.',
      });
    }

    const detected = await detectYoutubeFromRss(ytId);
    Object.assign(checks, detected.checks);
    const { video } = detected;

    if (!video) {
      const message =
        checks.rss.status === 'error'
          ? 'RSS klaida — detalės log kanale.'
          : 'RSS feed tuščias arba kanalas nerastas.';
      return finish({
        ok: false,
        reason: checks.rss.status === 'error' ? 'error' : 'not_new',
        message,
        announced: false,
      });
    }

    const announceResult = await maybeAnnounceYoutubeVideo(client, video);

    if (announceResult.posted) {
      return finish({
        ok: true,
        reason: 'posted',
        video,
        announced: true,
        message: `Naujas RSS įrašas — skelbimas išsiųstas su @everyone: **${video.title}** (\`${video.videoId}\`).`,
      });
    }

    if (announceResult.reason === 'already_announced_video') {
      return finish({
        ok: true,
        reason: 'already_posted',
        video,
        announced: false,
        message: `RSS naujausias **${video.title}** (\`${video.videoId}\`) jau buvo skelbta — nieko nepostinta.`,
      });
    }

    const reasonMessages = {
      no_channel: 'Skelbimo kanalas nerastas arba botas negali ten siųsti.',
      in_flight: 'Skelbimas jau vykdomas — bandyk dar kartą po kelių sekundžių.',
      missing_video: 'RSS įrašas neturi video ID.',
      stream_recording: 'Naujausias RSS įrašas — transliacijos įrašas / premjera, kaip kontentas neskelbiamas.',
      is_live: 'Naujausias RSS įrašas — gyva ar suplanuota transliacija; ją skelbia live patikra.',
      kind_unknown: 'Nepavyko nustatyti, ar tai transliacija — bandysim kitą ciklą.',
    };

    return finish({
      ok: false,
      reason: announceResult.reason || 'unknown',
      video,
      announced: false,
      message: reasonMessages[announceResult.reason] || 'Skelbimo išsiųsti nepavyko.',
    });
  } catch (e) {
    const message = formatLiveTestError(e);
    console.error('[youtube][check] fatal:', e?.stack || e?.message || e);
    await logAdminLiveActionResult(client, {
      kind: 'check',
      ok: false,
      reason: 'fatal',
      message,
      checks,
      requestedBy,
      announced: false,
    });
    return { ok: false, message: `Klaida: ${message}` };
  }
}

function startLiveStreamPoller(client) {
  const ytId = config.youtubeChannelId;
  if (!ytId) return;

  db.prepare(
    `INSERT INTO youtube_state (yt_channel_id, last_video_id)
     VALUES (?, '')
     ON CONFLICT (yt_channel_id) DO NOTHING`
  ).run(ytId);

  const rssMs = config.youtubeRssPollIntervalMs || RSS_POLL_MS_DEFAULT;

  setTimeout(() => checkYoutubeRss(client), 10_000);
  setInterval(() => checkYoutubeRss(client), rssMs);
}

module.exports = {
  buildYoutubePayload,
  startLiveStreamPoller,
  forceTestLiveAnnouncement,
  adminLiveCheck,
};
