// /auto-pin: once a day, pin the messages in a channel that match a description.
//
// Each night at the set time, the bot reads the last 24 hours of the channel,
// asks the AI which messages clearly match the rule, and pins up to
// `max_pins` of them (default 5, up to 50). A scheduled run only gets 50
// requests, so the pins go out in batches of PINS_PER_RUN; the rest wait in
// `pending_pins` and the next 5-minute runs finish them. The optional report
// lists jump links only, never message text, so a report channel can't leak a
// private channel's content.

import { extractStructured } from "../claude.js";
import {
  NO_MENTIONS,
  UserFacingError,
  authorName,
  canManageChannels,
  discordApi,
  editOriginal,
  fetchHistory,
  getOption,
  getSubcommand,
  sendChannelMessage,
  splitMessage,
  targetChannel,
} from "../discord.js";
import { dueInOrder, formatTime, initialLastSent, localNow, parseScheduleTime } from "../schedule.js";
import { hiddenNote, visibleRows } from "../visibility.js";

const DEFAULT_TIME = "11pm";
export const DEFAULT_MAX_PINS = 5;
// Most pins per channel per day. Discord allows 250 pins per channel, so a
// higher cap would fill a busy channel within days.
export const MAX_PINS_LIMIT = 50;
// Each pin is its own request and a scheduled run gets 50, so pin at most
// this many per run and leave the rest for the next runs.
export const PINS_PER_RUN = 20;
// Each auto-pin channel makes a paid AI call every day.
export const MAX_PER_SERVER = 10;
// Give up on a batch that keeps failing instead of retrying it forever.
const MAX_BATCH_TRIES = 3;
const PREVIEW_LINES = 8;
const SCAN_MESSAGES = 300;
const WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_PINS_ERROR = 30003; // Discord: "Maximum number of pins reached"

const schema = (max) => ({
  type: "object",
  properties: {
    indexes: {
      type: "array",
      items: { type: "integer" },
      maxItems: max,
      description: `Indexes of messages that clearly match, best first (at most ${max}; empty if none match)`,
    },
  },
  required: ["indexes"],
});

const clampMax = (n) => Math.min(MAX_PINS_LIMIT, Math.max(1, Number(n) || DEFAULT_MAX_PINS));

async function ensureTable(env) {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS auto_pins (
       channel_id TEXT PRIMARY KEY,
       guild_id TEXT,
       rule TEXT NOT NULL,
       hour INTEGER NOT NULL,
       minute INTEGER NOT NULL,
       report_channel_id TEXT,
       last_sent TEXT,
       created_by TEXT,
       created_at INTEGER NOT NULL DEFAULT (unixepoch())
     )`,
  ).run();
  // Tables made before the daily limit was adjustable lack this column.
  await env.DB.prepare("ALTER TABLE auto_pins ADD COLUMN max_pins INTEGER").run().catch(() => {});
  // Pins picked today that haven't gone out yet (JSON), for batching across runs.
  await env.DB.prepare("ALTER TABLE auto_pins ADD COLUMN pending_pins TEXT").run().catch(() => {});
}

const short = (text, n) => {
  const t = (text || "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** The last day's unpinned, human messages in a channel that match the rule. */
export async function findMatches(env, channelId, rule, maxPins = DEFAULT_MAX_PINS) {
  const max = clampMax(maxPins);
  const since = new Date(Date.now() - WINDOW_MS);
  const history = await fetchHistory(env, channelId, SCAN_MESSAGES, { since });
  const pool = history.filter((m) => !m.author?.bot && !m.pinned && m.content?.trim()).reverse();
  if (!pool.length) return [];

  const { indexes = [] } = await extractStructured(env, {
    system:
      "You pick Discord messages to pin. Only pick messages that clearly and specifically match the description; " +
      "when unsure, leave it out. Never pick anything mean, embarrassing or private. It's fine to pick none.",
    prompt:
      `Pin messages that match: "${rule}"\n\nMessages (index: author: text), oldest first:\n` +
      pool.map((m, i) => `${i}: ${authorName(m)}: ${short(m.content, 300)}`).join("\n"),
    toolName: "pick_messages",
    description: "Choose which messages to pin",
    schema: schema(max),
  });

  const picked = [...new Set(indexes)].filter((i) => Number.isInteger(i) && pool[i]);
  return picked.slice(0, max).map((i) => pool[i]);
}

/** Pin messages; returns which were pinned and whether the channel is full. */
export async function pinAll(env, channelId, messages) {
  const pinned = [];
  for (const m of messages) {
    try {
      await discordApi(env, `/channels/${channelId}/messages/pins/${m.id}`, { method: "PUT" });
      pinned.push(m);
    } catch (err) {
      if (err.status === 403) {
        throw new UserFacingError(
          "📌 I don't have permission to pin there. Re-invite me with the Pin Messages permission (see the README's invite link).",
        );
      }
      if (String(err.message).includes(String(MAX_PINS_ERROR))) return { pinned, full: true };
      // Out of requests for this run: stop here so the next run retries the batch.
      if (/too many subrequests/i.test(String(err.message))) throw err;
      console.warn(`Couldn't pin ${m.id} in ${channelId}:`, err.message);
    }
  }
  return { pinned, full: false };
}

