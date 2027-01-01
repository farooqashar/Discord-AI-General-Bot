// Collects a year of a server's public messages for /yearly-wrapped.
//
// Reading every message only works for small servers: a run gets 50 outside
// requests on Cloudflare's free plan, and each one returns at most 100
// messages. Bigger servers use Discord's message search instead, which returns
// totals for a date range, channel or person without reading the messages.
// Quotes, reactions and emoji then come from messages sampled in every month.

import { authorName, discordApi } from "../discord.js";
import { fetchServerMessages, publicTextChannels, snowflakeAt, snowflakeTime } from "./stats.js";

// Requests this file may make, retries included. The other 8 are left for the
// AI call and for posting the recap.
const REQUEST_BUDGET = 42;
const TIME_BUDGET_MS = 18000;
// If the monthly totals take longer than this, there's still time to fall back.
const TOTALS_TIME_BUDGET_MS = 10000;
// A full read needs about one request per 100 messages plus one per channel.
const FULL_READ_MAX_PAGES = 25;
// Up to about 2 hours of background reading. Anything bigger gets sampled.
const BACKGROUND_MAX_PAGES = 1000;
const MAX_SEARCH_CHANNELS = 500; // Discord's limit for one search
// Later steps stop in turn, so each still gets some time on a slow day.
const CHANNELS_TIME_BUDGET_MS = 12500;
const PAGES_TIME_BUDGET_MS = 15500;
const TOP_CHANNELS = 3;
const MAX_CHANNEL_SEARCHES = 14;
const MAX_SAMPLE_PAGES = 16;
const TOP_PEOPLE = 6;
// Searches go one at a time: when Discord rate limits one, the others would only
// use up requests retrying alongside it.
const PAGES_AT_ONCE = 3;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Run `fn` over `items`, `limit` at a time, keeping their order. */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  let stopped = false;
  const worker = async () => {
    while (!stopped && next < items.length) {
      const i = next++;
      try {
        out[i] = await fn(items[i]);
      } catch (err) {
        stopped = true; // don't keep spending requests once one has failed for good
        throw err;
      }
    }
  };
  const results = await Promise.allSettled(Array.from({ length: Math.min(limit, items.length) }, worker));
  const failed = results.find((r) => r.status === "rejected");
  if (failed) throw failed.reason;
  return out;
}

/**
 * The busiest channels with their exact totals, as [id, total] pairs. One search
 * can count several channels together, so this keeps halving the biggest group
 * until the top three are single channels: far fewer searches than one each, and
 * no channel can be missed. If the searches run out, it returns only the channels
 * already known to beat everything that is still grouped.
 */
export async function rankChannels(ids, total, maxSearches, countTogether) {
  let groups = [{ ids, total }];
  for (let searches = 0; ; searches++) {
    groups = groups.filter((g) => g.total > 0).sort((a, b) => b.total - a.total || a.ids.length - b.ids.length);
    const split = groups.slice(0, TOP_CHANNELS).find((g) => g.ids.length > 1);
    if (!split || searches >= maxSearches) break;
    const half = Math.ceil(split.ids.length / 2);
    const first = split.ids.slice(0, half);
    const counted = await countTogether(first);
    if (counted === null) break;
    const firstTotal = Math.min(counted, split.total);
    groups = groups.filter((g) => g !== split);
    groups.push({ ids: first, total: firstTotal }, { ids: split.ids.slice(half), total: split.total - firstTotal });
  }
  const unresolved = groups.findIndex((g) => g.ids.length > 1);
  return groups.slice(0, unresolved < 0 ? undefined : unresolved).map((g) => [g.ids[0], g.total]);
}

/**
 * Where to read `count` pages of messages: at least one in each month if there
 * are enough, the rest where most messages are, in channels by their share. A
 * month's first page comes from `month.channel`, known to be active then.
 */
export function samplePlaces(months, channels, count) {
  if (!months.length || !channels.length || count <= 0) return [];
  const give = (weights, n, atLeastOne) => {
    const given = weights.map(() => 0);
    for (let i = 0; i < n; i++) {
      const score = (j) => (atLeastOne && !given[j] ? Infinity : weights[j] / (given[j] + 1));
      given[weights.reduce((best, _, j) => (score(j) > score(best) ? j : best), 0)]++;
    }
    return given;
  };
  const perMonth = give(months.map((m) => m.total), count, true);
  const spots = months.flatMap((m, i) =>
    Array.from({ length: perMonth[i] }, (_, k) => ({
      time: m.start + ((k + 0.5) / perMonth[i]) * (m.end - m.start),
      known: k === 0 ? m.channel : undefined,
    })));
  // Hand out channels one page at a time, so each channel's pages spread over the period.
  const used = channels.map(() => 0);
  return spots.map(({ time, known }, i) => {
    const share = channels.reduce((sum, [, n]) => sum + n, 0);
    const owed = (j) => ((i + 1) * channels[j][1]) / share - used[j];
    const pick = channels.reduce((best, _, j) => (owed(j) > owed(best) ? j : best), 0);
    if (known) {
      const j = channels.findIndex(([id]) => id === known);
      if (j >= 0) used[j]++;
      return { channelId: known, time };
    }
    used[pick]++;
    return { channelId: channels[pick][0], time };
  });
}

