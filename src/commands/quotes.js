// The Quote Book: saves every quote posted in a server's quotes channel, so
// they never scroll away, and serves them back in Discord and on a website
// (src/web/quotes-site.js) that only the server's members can open.
//
// - /quotes setup channel:#quotes imports the recent history.
// - Every 5 minutes the bot reads the newest messages, saves new quotes
//   (a free pattern check first, the AI for messier ones).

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
} from "../discord.js";
import { channelIsPublic } from "./stats.js";
import { AiLimitError, totalDailyLimit } from "../usage.js";

const BACKFILL_MESSAGES = 500;
// Older history is imported a bit at a time on the 5-minute runs, so a big
// channel never blows a run's request limit: 200 messages is 2 Discord reads
// plus at most 5 AI checks.
const BACKFILL_STEP = 200;
const BACKFILL_DONE = "done";
// History import gets at most this share of the daily total AI budget so
// interactive commands and @mentions always keep headroom.
export const BACKFILL_BUDGET_SHARE = 0.25;
const MAX_AI_TRIES = 3;
const AI_BATCH = 40;
const DB_BATCH = 100;

export async function ensureQuoteTables(env) {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS quote_books (
       guild_id TEXT PRIMARY KEY,
       guild_name TEXT,
       channel_id TEXT NOT NULL,
       last_message_id TEXT,
       created_by TEXT,
       created_at INTEGER NOT NULL DEFAULT (unixepoch())
     )`,
  ).run();
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS quotes (
       message_id TEXT PRIMARY KEY,
       guild_id TEXT NOT NULL,
       channel_id TEXT NOT NULL,
       text TEXT NOT NULL,
       speaker TEXT,
       speaker_id TEXT,
       poster_id TEXT,
       poster_name TEXT,
       posted_at INTEGER NOT NULL,
       stars INTEGER NOT NULL DEFAULT 0,
       reactions INTEGER NOT NULL DEFAULT 0,
       pinned INTEGER NOT NULL DEFAULT 0
     )`,
  ).run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_quotes_guild ON quotes (guild_id, posted_at)").run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_quotes_speaker ON quotes (guild_id, speaker_id)").run();
  // How far back the history import has got: the oldest message read so far,
  // "done" once it reaches the start of the channel, NULL if it never ran.
  await env.DB.prepare("ALTER TABLE quote_books ADD COLUMN backfill_before TEXT").run().catch(() => {});
  await env.DB.prepare("ALTER TABLE quote_books ADD COLUMN backfill_attempted_at INTEGER").run().catch(() => {});
  await env.DB.prepare("ALTER TABLE quote_books ADD COLUMN backfill_tries INTEGER NOT NULL DEFAULT 0").run().catch(() => {});
  await env.DB.prepare("ALTER TABLE quote_books ADD COLUMN sync_tries INTEGER NOT NULL DEFAULT 0").run().catch(() => {});
}

const OPEN = `"“„«`;
const CLOSE = `"”»`;
// "quote" - Name / "quote" — @user / "quote" ~Name / "quote" by Name / "quote"
const QUOTE_FIRST = new RegExp(`^\\s*[${OPEN}]([\\s\\S]+?)[${CLOSE}]\\s*(?:(?:[-–—~]+|by\\b)\\s*(.*))?$`, "i");
// Name: "quote" / Name - "quote"
const SPEAKER_FIRST = new RegExp(`^\\s*([^\\n"“„«:]{1,40}?)\\s*[:\\-–—]\\s*[${OPEN}]([\\s\\S]+?)[${CLOSE}]\\s*$`);

function cleanSpeaker(raw) {
  const s = (raw ?? "").trim().replace(/^[-–—~@\s]+/, "").replace(/[.,;!]+$/, "").trim();
  return s && s.length <= 60 && !s.includes("\n") ? s : null;
}

/**
 * A quote by pattern, or null. Free; catches the common formats.
 * `mentions` is the message's mentioned users, used to turn <@id> into names.
 */
