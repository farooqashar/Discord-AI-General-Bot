// Reads every public message of a busy server for /yearly-wrapped, a batch per
// 5-minute cron run, because one run only gets 50 outside requests on
// Cloudflare's free plan. Counts and the best messages so far are kept in D1
// between runs, and deleted once the recap is ready.

import { authorName, discordApi } from "../discord.js";
import { countEmoji, publicTextChannels, reactionCount, snowflakeAt, topEntries } from "./stats.js";
import { monthRanges } from "./yearly-search.js";

// Retries included. The other 8 are left for the AI call and posting the recap.
const REQUESTS_PER_RUN = 42;
const PAGES_PER_RUN = 38; // what a run usually manages, for the time estimate
const RUN_TIME_MS = 120_000;
// A run that hasn't finished after this long died, so another may take over.
const CLAIM_SECONDS = 600;
const MAX_ATTEMPTS = 5;
const CHANNEL_TRIES = 3;
// Stops a read that could go on for days, when search couldn't say how big the server is.
const MAX_PAGES = 1500;
const KEPT_PER_MONTH = 60;
const KEPT_TEXT = 600;

async function ensureTable(env) {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS yearly_wrapped_reads (
       channel_id TEXT PRIMARY KEY,
       guild_id TEXT NOT NULL,
       year INTEGER,
       since INTEGER NOT NULL,
       until INTEGER NOT NULL,
       state TEXT,
       attempts INTEGER NOT NULL DEFAULT 0,
       claimed_at INTEGER,
       created_at INTEGER NOT NULL DEFAULT (unixepoch())
     )`,
  ).run();
}

/** Minutes a read of about `pages` pages takes, one batch every 5 minutes. */
export const readMinutes = (pages) => Math.max(1, Math.ceil(pages / PAGES_PER_RUN)) * 5;

/** The channel a server's recap is already being prepared for, if any. */
export async function readInProgress(env, guildId) {
  await ensureTable(env);
  return (await env.DB.prepare("SELECT channel_id FROM yearly_wrapped_reads WHERE guild_id = ?").bind(guildId).first())?.channel_id;
}

/** Queue a full read. `channelId` is where the recap goes; the newest request for a channel wins. */
export async function startRead(env, { channelId, guildId, year, since, until }) {
  await ensureTable(env);
  await env.DB.prepare(
    `INSERT INTO yearly_wrapped_reads (channel_id, guild_id, year, since, until) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(channel_id) DO UPDATE SET guild_id = excluded.guild_id, year = excluded.year, since = excluded.since,
       until = excluded.until, state = NULL, attempts = 0, claimed_at = NULL, created_at = excluded.created_at`,
  )
    .bind(channelId, guildId, year ?? null, since.getTime(), until.getTime())
    .run();
}

const byWorth = (a, b) => reactionCount(b) - reactionCount(a) || (b.content?.length ?? 0) - (a.content?.length ?? 0);

/** Just enough of a message to quote it later. */
const trimmed = (m, channelId) => ({
  id: m.id,
  channel_id: channelId,
  timestamp: m.timestamp,
  content: (m.content ?? "").slice(0, KEPT_TEXT),
  author: { id: m.author?.id, username: authorName(m) },
  reactions: reactionCount(m) ? [{ count: reactionCount(m) }] : [],
});

function addPage(state, page, channelId, job, ranges) {
  for (const m of page) {
    const time = new Date(m.timestamp).getTime();
    if (m.author?.bot || time < job.since || time >= job.until) continue;
    const month = ranges.findIndex((r) => time < r.end);
    state.total++;
    state.months[month]++;
    const person = (state.people[m.author?.id ?? authorName(m)] ??= [authorName(m), 0]);
    person[1]++;
    state.channels[channelId] = (state.channels[channelId] ?? 0) + 1;
    const emoji = new Map();
    countEmoji(m, emoji);
    for (const [key, n] of emoji) state.emoji[key] = (state.emoji[key] ?? 0) + n;
    state.kept[month].push(trimmed(m, channelId));
  }
  state.kept = state.kept.map((messages) => (messages.length > KEPT_PER_MONTH ? messages.sort(byWorth).slice(0, KEPT_PER_MONTH) : messages));
}

/** What the recap needs, in the same shape as collectYear's result. */
function finish(state, isPublic, stoppedEarly) {
  const channels = topEntries(new Map(Object.entries(state.channels).filter(([id]) => isPublic(id))), 5);
  const people = Object.values(state.people).sort((a, b) => b[1] - a[1]);
  return {
    messages: state.kept.flat().filter((m) => isPublic(m.channel_id)),
    totals: {
      total: state.total,
      months: state.months,
      people: people.slice(0, 5),
      peopleSeen: people.length,
      everyoneSeen: !stoppedEarly && !state.skipped,
      channels,
      emoji: topEntries(new Map(Object.entries(state.emoji)), 5),
    },
    complete: !stoppedEarly && !state.skipped,
    note: stoppedEarly
      ? "*Partial recap: there were too many messages to read them all.*"
      : state.skipped
        ? "*Partial recap: some public channels couldn't be read.*"
        : "",
  };
}

/**
 * Read the next batch for the oldest queued recap.
 *
 * Returns null if nothing is queued, { job } while there's more to read, and
 * { job, data } once it's done or { job, failed: true } if it had to give up.
 * In both last cases the job is already deleted.
 */
export async function continueRead(env, { now = Date.now() } = {}) {
  if (!env.DB) return null;
  await ensureTable(env);
  const seconds = Math.floor(now / 1000);
  const job = await env.DB.prepare(
    `UPDATE yearly_wrapped_reads SET claimed_at = ?, attempts = attempts + 1
     WHERE channel_id = (
       SELECT channel_id FROM yearly_wrapped_reads WHERE claimed_at IS NULL OR claimed_at < ? ORDER BY created_at, channel_id LIMIT 1
     )
     RETURNING *`,
  )
    .bind(seconds, seconds - CLAIM_SECONDS)
    .first();
  if (!job) return null;
  // Only touch the row this run claimed: someone may have asked for a new recap meanwhile.
  const mine = "WHERE channel_id = ? AND claimed_at = ?";
  const remove = async () => {
    const { meta } = await env.DB.prepare(`DELETE FROM yearly_wrapped_reads ${mine}`).bind(job.channel_id, seconds).run();
    return meta?.changes > 0;
  };
  if (job.attempts > MAX_ATTEMPTS) return (await remove()) ? { job, failed: true } : { job };

  const started = Date.now();
  let used = 0;
  const outOfBudget = () => Object.assign(new Error("This run's share of the yearly read is done"), { outOfBudget: true });
  const api = async (path) => {
    const timeoutMs = started + RUN_TIME_MS - Date.now();
    if (timeoutMs <= 0) throw outOfBudget();
    return discordApi(env, path, {
      timeoutMs,
      onRequest: () => {
        if (used >= REQUESTS_PER_RUN) throw outOfBudget();
        used++;
      },
    });
  };

  const since = new Date(job.since);
  const ranges = monthRanges(since, new Date(job.until), job.year == null ? env.TIMEZONE || "America/New_York" : "UTC");
  let state = job.state ? JSON.parse(job.state) : null;
  let progressed = false;
  let isPublic;
  try {
    // Checked on every run, in case a channel was made private since the last one.
    const [guild, all] = await Promise.all([api(`/guilds/${job.guild_id}`), api(`/guilds/${job.guild_id}/channels`)]);
    const open = publicTextChannels(guild, all.filter((c) => !c.nsfw), since).map((c) => c.id);
    isPublic = (id) => open.includes(id);
    state ??= {
      queue: open.map((id) => ({ id, before: snowflakeAt(job.until) })),
      pages: 0, total: 0, skipped: false, people: {}, channels: {}, emoji: {},
      months: ranges.map(() => 0),
      kept: ranges.map(() => []),
    };
    const readable = state.queue.filter((c) => isPublic(c.id));
    if (readable.length < state.queue.length) state.skipped = true;
    state.queue = readable;

    while (state.queue.length && state.pages < MAX_PAGES) {
      const channel = state.queue[0];
      let page;
      try {
        page = await api(`/channels/${channel.id}/messages?limit=100&before=${channel.before}`);
      } catch (err) {
        if (err.outOfBudget || /too many subrequests/i.test(err.message)) break;
        console.warn(`Yearly read of channel ${channel.id} failed:`, err.message);
        channel.tries = (channel.tries ?? 0) + 1;
        progressed = true; // the tries are saved, so this can't repeat forever
        if (err.status !== 403 && err.status !== 404 && channel.tries < CHANNEL_TRIES) break; // try again next run
        state.skipped = true;
        state.queue.shift();
        continue;
      }
      progressed = true;
      state.pages++;
      channel.tries = 0;
      addPage(state, page, channel.id, job, ranges);
      if (page.length < 100 || new Date(page.at(-1).timestamp) < since) state.queue.shift();
      else channel.before = page.at(-1).id;
    }
  } catch (err) {
    console.error(`Yearly read for ${job.guild_id} failed:`, err);
  }

  if (state && isPublic && (!state.queue.length || state.pages >= MAX_PAGES)) {
    // Deleted before posting, so a failed post is never repeated.
    return (await remove()) ? { job, data: finish(state, isPublic, state.queue.length > 0) } : { job };
  }
  await env.DB.prepare(`UPDATE yearly_wrapped_reads SET state = ?, attempts = ?, claimed_at = NULL ${mine}`)
    .bind(state ? JSON.stringify(state) : null, progressed ? 0 : job.attempts, job.channel_id, seconds)
    .run();
  return { job };
}