const link = (guildId, channelId, id) => `https://discord.com/channels/${guildId}/${channelId}/${id}`;

function describe(p) {
  return `<#${p.channel_id}>: "${p.rule}" at ${formatTime(p)}, up to ${clampMax(p.max_pins)}/day${p.report_channel_id ? `, report in <#${p.report_channel_id}>` : ""}`;
}

export async function autoPin(interaction, env) {
  const action = getSubcommand(interaction) ?? "list";
  const timeZone = env.TIMEZONE || "America/New_York";
  if (!interaction.guild_id) throw new UserFacingError("Auto-pin only works inside a server.");
  await ensureTable(env);
  const reply = (content) => editOriginal(env, interaction, { content, allowed_mentions: NO_MENTIONS });

  if ((action === "setup" || action === "off") && !canManageChannels(interaction)) {
    throw new UserFacingError("🔒 Only people who can manage channels can set up or stop auto-pin.");
  }

  if (action === "setup") {
    const channelId = targetChannel(interaction, "auto-pin");
    const rule = getOption(interaction, "rule").trim();
    const time = parseScheduleTime(getOption(interaction, "time") ?? DEFAULT_TIME);
    const reportChannelId = getOption(interaction, "report") ?? null;
    const maxPins = clampMax(getOption(interaction, "max"));
    const lastSent = initialLastSent({ frequency: "daily", ...time }, localNow(timeZone));
    const { results: existing } = await env.DB.prepare("SELECT channel_id FROM auto_pins WHERE guild_id = ?")
      .bind(interaction.guild_id)
      .all();
    if (existing.filter((p) => p.channel_id !== channelId).length >= MAX_PER_SERVER) {
      throw new UserFacingError(`This server already has ${MAX_PER_SERVER} auto-pin channels. Stop one with \`/auto-pin off\` first.`);
    }
    await env.DB.prepare(
      `INSERT INTO auto_pins (channel_id, guild_id, rule, hour, minute, report_channel_id, last_sent, created_by, max_pins)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(channel_id) DO UPDATE SET rule = excluded.rule, hour = excluded.hour, minute = excluded.minute,
         report_channel_id = excluded.report_channel_id, max_pins = excluded.max_pins,
         last_sent = CASE
           WHEN auto_pins.pending_pins IS NOT NULL
             AND auto_pins.rule IS excluded.rule
             AND COALESCE(auto_pins.max_pins, ${DEFAULT_MAX_PINS}) IS excluded.max_pins
             AND (excluded.last_sent IS NULL OR (auto_pins.last_sent IS NOT NULL AND auto_pins.last_sent >= excluded.last_sent))
           THEN auto_pins.last_sent
           ELSE excluded.last_sent
         END,
         pending_pins = CASE
           WHEN auto_pins.rule IS NOT excluded.rule OR COALESCE(auto_pins.max_pins, ${DEFAULT_MAX_PINS}) IS NOT excluded.max_pins THEN NULL
           ELSE auto_pins.pending_pins
         END`,
    )
      .bind(channelId, interaction.guild_id, rule, time.hour, time.minute, reportChannelId, lastSent, interaction.member?.user?.id ?? null, maxPins)
      .run();
    await reply(
      `📌 Every day at **${formatTime(time)}** I'll pin up to ${maxPins} messages from the last 24 hours in <#${channelId}> that match:\n> ${rule}\n` +
        "Run `/auto-pin now` there to preview what I'd pick.",
    );
    return;
  }

  if (action === "off") {
    const channelId = getOption(interaction, "channel") ?? interaction.channel_id;
    const { meta } = await env.DB.prepare("DELETE FROM auto_pins WHERE channel_id = ?").bind(channelId).run();
    await reply(meta?.changes === 0 ? `Auto-pin isn't set up for <#${channelId}>.` : `🛑 Stopped auto-pin in <#${channelId}>. Existing pins stay.`);
    return;
  }

  if (action === "now") {
    // A preview: shows what would be pinned, pins nothing.
    const channelId = targetChannel(interaction, "preview");
    const saved = await env.DB.prepare("SELECT rule, max_pins FROM auto_pins WHERE channel_id = ?").bind(channelId).first();
    const rule = getOption(interaction, "rule") ?? saved?.rule;
    const maxPins = clampMax(getOption(interaction, "max") ?? saved?.max_pins);
    if (!rule) throw new UserFacingError('🤔 Tell me what to look for, like `/auto-pin now rule:"restaurant recs"`.');
    const matches = await findMatches(env, channelId, rule, maxPins);
    // Up to 50 lines wouldn't fit in one Discord message, so show the first few.
    const extra = matches.length - PREVIEW_LINES;
    await reply(
      matches.length
        ? `📌 **Preview:** I'd pin ${matches.length} from the last 24 hours in <#${channelId}> (nothing was pinned):\n` +
            matches
              .slice(0, PREVIEW_LINES)
              .map((m) => `• "${short(m.content, 80)}" · ${authorName(m)} ${link(interaction.guild_id, channelId, m.id)}`)
              .join("\n") +
            (extra > 0 ? `\n…and ${extra} more.` : "")
        : `📌 Nothing from the last 24 hours in <#${channelId}> matches "${rule}".`,
    );
    return;
  }

  // list
  const { results } = await env.DB.prepare("SELECT * FROM auto_pins WHERE guild_id = ?").bind(interaction.guild_id).all();
  // Rules are free text, so a private channel's only show up in that channel.
  const { shown, hidden } = await visibleRows(env, interaction.guild_id, interaction.channel_id, results);
  await reply(
    shown.length
      ? `📌 **Auto-pin**\n${shown.map(describe).join("\n")}${hiddenNote(hidden, "auto-pin")}`
      : hidden
        ? `No auto-pins to show here.${hiddenNote(hidden, "auto-pin")}`
        : "Auto-pin isn't set up anywhere yet. Someone who can manage channels can run `/auto-pin setup`.",
  );
}