export function detectQuote(content, mentions = []) {
  const text = (content ?? "").trim();
  if (text.length < 4) return null;
  let m = text.match(QUOTE_FIRST);
  if (m) {
    const rest = (m[2] ?? "").trim();
    // Lots of text after the closing quote means it isn't just an attribution.
    if (rest && !cleanSpeaker(rest)) return null;
    return withMention({ text: m[1].trim(), speaker: cleanSpeaker(rest) }, mentions);
  }
  m = text.match(SPEAKER_FIRST);
  if (m) return withMention({ text: m[2].trim(), speaker: cleanSpeaker(m[1]) }, mentions);
  return null;
}

const mentionName = (u) => u.member?.nick ?? u.global_name ?? u.username ?? null;

/**
 * Store names, not raw <@id> mentions: the speaker becomes the person's display
 * name (their ID stays in speakerId for pings), and mentions in the text become
 * @Name. A mention we can't name leaves the speaker empty rather than "<@id>".
 */
function withMention(q, mentions = []) {
  const names = new Map((mentions ?? []).map((u) => [u.id, mentionName(u)]));
  const mention = q.speaker?.match(/^<@!?(\d+)>$/);
  const speakerId = mention ? mention[1] : null;
  return {
    text: q.text.replace(/<@!?(\d+)>/g, (raw, id) => (names.get(id) ? `@${names.get(id)}` : raw)),
    speaker: speakerId ? names.get(speakerId) ?? null : q.speaker,
    speakerId,
  };
}

// A speaker stored as the bare mention of its own speaker_id, like "<@42>".
const RAW_SPEAKER = (t) => `${t}.speaker IN ('<@' || ${t}.speaker_id || '>', '<@!' || ${t}.speaker_id || '>')`;
const REPAIR_BATCH = 200;

/**
 * Older quotes were saved with "<@id>" as the speaker. Give them, and quotes
 * whose mention couldn't be named, the name the same person has on another
 * quote. Raw mentions with no name yet become Unknown but keep speaker_id, so
 * a later name still reaches them. Compound speakers ("<@42> and Jo") have no
 * speaker_id and are left alone. Each pass handles at most REPAIR_BATCH rows.
 */
export async function fixMentionSpeakers(env, guildId) {
  const named = `SELECT q2.speaker FROM quotes q2
       WHERE q2.guild_id = quotes.guild_id AND q2.speaker_id = quotes.speaker_id
         AND q2.speaker IS NOT NULL AND q2.speaker <> '<@' || q2.speaker_id || '>' AND q2.speaker <> '<@!' || q2.speaker_id || '>'`;
  await env.DB.prepare(
    `UPDATE quotes SET speaker = (${named} ORDER BY q2.posted_at DESC LIMIT 1)
     WHERE message_id IN (
       SELECT message_id FROM quotes WHERE guild_id = ? AND speaker_id IS NOT NULL
         AND (speaker IS NULL OR ${RAW_SPEAKER("quotes")}) AND EXISTS (${named})
       LIMIT ${REPAIR_BATCH})`,
  )
    .bind(guildId)
    .run();
  await env.DB.prepare(
    `UPDATE quotes SET speaker = NULL
     WHERE message_id IN (
       SELECT message_id FROM quotes WHERE guild_id = ? AND speaker_id IS NOT NULL AND ${RAW_SPEAKER("quotes")}
       LIMIT ${REPAIR_BATCH})`,
  )
    .bind(guildId)
    .run();
}

const QUOTE_SCHEMA = {
  type: "object",
  properties: {
    quotes: {
      type: "array",
      items: {
        type: "object",
        properties: {
          index: { type: "integer" },
          text: { type: "string", description: "Just the words that were said" },
          speaker: { type: ["string", "null"], description: "Who said it, as written, or null" },
        },
        required: ["index", "text", "speaker"],
      },
    },
  },
  required: ["quotes"],
};

/** Ask the AI which of these messages record something someone said. */
async function aiQuotes(env, messages) {
  if (!messages.length) return [];
  const { quotes = [] } = await extractStructured(env, {
    system:
      "These messages come from a Discord channel where friends save funny or memorable things people said. " +
      "Return only messages that record something someone said, with the quote text and who said it if the message says. " +
      "Skip ordinary chatter, questions to the group, reactions and links. Never invent a speaker.",
    prompt: messages.map((m, i) => `${i}: ${authorName(m)} posted: ${m.content.slice(0, 500)}`).join("\n"),
    toolName: "save_quotes",
    description: "The messages that are quotes",
    schema: QUOTE_SCHEMA,
  });
  return quotes
    .filter((q) => Number.isInteger(q.index) && messages[q.index] && q.text?.trim())
    .map((q) => ({ message: messages[q.index], quote: withMention({ text: q.text.trim(), speaker: cleanSpeaker(q.speaker) }, messages[q.index].mentions) }));
}