/** When a month starts (midnight on the 1st) in a time zone. */
function monthStart(year, month, timeZone) {
  const wall = Date.UTC(year, month, 1);
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
  });
  const offsetAt = (ms) => {
    const p = Object.fromEntries(format.formatToParts(new Date(ms)).map(({ type, value }) => [type, Number(value)]));
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - ms;
  };
  const guess = wall - offsetAt(wall);
  return wall - offsetAt(guess); // again, in case the clocks changed in between
}

/** The calendar months between two dates, as { start, end } in milliseconds. The first and last can be partial. */
export function monthRanges(since, until, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "numeric" }).formatToParts(since);
  const year = Number(parts.find((p) => p.type === "year").value);
  const month = Number(parts.find((p) => p.type === "month").value) - 1;
  const ranges = [];
  let start = since.getTime();
  for (let i = 1; start < until.getTime(); i++) {
    const end = Math.min(monthStart(year, month + i, timeZone), until.getTime());
    ranges.push({ start, end });
    start = end;
  }
  return ranges;
}

const bump = (map, key, n) => map.set(key, (map.get(key) ?? 0) + n);
const topKeys = (map, n) => [...map].sort((a, b) => b[1] - a[1]).slice(0, n).map(([key]) => key);

/**
 * Public human messages from `since` to `until` (both Dates), split by `ranges`.
 *
 * Returns { messages, note } after reading everything, or, for a server too
 * big for that, also `totals`: { total, months, channels, people } covering
 * the whole period, with `messages` only a sample spread over the months.
 * `complete` is false when even the totals miss part of the period.
 *
 * With `allowBackground`, a server that can't be read in one go returns
 * { background: { total, pages } } instead, for startRead (yearly-read.js) to
 * read over several runs. Both are undefined if search couldn't tell.
 */