const readPending = (p) => {
  try {
    const pending = JSON.parse(p.pending_pins || "null");
    return Array.isArray(pending?.ids) ? pending : null;
  } catch {
    return null;
  }
};

const savePending = (env, channelId, pending) =>
  env.DB.prepare("UPDATE auto_pins SET pending_pins = ? WHERE channel_id = ?")
    .bind(pending ? JSON.stringify(pending) : null, channelId)
    .run();

async function sendReport(env, p, pinnedIds, full) {
  if (!p.report_channel_id || (!pinnedIds.length && !full)) return;
  const lines = [`📌 Pinned ${pinnedIds.length} message${pinnedIds.length === 1 ? "" : "s"} in <#${p.channel_id}> today:`];
  lines.push(...pinnedIds.map((id) => link(p.guild_id, p.channel_id, id)));
  if (full) lines.push("⚠️ That channel hit Discord's 250-pin limit; unpin some to keep auto-pin working.");
  // 50 links don't fit in one Discord message.
  for (const content of splitMessage(lines.join("\n"))) {
    await sendChannelMessage(env, p.report_channel_id, { content, allowed_mentions: NO_MENTIONS });
  }
}

/**
 * Pin the next batch of a channel's pending pins. The batch stays saved until
 * it's done, so if the run dies partway (for example on Cloudflare's request
 * limit) the next run retries it; re-pinning a pinned message is harmless.
 */