/**
 * Find the quotes among some messages: patterns first, the AI for the rest.
 * `failed` lists the messages whose AI check failed, so a later sync can retry them.
 * `limited` is true when a daily AI cap stopped the check.
 */
export async function extractQuotes(env, messages, { sequential = false } = {}) {
  const candidates = messages.filter((m) => !m.author?.bot && m.content?.trim() && !m.content.trim().startsWith("/"));
  const found = [];
  const leftovers = [];
  for (const m of candidates) {
    const quote = detectQuote(m.content, m.mentions);
    if (quote) found.push({ message: m, quote });
    else if (m.content.trim().length <= 500) leftovers.push(m);
  }
  const batches = [];
  for (let i = 0; i < leftovers.length; i += AI_BATCH) batches.push(leftovers.slice(i, i + AI_BATCH));
  const failed = [];
  let limited = false;
  let errored = false;
  let succeeded = 0;
  let results = [];
  if (sequential) {
    for (let i = 0; i < batches.length; i++) {
      try {
        results.push(await aiQuotes(env, batches[i]));
        succeeded++;
      } catch (err) {
        if (err instanceof AiLimitError) {
          limited = true;
          failed.push(...batches.slice(i).flat());
          break;
        }
        errored = true;
        console.warn("Quote AI check failed; keeping pattern matches only:", err.message);
        failed.push(...batches[i]);
      }
    }
  } else {
    results = await Promise.all(
      batches.map((b) =>
        aiQuotes(env, b)
          .then((r) => (succeeded++, r))
          .catch((err) => {
            if (err instanceof AiLimitError) limited = true;
            else {
              errored = true;
              console.warn("Quote AI check failed; keeping pattern matches only:", err.message);
            }
            failed.push(...b);
            return [];
          }),
      ),
    );
  }
  return { found: [...found, ...results.flat()], failed, limited, errored, succeeded };
}

async function saveQuotes(env, guildId, channelId, found) {
  if (!found.length) return;
  const statements = [];
  for (const { message: m, quote } of found) {
    statements.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO quotes
           (message_id, guild_id, channel_id, text, speaker, speaker_id, poster_id, poster_name, posted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        m.id,
        guildId,
        channelId,
        quote.text.slice(0, 1000),
        quote.speaker,
        quote.speakerId,
        m.author?.id ?? null,
        authorName(m),
        new Date(m.timestamp).getTime(),
      ),
    );
    // Re-imports (/quotes setup) repair quotes saved before mentions were named.
    if (quote.speakerId || /<@!?\d+>/.test(m.content)) {
      statements.push(
        env.DB.prepare(
          `UPDATE quotes SET text = ?, speaker = ?, speaker_id = ?
           WHERE message_id = ? AND (speaker IS NULL OR speaker LIKE '<@%' OR text LIKE '%<@%')`,
        ).bind(quote.text.slice(0, 1000), quote.speaker, quote.speakerId, m.id),
      );
    }
  }
  for (let i = 0; i < statements.length; i += DB_BATCH) {
    await env.DB.batch(statements.slice(i, i + DB_BATCH));
  }
}

const newestId = (messages) => messages.reduce((max, m) => (BigInt(m.id) > BigInt(max) ? m.id : max), "0");
const oldestId = (messages) => messages.reduce((min, m) => (BigInt(m.id) < BigInt(min) ? m.id : min), messages[0].id);