export async function collectYear(env, { guildId, since, until, ranges, allowBackground = false }) {
  const started = Date.now();
  let used = 0;
  const outOfBudget = (message) => Object.assign(new Error(message), { outOfBudget: true });
  const api = async (path, budgetMs = TIME_BUDGET_MS) => {
    const timeoutMs = started + budgetMs - Date.now();
    if (timeoutMs <= 0) throw outOfBudget("Ran out of time collecting the year");
    return discordApi(env, path, {
      timeoutMs,
      onRequest: () => {
        if (used >= REQUEST_BUDGET) throw outOfBudget("Used up the requests for collecting the year");
        used++;
      },
    });
  };

  const [guild, everyChannel] = await Promise.all([api(`/guilds/${guildId}`), api(`/guilds/${guildId}/channels`)]);
  // The recap can be posted anywhere, so it never covers age-restricted channels.
  const allChannels = everyChannel.filter((c) => !c.nsfw);
  const channels = publicTextChannels(guild, allChannels, since);
  const ids = channels.map((c) => c.id).slice(0, MAX_SEARCH_CHANNELS);

  const search = async ({ start, end, channelIds = ids, authorId, humansOnly = true, limit = 1, budgetMs }) => {
    const query = new URLSearchParams({
      limit: String(limit),
      max_id: snowflakeAt(end),
    });
    const first = BigInt(snowflakeAt(start));
    if (first > 0n) query.set("min_id", String(first - 1n)); // "after this ID", so step back one; 2015 starts at ID 0
    for (const id of channelIds) query.append("channel_id", id);
    if (authorId) query.append("author_id", authorId);
    if (humansOnly) query.append("author_type", "user");
    const path = `/guilds/${guildId}/messages/search?${query}`;
    let result = await api(path, budgetMs);
    if (typeof result?.total_results !== "number") {
      // Discord answers 202 with no results while it builds the search index.
      await sleep(Math.min(Math.max(result?.retry_after || 1, 0.5), 2) * 1000);
      result = await api(path, budgetMs);
    }
    if (typeof result?.total_results !== "number") throw new Error("Discord's message search isn't ready yet");
    return result;
  };

  // Reading up to now needs no cursor, only a period that has ended does.
  const cursorUntil = until.getTime() < started - 60000 ? until : undefined;
  const readEverything = async () => {
    const result = await fetchServerMessages(env, {
      guildId,
      member: null,
      since,
      until: cursorUntil,
      server: { guild, channels: allChannels },
      request: (path) => api(path), // retries count against the budget, so the reply always gets through
      timeBudgetMs: started + TIME_BUDGET_MS - Date.now(),
    });
    const note = result.stoppedEarly
      ? "*Partial recap: the history scan stopped early.*"
      : result.failed || result.unreadable
        ? "*Partial recap: some public channels couldn't be read.*"
        : "";
    return {
      messages: result.messages.filter((m) => !m.author?.bot && new Date(m.timestamp) < until),
      complete: !note,
      note,
    };
  };

  if (!ids.length) return readEverything();

  let months;
  let indexing = false;
  try {
    const budgetMs = TOTALS_TIME_BUDGET_MS;
    const everything = await search({ start: since.getTime(), end: until.getTime(), humansOnly: false, budgetMs });
    if (everything.total_results / 100 + ids.length <= FULL_READ_MAX_PAGES) return await readEverything();
    const pages = Math.ceil(everything.total_results / 100) + ids.length;
    if (allowBackground && pages <= BACKGROUND_MAX_PAGES) return { background: { total: everything.total_results, pages } };
    const created = /^\d+$/.test(guild.id) ? snowflakeTime(guild.id) : 0;
    months = await mapLimit(ranges, 1, async (range) => {
      if (range.end <= created) return { ...range, total: 0, hits: [] }; // the server didn't exist yet
      const result = await search({ ...range, limit: 25, budgetMs });
      if (result.doing_deep_historical_index) indexing = true;
      return { ...range, total: result.total_results, hits: (result.messages ?? []).flat() };
    });
  } catch (err) {
    console.warn("Message search failed:", err.message);
    if (allowBackground) return { background: {} };
    return readEverything();
  }

  const isPublic = new Set(ids);
  // Search can also return threads, and a private thread must never be quoted.
  const usable = (m) => {
    const time = new Date(m.timestamp).getTime();
    return isPublic.has(m.channel_id) && !m.author?.bot && time >= since.getTime() && time < until.getTime();
  };
  const sample = new Map();
  const channelGuess = new Map();
  for (const month of months) {
    month.hits = month.hits.filter(usable);
    const seen = new Map();
    for (const m of month.hits) bump(seen, m.channel_id, 1);
    [month.channel] = topKeys(seen, 1);
    for (const m of month.hits) {
      sample.set(m.id, m);
      bump(channelGuess, m.channel_id, month.total / month.hits.length);
    }
  }

  const period = { start: since.getTime(), end: until.getTime() };
  const countOf = async (filter, budgetMs) => {
    try {
      return (await search({ ...period, ...filter, budgetMs })).total_results;
    } catch (err) {
      console.warn("Skipped a yearly total:", err.message);
      return null;
    }
  };
  const total = months.reduce((sum, m) => sum + m.total, 0);
  const active = months.filter((m) => m.total > 0);

  // Leave requests for counting people and for at least one page per month.
  const channelSearches = Math.min(MAX_CHANNEL_SEARCHES, REQUEST_BUDGET - used - TOP_PEOPLE - 2 - active.length);
  const byGuess = topKeys(new Map([...ids.map((id) => [id, 0]), ...channelGuess]), ids.length);
  const channelTotals = await rankChannels(byGuess, total, channelSearches, (channelIds) => countOf({ channelIds }, CHANNELS_TIME_BUDGET_MS));

  // Search results leave out reactions, so also read pages of messages from
  // across the period, in the busiest channels, with the requests to spare.
  const pageCount = Math.min(MAX_SAMPLE_PAGES, REQUEST_BUDGET - used - TOP_PEOPLE - 2);
  const places = samplePlaces(active, channelTotals.length ? channelTotals : [...channelGuess], pageCount);
  const pages = await mapLimit(places, PAGES_AT_ONCE, async ({ channelId, time }) => {
    try {
      const page = await api(`/channels/${channelId}/messages?limit=100&around=${snowflakeAt(time)}`, PAGES_TIME_BUDGET_MS);
      return page.map((m) => ({ ...m, channel_id: m.channel_id ?? channelId })).filter(usable);
    } catch (err) {
      console.warn(`Couldn't sample channel ${channelId} for the yearly recap:`, err.message);
      return [];
    }
  });
  for (const m of pages.flat()) sample.set(m.id, m);

  const messages = [...sample.values()];
  const names = new Map();
  const peopleGuess = new Map();
  for (const month of months) {
    const inMonth = messages.filter((m) => {
      const time = new Date(m.timestamp).getTime();
      return time >= month.start && time < month.end && m.author?.id;
    });
    for (const m of inMonth) {
      names.set(m.author.id, authorName(m));
      bump(peopleGuess, m.author.id, month.total / inMonth.length);
    }
  }

  // Exact totals for the people who look busiest in the sample.
  const likely = topKeys(peopleGuess, TOP_PEOPLE);
  const counts = await mapLimit(likely, 1, (authorId) => countOf({ authorId }));
  // Without one of the likely top three, the ranking could name the wrong winner, so show none.
  const people = counts.slice(0, 3).includes(null)
    ? []
    : likely.map((id, i) => [names.get(id), counts[i]]).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);

  return {
    messages,
    totals: {
      sampled: true,
      total,
      months: months.map((m) => m.total),
      people,
      channels: channelTotals,
      peopleSeen: names.size,
      // Nobody is missing if the people counted account for every message.
      everyoneSeen: counts.length === names.size && !counts.includes(null) && counts.reduce((sum, n) => sum + n, 0) >= total,
    },
    complete: !indexing,
    note: indexing
      ? "*Discord is still indexing older messages, so these totals may be low.*"
      : !messages.length
        ? "*Totals cover the whole period, but no messages could be sampled for quotes.*"
        : `*Totals cover the whole period. Quotes, reactions and emoji come from a sample of ${messages.length.toLocaleString("en-US")} messages.*`,
  };
}