async function pinNextBatch(env, p, pending) {
  if (pending.tries >= MAX_BATCH_TRIES) {
    console.error(`Auto-pin for ${p.channel_id}: giving up on ${pending.ids.length} pins after ${pending.tries} tries`);
    await savePending(env, p.channel_id, null);
    await sendReport(env, p, pending.pinned, false);
    return;
  }
  await savePending(env, p.channel_id, { ...pending, tries: pending.tries + 1 });
  const batch = pending.ids.slice(0, PINS_PER_RUN);
  const rest = pending.ids.slice(PINS_PER_RUN);
  const { pinned, full } = await pinAll(env, p.channel_id, batch.map((id) => ({ id })));
  const pinnedIds = [...pending.pinned, ...pinned.map((m) => m.id)];
  if (full || !rest.length) {
    await savePending(env, p.channel_id, null);
    await sendReport(env, p, pinnedIds, full);
  } else {
    await savePending(env, p.channel_id, { ids: rest, pinned: pinnedIds, tries: 0 });
  }
}

/**
 * Each run does one auto-pin batch: first the next channel that's due (so
 * late-night schedules aren't pushed past their grace window), otherwise a
 * channel with pins left over from an earlier run. A batch of 20 pins uses
 * about 25 of the run's 50 requests. Others go out on the next 5-minute runs.
 */
export async function runDueAutoPins(env, { limit = 1, now = localNow(env.TIMEZONE || "America/New_York") } = {}) {
  if (!env.DB || limit <= 0) return 0;
  await ensureTable(env);
  const { results } = await env.DB.prepare("SELECT * FROM auto_pins").all();

  const due = dueInOrder(
    results.filter((r) => !readPending(r)),
    now,
    (r) => ({ frequency: "daily", ...r }),
  ).slice(0, limit);
  if (due.length) {
    for (const { row: p, date } of due) {
      // Claim it first so an overlapping run can't pin twice.
      await env.DB.prepare("UPDATE auto_pins SET last_sent = ? WHERE channel_id = ?").bind(date, p.channel_id).run();
      try {
        const matches = await findMatches(env, p.channel_id, p.rule, p.max_pins);
        if (!matches.length) continue;
        await pinNextBatch(env, p, { ids: matches.map((m) => m.id), pinned: [], tries: 0 });
      } catch (err) {
        console.error(`Auto-pin for ${p.channel_id} failed:`, err);
        if (err instanceof UserFacingError || err.status === 404) await savePending(env, p.channel_id, null);
        if (err.status === 404) await env.DB.prepare("DELETE FROM auto_pins WHERE channel_id = ?").bind(p.channel_id).run();
      }
    }
    return due.length;
  }

  const leftover = results.find((r) => readPending(r));
  if (leftover) {
    try {
      await pinNextBatch(env, leftover, readPending(leftover));
    } catch (err) {
      console.error(`Auto-pin for ${leftover.channel_id} failed:`, err);
      // No permission or the channel is gone: retrying won't help.
      if (err instanceof UserFacingError || err.status === 404) await savePending(env, leftover.channel_id, null);
      if (err.status === 404) await env.DB.prepare("DELETE FROM auto_pins WHERE channel_id = ?").bind(leftover.channel_id).run();
    }
    return 1;
  }

  return 0;
}