/** Read a quotes channel's newest messages and save new quotes. */
export async function syncQuoteBook(env, book) {
  if (!(await channelIsPublic(env, book.guild_id, book.channel_id))) {
    console.warn(`Quote Book channel ${book.channel_id} in ${book.guild_id} is no longer public; skipping sync`);
    return { added: 0 };
  }
  let recent = await discordApi(env, `/channels/${book.channel_id}/messages?limit=100`);
  // More than one page is new: carry on from the last saved message instead, so nothing in between is skipped.
  if (book.last_message_id && recent.length === 100 && BigInt(oldestId(recent)) > BigInt(book.last_message_id)) {
    recent = await discordApi(env, `/channels/${book.channel_id}/messages?limit=100&after=${book.last_message_id}`);
  }
  if (!recent.length) return { added: 0 };

  // Claim before the slow part so overlapping runs don't redo it.
  const before = book.last_message_id ?? null;
  const last = before ?? "0";
  const setCursor = (id, tries = 0) =>
    env.DB.prepare("UPDATE quote_books SET last_message_id = ?, sync_tries = ? WHERE guild_id = ?").bind(id, tries, book.guild_id).run();
  await setCursor(newestId(recent), 0);

  const fresh = recent
    .filter((m) => BigInt(m.id) > BigInt(last))
    .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
  const callEnv = { ...env, aiUsage: { ...env.aiUsage, guildId: book.guild_id } };
  let found;
  try {
    let failed, limited, errored;
    ({ found, failed, limited, errored } = await extractQuotes(callEnv, fresh, { sequential: true }));
    await saveQuotes(env, book.guild_id, book.channel_id, found);
    if (failed.length) {
      const failCursor = String(BigInt(oldestId(failed)) - 1n);
      if (limited && !errored) {
        await setCursor(failCursor, before === failCursor ? (book.sync_tries ?? 0) : 0);
      } else {
        const tries = (before === failCursor ? (book.sync_tries ?? 0) : 0) + 1;
        if (tries < MAX_AI_TRIES) {
          // Hand messages the AI couldn't check back to the next run. Saving is idempotent, so redoing later ones is harmless.
          await setCursor(failCursor, tries);
        } else {
          console.warn(`Quote Book sync for ${book.guild_id}: giving up on ${failed.length} messages after ${tries} tries`);
        }
      }
    }
  } catch (err) {
    await setCursor(before, book.sync_tries ?? 0).catch(() => {});
    throw err;
  }
  await fixMentionSpeakers(env, book.guild_id).catch((err) => console.warn(`Couldn't name mentioned speakers in ${book.guild_id}:`, err.message));

  return { added: found.length };
}

const setBackfill = (env, guildId, value, tries = 0) =>
  env.DB.prepare("UPDATE quote_books SET backfill_before = ?, backfill_tries = ? WHERE guild_id = ?").bind(value, tries, guildId).run();

/**
 * Import the next older slice of a quotes channel's history, so the Quote Book
 * eventually covers everything ever posted there, not just the last 500
 * messages read at setup. Books set up before this existed start from their
 * oldest saved quote. Returns how many quotes it saved.
 */
