const db = require('../db');

const MAX_CONTENT = 300;

/**
 * Išsaugo nario paskutinę žinutę (tik vieną per narį) ir grąžina ankstesnę.
 * @returns {{ channel_id: string, content: string, attachments: number, at_ms: number } | null}
 */
function recordLastMessage(message) {
  try {
    const previous = db
      .prepare(
        'SELECT channel_id, content, attachments, at_ms FROM member_last_message WHERE guild_id = ? AND user_id = ?'
      )
      .get(message.guild.id, message.author.id);
    db.prepare(
      `INSERT INTO member_last_message (guild_id, user_id, channel_id, content, attachments, at_ms)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (guild_id, user_id) DO UPDATE SET
         channel_id = excluded.channel_id, content = excluded.content,
         attachments = excluded.attachments, at_ms = excluded.at_ms`
    ).run(
      message.guild.id,
      message.author.id,
      message.channel.id,
      (message.content || '').slice(0, MAX_CONTENT),
      message.attachments?.size ?? 0,
      message.createdTimestamp || Date.now()
    );
    return previous || null;
  } catch (e) {
    console.error('[lastMessage]', e?.message || e);
    return null;
  }
}

module.exports = { recordLastMessage };