export async function backfillQuoteBook(env, book) {
  if (book.backfill_before === BACKFILL_DONE) return 0;
  if (!(await channelIsPublic(env, book.guild_id, book.channel_id))) {
    console.warn(`Quote Book channel ${book.channel_id} in ${book.guild_id} is no longer public; skipping history import`);
    return 0;
  }
  let before = book.backfill_before;
  if (!before) {
    const oldest = await env.DB.prepare("SELECT message_id FROM quotes WHERE guild_id = ? AND channel_id = ? ORDER BY posted_at LIMIT 1")
      .bind(book.guild_id, book.channel_id)
      .first();
    before = oldest?.message_id ?? null;
  }
  const initialBefore = before;

  const messages = [];
  while (messages.length < BACKFILL_STEP) {
    const limit = Math.min(100, BACKFILL_STEP - messages.length);
    const page = await discordApi(env, `/channels/${book.channel_id}/messages?limit=${limit}${before ? `&before=${before}` : ""}`);
    messages.push(...page);
    if (page.length < limit) break;
    before = oldestId(page);
  }
  if (!messages.length) {
    await setBackfill(env, book.guild_id, BACKFILL_DONE, 0);
    return 0;
  }

  const backfillLimit = Math.max(1, Math.floor(totalDailyLimit(env) * BACKFILL_BUDGET_SHARE));
  const callEnv = {
    ...env,
    aiUsage: {
      ...env.aiUsage,
      guildId: book.guild_id,
      extra: [{ scope: "quotes_backfill", limit: backfillLimit, message: "Quote Book history import reached today's budget." }],
    },
  };
  const { found, failed, limited, errored, succeeded } = await extractQuotes(callEnv, messages, { sequential: true });
  const lockedStart = book.backfill_before ?? initialBefore ?? String(BigInt(newestId(messages)) + 1n);

  if (failed.length) {
    if (limited && !errored) {
      if (!book.backfill_before) await setBackfill(env, book.guild_id, lockedStart, book.backfill_tries ?? 0);
      await saveQuotes(env, book.guild_id, book.channel_id, found);
      const resumeBefore = String(BigInt(newestId(failed)) + 1n);
      if (succeeded > 0 && BigInt(resumeBefore) < BigInt(lockedStart)) {
        await setBackfill(env, book.guild_id, resumeBefore, 0);
      }
      return found.length;
    }
    const tries = (book.backfill_tries ?? 0) + 1;
    if (tries < MAX_AI_TRIES) {
      // Lock in the starting cursor before saving anything so a partial/failed first
      // slice doesn't shift the next retry past newer messages that failed AI check.
      await setBackfill(env, book.guild_id, lockedStart, tries);
      await saveQuotes(env, book.guild_id, book.channel_id, found);
      return found.length;
    }
    console.warn(`Quote Book history import for ${book.guild_id}: giving up on ${failed.length} messages after ${tries} tries`);
  }

  await saveQuotes(env, book.guild_id, book.channel_id, found);
  await fixMentionSpeakers(env, book.guild_id).catch((err) => console.warn(`Couldn't name mentioned speakers in ${book.guild_id}:`, err.message));
  await setBackfill(env, book.guild_id, messages.length < BACKFILL_STEP ? BACKFILL_DONE : oldestId(messages), 0);
  return found.length;
}

/** Runs from the 5-minute cron: sync up to `limit` quote books, then import older history for one. */
export async function syncDueQuoteBooks(env, { limit = 2 } = {}) {
  if (!env.DB) return 0;
  await ensureQuoteTables(env);
  const { results } = await env.DB.prepare("SELECT * FROM quote_books ORDER BY RANDOM() LIMIT ?").bind(limit).all();
  for (const book of results) {
    try {
      await syncQuoteBook(env, book);
    } catch (err) {
      console.error(`Quote Book sync for ${book.guild_id} failed:`, err);
      if (err.status === 404 || err.status === 403) {
        console.warn(`Quote Book channel ${book.channel_id} is gone or unreadable; leaving it for an admin to fix`);
      }
    }
  }
  const behind = await env.DB.prepare(
    `SELECT * FROM quote_books
     WHERE backfill_before IS NULL OR backfill_before <> ?
     ORDER BY COALESCE(backfill_attempted_at, 0) ASC, guild_id ASC
     LIMIT 1`,
  )
    .bind(BACKFILL_DONE)
    .first();
  if (behind) {
    const attemptedAt = Math.max(Date.now(), (behind.backfill_attempted_at ?? 0) + 1);
    await env.DB.prepare("UPDATE quote_books SET backfill_attempted_at = ? WHERE guild_id = ?").bind(attemptedAt, behind.guild_id).run();
    await backfillQuoteBook(env, behind).catch((err) => console.error(`Quote Book history import for ${behind.guild_id} failed:`, err));
  }
  return results.length;
}

export function siteUrl(env, guildId) {
  const base = (env.PUBLIC_URL || "https://discord-ai-general-bot.asharfarooq.workers.dev").replace(/\/$/, "");
  return `${base}/quotes/${guildId}`;
}

const short = (text, n) => (text.length > n ? `${text.slice(0, n - 1)}…` : text);

export function formatQuote(q, timeZone = "America/New_York") {
  const who = q.speaker_id ? `<@${q.speaker_id}>` : q.speaker || "someone";
  const date = new Date(q.posted_at).toLocaleDateString("en-US", { timeZone, month: "short", day: "numeric", year: "numeric" });
  return `💬 "${short(q.text, 400)}" — ${who}, ${date}\nhttps://discord.com/channels/${q.guild_id}/${q.channel_id}/${q.message_id}`;
}

export async function quotes(interaction, env) {
  const action = getSubcommand(interaction) ?? "random";
  if (!interaction.guild_id) throw new UserFacingError("The Quote Book only works inside a server.");
  await ensureQuoteTables(env);
  const reply = (content) => editOriginal(env, interaction, { content: content.slice(0, 1990), allowed_mentions: NO_MENTIONS });
  const guildId = interaction.guild_id;
  const timeZone = env.TIMEZONE || "America/New_York";

  if ((action === "setup" || action === "off") && !canManageChannels(interaction)) {
    throw new UserFacingError("🔒 Only people who can manage channels can set up or stop the Quote Book.");
  }

  if (action === "setup") {
    const channelId = getOption(interaction, "channel") ?? interaction.channel_id;
    // Everyone in the server can open the website, so the channel must be one everyone can see.
    const [guild, isPublic] = await Promise.all([
      discordApi(env, `/guilds/${guildId}`),
      channelIsPublic(env, guildId, channelId),
    ]);
    if (!isPublic) {
      throw new UserFacingError("🔒 The Quote Book needs a channel everyone in the server can see, since all members can open its website.");
    }
    await env.DB.prepare(
      `INSERT INTO quote_books (guild_id, guild_name, channel_id, last_message_id, created_by) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(guild_id) DO UPDATE SET guild_name = excluded.guild_name, channel_id = excluded.channel_id,
         last_message_id = excluded.last_message_id, backfill_attempted_at = NULL, backfill_tries = 0, sync_tries = 0`,
    )
      .bind(guildId, guild.name ?? null, channelId, null, interaction.member?.user?.id ?? null)
      .run();

    // Import recent history now, then keep up every 5 minutes.
    const history = await fetchHistory(env, channelId, BACKFILL_MESSAGES);
    const { found } = await extractQuotes(env, history);
    await saveQuotes(env, guildId, channelId, found);
    await fixMentionSpeakers(env, guildId);
    await env.DB.prepare("UPDATE quote_books SET last_message_id = ? WHERE guild_id = ?").bind(history.length ? newestId(history) : null, guildId).run();
    // A channel with more than that keeps importing older messages in the background.
    const more = history.length >= BACKFILL_MESSAGES;
    await setBackfill(env, guildId, more ? oldestId(history) : BACKFILL_DONE);

    await reply(
      `📖 The Quote Book is on for <#${channelId}>. I saved **${found.length}** quote${found.length === 1 ? "" : "s"} from the last ${history.length} messages ` +
        `and will keep adding new ones every few minutes.` +
        (more ? " Older quotes are importing in the background and will show up over the next few hours." : "") +
        `\nBrowse them: ${siteUrl(env, guildId)}`,
    );
    return;
  }

  if (action === "off") {
    await env.DB.prepare("DELETE FROM quote_books WHERE guild_id = ?").bind(guildId).run();
    await reply("📖 Stopped saving new quotes. The saved ones stay; run `/quotes setup` to pick it back up.");
    return;
  }

  if (action === "site") {
    const book = await env.DB.prepare("SELECT * FROM quote_books WHERE guild_id = ?").bind(guildId).first();
    if (!book) throw new UserFacingError("📖 The Quote Book isn't set up yet. Someone who can manage channels can run `/quotes setup`.");
    await reply(`📖 Browse the Quote Book (sign in with Discord): ${siteUrl(env, guildId)}`);
    return;
  }

  // random [from] [search]
  const from = getOption(interaction, "from")?.trim();
  const search = getOption(interaction, "search")?.trim();
  const where = ["guild_id = ?"];
  const args = [guildId];
  if (from) {
    where.push("(speaker LIKE ? OR poster_name LIKE ?)");
    args.push(`%${from}%`, `%${from}%`);
  }
  if (search) {
    where.push("text LIKE ?");
    args.push(`%${search}%`);
  }
  const q = await env.DB.prepare(`SELECT * FROM quotes WHERE ${where.join(" AND ")} ORDER BY RANDOM() LIMIT 1`)
    .bind(...args)
    .first();
  if (!q) {
    const filters = [from && `from "${from}"`, search && `about "${search}"`].filter(Boolean).join(" ");
    throw new UserFacingError(filters ? `📖 No quotes ${filters} yet.` : "📖 No quotes saved yet.");
  }
  await reply(formatQuote(q, timeZone));
}
