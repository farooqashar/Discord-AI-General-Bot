import assert from "node:assert/strict";
import { test } from "node:test";
import { buildYearlyWrapped, continueYearlyWrapped, postDueYearlyWrapped, yearlyWrapped } from "../src/commands/yearly-wrapped.js";
import { monthRanges, rankChannels, samplePlaces } from "../src/commands/yearly-search.js";
import { runScheduledPosts } from "../src/index.js";
import { sqliteD1 } from "./fake-d1.js";

const READ = String((1n << 10n) | (1n << 16n));
const MANAGE = String(1n << 4n);
const snowAt = (ms) => String((BigInt(ms) - 1420070400000n) << 22n);
const env = { TIMEZONE: "UTC" };
const server = { guildId: "g" };
const message = (id, time, content, name = "ashar", extra = {}) => ({
  id,
  timestamp: new Date(time).toISOString(),
  content,
  author: { username: name },
  ...extra,
});
const interaction = (options = [], permissions = "0") => ({
  application_id: "app",
  token: "tok",
  channel_id: "general",
  guild_id: "g",
  member: { permissions },
  data: { name: "yearly-wrapped", options },
});

function mockServer(t, { general = [], news = [], ai, page, post, search, guild = "g" } = {}) {
  const calls = [];
  const now = Date.now();
  const latest = snowAt(now);
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    const { hostname, pathname, searchParams } = new URL(url);
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ hostname, pathname, searchParams, method, body });
    if (hostname === "api.anthropic.com") {
      if (!ai) assert.fail("Unexpected AI request");
      const response = ai(body);
      return response instanceof Response ? response : Response.json({
        content: [{ type: "tool_use", name: body.tools[0].name, input: response }],
      });
    }
    if (method === "POST" && post) return post();
    if (method === "POST" || method === "PATCH") return Response.json({ id: "sent" });
    if (pathname.endsWith("/guilds/g")) return Response.json({ id: guild, roles: [{ id: guild, permissions: READ }] });
    if (pathname.endsWith("/guilds/g/channels")) {
      return Response.json([
        { id: "general", type: 0, last_message_id: latest },
        { id: "news", type: 5, last_message_id: snowAt(now + 1) },
        { id: "adults", type: 0, last_message_id: latest, nsfw: true },
        { id: "staff", type: 0, last_message_id: latest, permission_overwrites: [{ id: guild, type: 0, deny: String(1n << 10n) }] },
      ]);
    }
    if (pathname.endsWith("/messages/search")) {
      return search ? search(searchParams) : Response.json({ total_results: general.length + news.length, messages: [] });
    }
    if (pathname.endsWith("/channels/general/messages")) return Response.json(page ? page(searchParams) : general);
    if (pathname.endsWith("/channels/news/messages")) return Response.json(news);
    assert.fail(`Unexpected request: ${method} ${pathname}`);
  });
  return calls;
}

test("the rolling recap covers the past 365 days of public human chat", async (t) => {
  const now = new Date();
  const month = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 4, 15);
  let prompt;
  const calls = mockServer(t, {
    general: [
      message("train", month + 3, "The train finally arrived 😂", "ashar", { reactions: [{ count: 5, emoji: { name: "😂" } }] }),
      message("tacos", month + 2, "The taco committee has called an emergency meeting.", "sunny"),
      message("tickets", month + 1, "Tickets are booked."),
      message("bot", month, "A bot-only announcement", "bot", { author: { username: "bot", bot: true } }),
      message("old", now.getTime() - 366 * 86400000, "Outside the rolling window"),
    ],
    news: [message("party", now.getTime() - 60000, "Holiday party", "jules")],
    ai: (body) => {
      prompt = JSON.parse(body.messages[0].content);
      return {
        headline: "Trains, tacos, and teamwork",
        summary: "The server turned delays into dinner plans.",
        highlights: ["The taco committee convened", "A holiday party"],
        funniest_index: prompt.messages.find((m) => m.text.includes("emergency meeting")).index,
      };
    },
  });

  const content = await buildYearlyWrapped(env, server);
  assert.match(content, /\*\*Yearly Wrapped\*\* · Last 365 days/);
  assert.match(content, /\*\*Trains, tacos, and teamwork\*\*/);
  assert.match(content, /The server turned delays into dinner plans\./);
  assert.match(content, /• The taco committee convened\n• A holiday party/);
  assert.match(content, /\*\*4\*\* messages from \*\*3\*\* people/);
  assert.match(content, /Top contributors:\*\* ashar \(2\), (?:jules \(1\), sunny|sunny \(1\), jules) \(1\)/);
  assert.match(content, /Busiest channels:\*\* <#general> \(3\), <#news> \(1\)/);
  const label = new Date(month).toLocaleDateString("en-US", { timeZone: "UTC", month: "long", year: "numeric" });
  assert.ok(content.includes(`Busiest month:** ${label}`));
  assert.match(content, /Most reacted:\*\*.*https:\/\/discord\.com\/channels\/g\/general\/train/);
  assert.match(content, /Funniest:\*\*.*https:\/\/discord\.com\/channels\/g\/general\/tacos/);
  assert.match(content, /Top emoji:\*\* 😂/);
  assert.equal(new Set(prompt.messages.map((m) => m.month)).size, 2);
  assert.equal(prompt.messages.length, 4);
  assert.ok(!calls.some((c) => /channels\/(staff|adults)/.test(c.pathname)));
});

test("a calendar year starts at January 1 UTC and skips newer years at the Discord cursor", async (t) => {
  let prompt;
  const calls = mockServer(t, {
    general: [
      message("later", "2025-01-01T00:00:00.000Z", "Next year"),
      message("last", "2024-12-31T23:59:59.999Z", "Last of the year"),
      message("first", "2024-01-01T00:00:00.000Z", "First of the year"),
      message("earlier", "2023-12-31T23:59:59.999Z", "Previous year"),
    ],
    ai: (body) => {
      prompt = JSON.parse(body.messages[0].content);
      return { funniest_index: -1 };
    },
  });
  const content = await buildYearlyWrapped({ TIMEZONE: "America/New_York" }, { ...server, year: 2024 });
  assert.match(content, /\*\*Yearly Wrapped\*\* · 2024 \(UTC\)/);
  assert.match(content, /\*\*2\*\* messages from \*\*1\*\* person/);
  assert.deepEqual(prompt.messages.map((m) => [m.month, m.text]), [
    ["December 2024", "Last of the year"],
    ["January 2024", "First of the year"],
  ]);
  const read = calls.find((c) => c.pathname.endsWith("/channels/general/messages"));
  assert.equal(read.searchParams.get("before"), snowAt(Date.UTC(2025, 0, 1)));
});

test("AI failure leaves the stats recap usable", async (t) => {
  mockServer(t, {
    general: [message("1", Date.now() - 60000, "Hello")],
    ai: () => new Response("Unavailable", { status: 503 }),
  });
  const content = await buildYearlyWrapped(env, server);
  assert.match(content, /\*\*1\*\* message from \*\*1\*\* person/);
  assert.match(content, /Top contributors:\*\* ashar \(1\)/);
  assert.doesNotMatch(content, /Unavailable|Highlights|Funniest/);
});

test("messages, highlights and summaries that used to be clipped are shown whole", async (t) => {
  const words = (n) => Array.from({ length: n }, (_, i) => `word${i}`).join(" ");
  const quote = words(30);
  const summary = words(50);
  const highlight = words(20);
  mockServer(t, {
    general: [message("1", Date.now() - 60000, quote, "ashar", { reactions: [{ count: 5, emoji: { name: "😂" } }] })],
    ai: () => ({ headline: "Hi", summary, highlights: [highlight], funniest_index: -1 }),
  });
  const lines = (await buildYearlyWrapped(env, server)).split("\n");
  assert.ok(lines.includes(summary));
  assert.ok(lines.includes(`• ${highlight}`));
  assert.ok(lines.some((line) => line.includes(`"${quote}"`)));
});

test("a very long quote is cut between words, never through a custom emoji", async (t) => {
  const emoji = "<:party:123456789012345678>";
  mockServer(t, {
    general: [message("1", Date.now() - 60000, `${emoji} `.repeat(40), "ashar", { reactions: [{ count: 1, emoji: { name: "😂" } }] })],
    ai: () => ({ funniest_index: -1 }),
  });
  const line = (await buildYearlyWrapped(env, server)).split("\n").find((l) => l.includes("Most reacted"));
  const quoted = line.match(/"(.*)…"/)[1];
  assert.ok(quoted.split(" ").every((word) => word === emoji));
});

test("a recap over Discord's limit is sent in full as several messages, by reply, channel and schedule", async (t) => {
  const long = (letter) => `${letter.repeat(9)} `.repeat(200);
  const db = scheduleDb(t);
  const runtime = { ...env, DB: db };
  const now = Date.now();
  const calls = mockServer(t, {
    general: [
      message("1", now - 60000, long("x"), "ashar", { reactions: [{ count: 5, emoji: { name: "😂" } }] }),
      message("2", now - 61000, long("y"), "sunny"),
    ],
    ai: () => ({ headline: long("h"), summary: long("s"), highlights: Array(3).fill(long("c")), funniest_index: 1 }),
  });
  const full = (await buildYearlyWrapped(env, server)).replace(/\s+/g, " ");
  const sent = () => calls.splice(0).filter((c) => c.hostname === "discord.com" && c.method !== "GET");
  const check = (writes) => {
    assert.ok(writes.length > 1);
    assert.ok(writes.every((c) => c.body.content.length <= 2000));
    assert.ok(writes.every((c) => c.body.allowed_mentions.parse.length === 0));
    assert.equal(writes.map((c) => c.body.content).join(" ").replace(/\s+/g, " "), full);
  };
  sent();

  await yearlyWrapped(interaction(), env);
  check(sent());

  await yearlyWrapped(interaction([{ name: "channel", value: "news" }], MANAGE), env);
  const posted = sent();
  assert.match(posted.pop().body.content, /Posted Yearly Wrapped/);
  check(posted);

  await postDueYearlyWrapped(runtime, { now });
  db.sqlite.prepare("INSERT INTO yearly_wrapped_schedules (channel_id, guild_id, send_at) VALUES (?, ?, ?)").run("news", "g", Math.floor(now / 1000));
  assert.equal(await postDueYearlyWrapped(runtime, { now }), 1);
  check(sent());
});

test("oversized AI output is shortened and a most-reacted pick isn't linked twice", async (t) => {
  mockServer(t, {
    general: [message("1", Date.now() - 60000, "The best joke", "ashar", { reactions: [{ count: 5, emoji: { name: "😂" } }] })],
    ai: () => ({ headline: "A".repeat(2000), summary: "B".repeat(2000), highlights: Array(4).fill("C".repeat(2000)), funniest_index: 0 }),
  });
  const content = await buildYearlyWrapped(env, server);
  assert.ok(content.split("\n").every((line) => line.length <= 700));
  assert.match(content, /Most reacted:\*\*.*https:\/\/discord\.com\/channels\/g\/general\/1/);
  assert.doesNotMatch(content, /Funniest/);
  assert.equal(content.split("\n").filter((line) => line.startsWith("• ")).length, 3);
});

const snowTime = (id) => Number((BigInt(id) >> 22n) + 1420070400000n);

/** A server with 1,000 messages a month in 2024, too big to read in full: ashar 60%, sunny 40%; general 70%, news 30%. */
function bigServer({ hit = {} } = {}) {
  const queries = [];
  const search = (q) => {
    queries.push(q);
    const months = (snowTime(q.get("max_id")) - snowTime(q.get("min_id"))) / (30.5 * 86400000);
    const channels = q.getAll("channel_id");
    let total = Math.round(months) * 1000;
    if (q.get("author_id")) total *= q.get("author_id") === "1" ? 0.6 : 0.4;
    if (channels.length === 1) total *= channels[0] === "general" ? 0.7 : 0.3;
    const at = snowTime(q.get("max_id")) - 1000;
    const found = Array.from({ length: q.get("limit") === "25" ? 25 : 1 }, (_, i) => [
      message(`hit-${at}-${i}`, at - i, `chat ${i}`, i % 5 < 3 ? "ashar" : "sunny", {
        channel_id: i % 10 < 7 ? "general" : "news",
        author: { id: i % 5 < 3 ? "1" : "2", username: i % 5 < 3 ? "ashar" : "sunny" },
        ...hit,
      }),
    ]);
    return Response.json({ total_results: total, messages: found, doing_deep_historical_index: false });
  };
  const page = (q) => {
    const at = snowTime(q.get("around"));
    return [message(`page-${at}`, at, `middle of ${new Date(at).getUTCMonth()}`, "sunny", {
      author: { id: "2", username: "sunny" },
      reactions: [{ count: 1 + new Date(at).getUTCMonth(), emoji: { name: "🎉" } }],
    })];
  };
  return { search, page, queries };
}

test("a server too big to read gets whole-year totals from search and quotes from every month", async (t) => {
  const { queries, ...big } = bigServer();
  let prompt;
  const calls = mockServer(t, { ...big, ai: (body) => {
    prompt = JSON.parse(body.messages[0].content);
    return { funniest_index: -1 };
  } });
  const content = await buildYearlyWrapped(env, { ...server, year: 2024 });
  assert.match(content, /\*\*12,000\*\* messages from \*\*2\*\* people/);
  assert.match(content, /Top contributors:\*\* ashar \(7,200\), sunny \(4,800\)/);
  assert.match(content, /Busiest channels:\*\* <#general> \(8,400\), <#news> \(3,600\)/);
  assert.match(content, /By month:\*\* Jan: 1,000 · Feb: 1,000 · .* · Dec: 1,000/);
  assert.match(content, /Most reacted in the sample:\*\* "middle of 1\d"/);
  assert.match(content, /come from a sample of 314 messages/);
  assert.doesNotMatch(content, /Partial/);
  assert.equal(new Set(prompt.messages.map((m) => m.month)).size, 12);
  // Only public channels are ever searched, and bots are left out of every total shown.
  assert.ok(queries.every((q) => q.getAll("channel_id").length && !q.getAll("channel_id").some((id) => id === "staff" || id === "adults")));
  assert.ok(queries.slice(1).every((q) => q.get("author_type") === "user"));
  assert.ok(calls.length <= 45, `${calls.length} requests`);
});

test("months before the server existed are neither searched nor listed", async (t) => {
  const { queries, ...big } = bigServer();
  const created = Date.UTC(2024, 10, 5);
  mockServer(t, { ...big, guild: snowAt(created), ai: () => ({ funniest_index: -1 }) });
  const content = await buildYearlyWrapped(env, { ...server, year: 2024 });
  assert.match(content, /By month:\*\* Nov: 1,000 · Dec: 1,000\n/);
  assert.equal(queries.filter((q) => q.get("limit") === "25").length, 2);
});

test("search results from threads or other channels are never quoted", async (t) => {
  const { queries, ...big } = bigServer({ hit: { channel_id: "private-thread", content: "secret" } });
  let prompts = 0;
  const calls = mockServer(t, { ...big, page: () => [], ai: () => { prompts++; return { funniest_index: 0 }; } });
  const content = await buildYearlyWrapped(env, { ...server, year: 2024 });
  assert.doesNotMatch(content, /secret|private-thread|0\+|Most reacted/);
  // The totals are still worth showing.
  assert.match(content, /\*\*12,000\*\* messages\n/);
  assert.match(content, /By month:\*\* Jan: 1,000/);
  assert.ok(!calls.some((c) => c.pathname.includes("private-thread")));
  assert.equal(prompts, 0);
});

test("search waits once for Discord's index, then falls back to reading recent history", async (t) => {
  let searches = 0;
  const calls = mockServer(t, {
    general: [message("1", Date.now() - 60000, "Hello")],
    ai: () => ({ funniest_index: -1 }),
    search: () => {
      searches++;
      return Response.json({ message: "Index not yet available", code: 110000, retry_after: 0.5 }, { status: 202 });
    },
  });
  const content = await buildYearlyWrapped(env, server);
  assert.equal(searches, 2);
  assert.match(content, /\*\*1\*\* message from \*\*1\*\* person/);
  assert.ok(calls.some((c) => c.pathname.endsWith("/channels/general/messages")));
});

test("rate limits can't push a big recap past Cloudflare's 50 requests", async (t) => {
  const { queries, ...big } = bigServer();
  let n = 0;
  const limited = () => Response.json({ retry_after: 0.001 }, { status: 429 });
  const calls = mockServer(t, {
    ...big,
    search: (q) => (++n % 2 ? limited() : big.search(q)),
    ai: () => ({ funniest_index: -1 }),
  });
  await yearlyWrapped(interaction([{ name: "year", value: 2024 }]), env);
  assert.ok(calls.length <= 50, `${calls.length} requests`);
  const reply = calls.find((c) => c.method === "PATCH").body.content;
  assert.match(reply, /\*\*12,000\*\* messages/);
});

test("a rate-limited fallback scan still leaves room to post the recap", async (t) => {
  let n = 0;
  let ids = Date.now();
  const calls = mockServer(t, {
    search: () => (++n === 1 ? Response.json({ total_results: 50000, messages: [] }) : Response.json({}, { status: 500 })),
    page: () => null,
    ai: () => ({ funniest_index: -1 }),
  });
  const serve = globalThis.fetch;
  let odd = false;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const res = await serve(url, init);
    if (!String(url).includes("/channels/general/messages")) return res;
    if ((odd = !odd)) return Response.json({ retry_after: 0.001 }, { status: 429 });
    return Response.json(Array.from({ length: 100 }, () => message(String(--ids), Date.now() - 60000, "hi")));
  });
  await yearlyWrapped(interaction(), env);
  assert.ok(calls.length <= 50, `${calls.length} requests`);
  const reply = calls.find((c) => c.method === "PATCH").body.content;
  assert.match(reply, /\*\*[\d,]+\*\* messages/);
  assert.match(reply, /Partial recap: the history scan stopped early/);
});

test("a 2015 recap never sends a negative search cursor", async (t) => {
  const { queries, ...big } = bigServer();
  mockServer(t, { ...big, search: (q) => {
    const from = new URLSearchParams(q);
    queries.push(q);
    if (!from.has("min_id")) from.set("min_id", "0");
    return big.search(from);
  }, ai: () => ({ funniest_index: -1 }) });
  const content = await buildYearlyWrapped(env, { ...server, year: 2015 });
  assert.match(content, /\*\*12,000\*\* messages/);
  assert.ok(queries.every((q) => !q.get("min_id")?.startsWith("-")));
});

test("the busiest channels are found among many, even when none were sampled", async () => {
  const sizes = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`c${i}`, 10 + i]));
  Object.assign(sizes, { c5: 6271, c22: 3900, c37: 1500 });
  const ids = Object.keys(sizes);
  const sum = (list) => list.reduce((n, id) => n + sizes[id], 0);
  let searches = 0;
  const ranked = await rankChannels(ids, sum(ids), 14, async (list) => (searches++, sum(list)));
  assert.deepEqual(ranked.slice(0, 3), [["c5", 6271], ["c22", 3900], ["c37", 1500]]);
  assert.ok(searches <= 14);
  // Out of searches: only channels that certainly rank are returned.
  assert.deepEqual(await rankChannels(ids, sum(ids), 2, async (list) => sum(list)), []);
  assert.deepEqual(await rankChannels(ids, sum(ids), 14, async () => null), []);
});

test("sample pages cover every month, and follow where the messages are", () => {
  const places = samplePlaces(
    [{ start: 0, end: 100, total: 10 }, { start: 100, end: 200, total: 9000 }, { start: 200, end: 300, total: 3300 }],
    [["busy", 900], ["calm", 300]],
    8,
  );
  assert.equal(places.length, 8);
  assert.deepEqual([0, 100, 200].map((s) => places.filter((p) => p.time >= s && p.time < s + 100).length), [1, 5, 2]);
  assert.equal(places.filter((p) => p.channelId === "busy").length, 6);
  assert.equal(new Set(places.map((p) => p.time)).size, 8);
});

test("a month's first page comes from a channel active that month", () => {
  const places = samplePlaces(
    [{ start: 0, end: 100, total: 100, channel: "archive" }, { start: 100, end: 200, total: 10000, channel: "new" }],
    [["new", 10000]],
    6,
  );
  assert.equal(places[0].channelId, "archive");
  assert.ok(places.slice(1).every((p) => p.channelId === "new"));
});

/** A server with `size` messages in general, one every 2 minutes, and a well-loved message far back. */
function longServer(size) {
  const newest = Date.now() - 3600000;
  const at = (i) => newest - i * 120000;
  const loved = size - 50;
  const all = Array.from({ length: size }, (_, i) => message(snowAt(at(i)), at(i), i === loved ? "Thank you for the letter" : `chat ${i}`, i % 4 ? "ashar" : "sunny", {
    author: { id: i % 4 ? "1" : "2", username: i % 4 ? "ashar" : "sunny" },
    reactions: i === loved ? [{ count: 29, emoji: { name: "🥹" } }] : i % 100 ? [] : [{ count: 2, emoji: { name: "💀" } }],
  }));
  return {
    all,
    page: (q) => all.filter((m) => BigInt(m.id) < BigInt(q.get("before"))).slice(0, 100),
    search: () => Response.json({ total_results: size, messages: [] }),
  };
}

test("a big server is read in full over several cron runs, then the recap is posted", async (t) => {
  const db = scheduleDb(t);
  const runtime = { ...env, DB: db };
  const { all, ...big } = longServer(9000);
  const calls = mockServer(t, { ...big, ai: () => ({ headline: "What a year", funniest_index: -1 }) });
  await yearlyWrapped({ ...interaction(), app_permissions: "0" }, runtime);
  const ack = calls.find((c) => c.method === "PATCH").body.content;
  assert.match(ack, /will post in <#general> in about 15 minutes\. I'm reading all 9,000 messages first/);
  assert.match(ack, /can't send messages in this channel yet/);

  await yearlyWrapped(interaction(), runtime);
  assert.match(calls.filter((c) => c.method === "PATCH").at(-1).body.content, /already reading/);

  let runs = 0;
  const posts = () => calls.filter((c) => c.hostname === "discord.com" && c.method === "POST");
  while (!posts().length && runs < 10) {
    const before = calls.length;
    await runScheduledPosts(runtime);
    runs++;
    assert.ok(calls.length - before <= 50, `${calls.length - before} requests in one run`);
  }
  assert.equal(runs, 3);
  const text = posts().map((c) => c.body.content).join("\n");
  assert.match(text, /\*\*What a year\*\*/);
  assert.match(text, /\*\*9,000\*\* messages from \*\*2\*\* people/);
  assert.match(text, /Top contributors:\*\* ashar \(6,750\), sunny \(2,250\)/);
  assert.match(text, /Busiest channels:\*\* <#general> \(9,000\)/);
  assert.match(text, /Most reacted:\*\* "Thank you for the letter" · \w+ \(29\)/);
  assert.match(text, /Top emoji:\*\* 💀 🥹/);
  assert.doesNotMatch(text, /sample|Partial/);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM yearly_wrapped_reads").get().n, 0);
  assert.equal(await continueYearlyWrapped(runtime), 0);
});

test("a scheduled recap for a big server is queued and posted in its channel", async (t) => {
  const db = scheduleDb(t);
  const runtime = { ...env, DB: db };
  const { all, ...big } = longServer(5000);
  const calls = mockServer(t, { ...big, ai: () => ({ funniest_index: -1 }) });
  assert.equal(await postDueYearlyWrapped(runtime), 0);
  db.sqlite.prepare("INSERT INTO yearly_wrapped_schedules (channel_id, guild_id, send_at) VALUES ('news', 'g', 1)").run();
  for (let i = 0; i < 3; i++) await runScheduledPosts(runtime);
  const [notice, post, ...rest] = calls.filter((c) => c.hostname === "discord.com" && c.method === "POST");
  assert.equal(rest.length, 0);
  assert.match(notice.pathname, /channels\/news\/messages/);
  assert.match(notice.body.content, /will post in <#news> in about 10 minutes/);
  assert.match(post.pathname, /channels\/news\/messages/);
  assert.match(post.body.content, /\*\*5,000\*\* messages/);
});

test("when search is down, a big server is still read in full", async (t) => {
  const db = scheduleDb(t);
  const runtime = { ...env, DB: db };
  const { all, ...big } = longServer(5000);
  const calls = mockServer(t, { ...big, search: () => Response.json({}, { status: 500 }), ai: () => ({ funniest_index: -1 }) });
  await yearlyWrapped(interaction(), runtime);
  assert.match(calls.find((c) => c.method === "PATCH").body.content, /will post in <#general> when it's ready.* reading every message/);
  for (let i = 0; i < 2; i++) await continueYearlyWrapped(runtime);
  assert.match(calls.find((c) => c.hostname === "discord.com" && c.method === "POST").body.content, /\*\*5,000\*\* messages/);
});

test("a channel made private mid-read is never quoted or named", async (t) => {
  const db = scheduleDb(t);
  const runtime = { ...env, DB: db };
  const { all, ...big } = longServer(9000);
  const calls = mockServer(t, { ...big, news: [message("n", Date.now() - 7200000, "news item", "jules")], ai: () => ({ funniest_index: 0 }) });
  await yearlyWrapped(interaction(), runtime);
  await continueYearlyWrapped(runtime);
  const serve = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const res = await serve(url, init);
    if (!String(url).endsWith("/guilds/g/channels")) return res;
    const channels = await res.json();
    return Response.json(channels.map((c) => (c.id === "general" ? { ...c, permission_overwrites: [{ id: "g", type: 0, deny: String(1n << 10n) }] } : c)));
  });
  await continueYearlyWrapped(runtime);
  const post = calls.find((c) => c.hostname === "discord.com" && c.method === "POST").body.content;
  assert.doesNotMatch(post, /chat \d|<#general>/);
  assert.match(post, /some public channels couldn't be read/);
});

test("a channel made private after it was read adds nothing to the recap", async (t) => {
  const db = scheduleDb(t);
  const runtime = { ...env, DB: db };
  const { all, ...big } = longServer(9000);
  // "news" is read last, so make it the one that stays public.
  const calls = mockServer(t, { ...big, news: [message("n", Date.now() - 7200000, "news item", "jules")], ai: () => ({ funniest_index: -1 }) });
  await yearlyWrapped(interaction(), runtime);
  await continueYearlyWrapped(runtime);
  const row = () => JSON.parse(db.sqlite.prepare("SELECT state FROM yearly_wrapped_reads").get().state);
  const state = row();
  assert.ok(Object.keys(state.channels).includes("general"));
  const serve = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const res = await serve(url, init);
    if (!String(url).endsWith("/guilds/g/channels")) return res;
    return Response.json((await res.json()).map((c) => (c.id === "general" ? { ...c, permission_overwrites: [{ id: "g", type: 0, deny: String(1n << 10n) }] } : c)));
  });
  await continueYearlyWrapped(runtime);
  const post = calls.find((c) => c.hostname === "discord.com" && c.method === "POST").body.content;
  assert.match(post, /\*\*1\*\* message from/);
  assert.doesNotMatch(post, /ashar|sunny|💀|🥹/);
});

test("a run that's cut off keeps its progress, and the next one carries on", async (t) => {
  const db = scheduleDb(t);
  const runtime = { ...env, DB: db };
  const { all, ...big } = longServer(5000);
  const calls = mockServer(t, { ...big, ai: () => ({ funniest_index: -1 }) });
  await yearlyWrapped(interaction(), runtime);
  const serve = globalThis.fetch;
  let pages = 0;
  let cut;
  const stopped = new Promise((resolve) => (cut = resolve));
  const fetchMock = t.mock.method(globalThis, "fetch", (url, init) => {
    if (!String(url).includes("/messages?") || ++pages <= 20) return serve(url, init);
    cut();
    return new Promise(() => {}); // the run dies here
  });
  const now = Date.now();
  continueYearlyWrapped(runtime);
  await stopped;
  const saved = db.sqlite.prepare("SELECT state, claimed_at FROM yearly_wrapped_reads").get();
  assert.equal(JSON.parse(saved.state).pages, 16);
  fetchMock.mock.mockImplementation(serve);
  t.mock.method(Date, "now", () => now + 300000);
  for (let i = 0; i < 2; i++) await continueYearlyWrapped(runtime);
  const post = calls.find((c) => c.hostname === "discord.com" && c.method === "POST").body.content;
  assert.match(post, /\*\*5,000\*\* messages/);
});

test("a scheduled recap waits while the server is being read for another one", async (t) => {
  const db = scheduleDb(t);
  const runtime = { ...env, DB: db };
  const { all, ...big } = longServer(5000);
  const calls = mockServer(t, { ...big, ai: () => ({ funniest_index: -1 }) });
  await yearlyWrapped({ ...interaction(), member: { permissions: "0", user: { id: "u1" } } }, runtime);
  assert.equal(await postDueYearlyWrapped(runtime), 0);
  db.sqlite.prepare("INSERT INTO yearly_wrapped_schedules (channel_id, guild_id, send_at) VALUES ('general', 'g', 1)").run();
  const posts = () => calls.filter((c) => c.hostname === "discord.com" && c.method === "POST").map((c) => c.body.content);
  for (let i = 0; i < 2; i++) await runScheduledPosts(runtime);
  assert.equal(posts().length, 1);
  assert.match(posts()[0], /\*\*5,000\*\* messages/);
  // The first recap counted against the person who asked for it.
  assert.equal(db.sqlite.prepare("SELECT count FROM ai_usage WHERE scope = 'user:u1'").get().count, 1);
  for (let i = 0; i < 3; i++) await runScheduledPosts(runtime);
  assert.equal(posts().length, 3); // the notice, then the second recap
});

test("progress still fits in the database with a huge number of people", async (t) => {
  const db = scheduleDb(t);
  const runtime = { ...env, DB: db };
  const { all, ...big } = longServer(9000);
  all.forEach((m, i) => (m.author = { id: String(10n ** 18n + BigInt(i)), username: `👩‍🚀`.repeat(12) }));
  const calls = mockServer(t, { ...big, ai: () => ({ funniest_index: -1 }) });
  await yearlyWrapped(interaction(), runtime);
  for (let i = 0; i < 2; i++) await continueYearlyWrapped(runtime);
  const { state } = db.sqlite.prepare("SELECT state FROM yearly_wrapped_reads").get();
  assert.ok(Buffer.byteLength(state) < 2_000_000, `${Buffer.byteLength(state)} bytes`);
  await continueYearlyWrapped(runtime);
  assert.match(calls.find((c) => c.hostname === "discord.com" && c.method === "POST").body.content, /\*\*9,000\*\* messages from \*\*5,000\+\*\* people/);
});

test("a read that keeps failing gives up and says so", async (t) => {
  const db = scheduleDb(t);
  const runtime = { ...env, DB: db };
  const { all, ...big } = longServer(5000);
  const calls = mockServer(t, big);
  t.mock.method(console, "error", () => {});
  await yearlyWrapped(interaction(), runtime);
  const serve = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (url, init) =>
    String(url).endsWith("/guilds/g") ? Promise.resolve(Response.json({}, { status: 500 })) : serve(url, init));
  for (let i = 0; i < 6; i++) assert.equal(await continueYearlyWrapped(runtime), 1);
  assert.match(calls.find((c) => c.method === "POST").body.content, /couldn't finish reading/);
  assert.equal(await continueYearlyWrapped(runtime), 0);
});

test("months are split at local midnight, across clock changes", () => {
  const ranges = monthRanges(new Date("2026-02-10T12:00:00Z"), new Date("2026-04-02T00:00:00Z"), "America/New_York");
  assert.deepEqual(ranges.map((r) => [new Date(r.start).toISOString(), new Date(r.end).toISOString()]), [
    ["2026-02-10T12:00:00.000Z", "2026-03-01T05:00:00.000Z"],
    ["2026-03-01T05:00:00.000Z", "2026-04-01T04:00:00.000Z"],
    ["2026-04-01T04:00:00.000Z", "2026-04-02T00:00:00.000Z"],
  ]);
});

test("a link that doesn't fit is dropped from a quote rather than cut", async (t) => {
  mockServer(t, {
    general: [message("1", Date.now() - 60000, `Our album https://example.com/${"a".repeat(330)}`, "ashar", { reactions: [{ count: 1, emoji: { name: "😂" } }] })],
    ai: () => ({ funniest_index: -1 }),
  });
  const content = await buildYearlyWrapped(env, server);
  assert.match(content, /"Our album…"/);
  assert.doesNotMatch(content, /example\.com/);
});

test("a quiet year skips the AI call", async (t) => {
  const calls = mockServer(t);
  const content = await buildYearlyWrapped(env, { ...server, year: 2024 });
  assert.match(content, /A quiet year: no messages to wrap up\./);
  assert.ok(!calls.some((c) => c.hostname === "api.anthropic.com"));
});

test("a budget-limited scan reports a partial recap even with no human messages", async (t) => {
  const now = Date.now();
  const page = (query) => {
    const end = Number(query.get("before") ?? now);
    return Array.from({ length: 100 }, (_, i) =>
      message(String(end - i - 1), end - i - 1, "", "bot", { author: { username: "bot", bot: true } }),
    );
  };
  const calls = mockServer(t, { page });
  const content = await buildYearlyWrapped(env, server);
  assert.equal(calls.filter((c) => c.pathname.endsWith("/messages")).length, 30);
  assert.match(content, /No messages found in the history scanned\./);
  assert.match(content, /Partial recap: the history scan stopped early\./);
});

test("the default and explicit current channel use the original interaction reply", async (t) => {
  const calls = mockServer(t);
  await yearlyWrapped(interaction(), env);
  await yearlyWrapped(interaction([{ name: "channel", value: "general" }]), env);
  const writes = calls.filter((c) => c.method !== "GET");
  assert.equal(writes.length, 2);
  for (const edit of writes) {
    assert.equal(edit.method, "PATCH");
    assert.match(edit.pathname, /\/messages\/@original$/);
    assert.match(edit.body.content, /Yearly Wrapped/);
    assert.deepEqual(edit.body.allowed_mentions, { parse: [] });
  }
});

test("a channel manager can post to another channel and gets a confirmation", async (t) => {
  const calls = mockServer(t);
  await yearlyWrapped(interaction([{ name: "channel", value: "news" }, { name: "year", value: 2024 }], MANAGE), env);
  const [post, edit, extra] = calls.filter((c) => c.method !== "GET");
  assert.equal(extra, undefined);
  assert.equal(post.method, "POST");
  assert.match(post.pathname, /\/channels\/news\/messages$/);
  assert.match(post.body.content, /Yearly Wrapped\*\* · 2024/);
  assert.deepEqual(post.body.allowed_mentions, { parse: [] });
  assert.equal(edit.method, "PATCH");
  assert.match(edit.pathname, /\/messages\/@original$/);
  assert.match(edit.body.content, /Posted Yearly Wrapped in <#news>/);
  assert.deepEqual(edit.body.allowed_mentions, { parse: [] });
});

test("cross-channel posts without Manage Channels and DMs are rejected before scanning", async (t) => {
  const calls = mockServer(t);
  await assert.rejects(yearlyWrapped(interaction([{ name: "channel", value: "news" }]), env), /only people who can manage channels/i);
  await assert.rejects(yearlyWrapped({ ...interaction(), guild_id: undefined }, env), /only works inside a server/);
  assert.deepEqual(calls, []);
});

function scheduleDb(t) {
  const db = sqliteD1();
  t.after(() => db.sqlite.close());
  return db;
}

const schedules = (db) => db.sqlite.prepare(
  "SELECT channel_id, guild_id, year, send_at, created_by FROM yearly_wrapped_schedules ORDER BY send_at",
).all().map((row) => ({ ...row }));

test("the when option confirms the scheduled time and replaces a pending recap in the same channel", async (t) => {
  const db = scheduleDb(t);
  const sendAt = new Date(Date.now() + 86400000);
  sendAt.setUTCHours(18, 0, 0, 0);
  const later = new Date(sendAt.getTime() + 86400000);
  const first = sendAt.toISOString().slice(0, 10);
  const laterDate = later.toISOString().slice(0, 10);
  const calls = mockServer(t, {
    ai: (body) => {
      assert.match(body.system, /UTC time zone/);
      assert.match(body.system, /6:00 PM/);
      assert.equal(body.tools[0].name, "schedule_yearly_wrapped");
      return { send_at: body.messages[0].content === first ? sendAt.toISOString() : later.toISOString(), missing_info: null };
    },
  });
  const channel = { name: "channel", value: "news" };
  const i = interaction([channel, { name: "year", value: 2024 }, { name: "when", value: first }], MANAGE);
  i.member.user = { id: "manager" };
  await yearlyWrapped(i, { ...env, DB: db });
  const expected = Math.floor(sendAt.getTime() / 1000);
  assert.deepEqual(schedules(db), [{ channel_id: "news", guild_id: "g", year: 2024, send_at: expected, created_by: "manager" }]);
  const confirmation = calls.find((c) => c.method === "PATCH").body;
  assert.ok(confirmation.content.includes(`Scheduled Yearly Wrapped for 2024 in <#news> for <t:${expected}:f> (<t:${expected}:R>)`));
  assert.deepEqual(confirmation.allowed_mentions, { parse: [] });

  await yearlyWrapped(interaction([channel, { name: "when", value: laterDate }], MANAGE), { ...env, DB: db });
  assert.deepEqual(schedules(db), [{ channel_id: "news", guild_id: "g", year: null, send_at: Math.floor(later.getTime() / 1000), created_by: null }]);
  assert.deepEqual(calls.map((c) => [c.hostname, c.method]), [
    ["api.anthropic.com", "POST"], ["discord.com", "PATCH"],
    ["api.anthropic.com", "POST"], ["discord.com", "PATCH"],
  ]);
});

test("scheduling in the current channel still requires Manage Channels", async (t) => {
  const calls = mockServer(t);
  await assert.rejects(yearlyWrapped(interaction([{ name: "when", value: "tomorrow at 6pm" }]), env), /only people who can manage channels/i);
  assert.deepEqual(calls, []);
});

test("invalid, past, and too-distant schedule times are rejected before saving", async (t) => {
  const results = {
    "not a date": { send_at: null, missing_info: "a date" },
    "yesterday at noon": { send_at: new Date(Date.now() - 86400000).toISOString(), missing_info: null },
    "in three years": { send_at: new Date(Date.now() + 3 * 365 * 86400000).toISOString(), missing_info: null },
  };
  const calls = mockServer(t, { ai: (body) => results[body.messages[0].content] });
  const schedule = (value) => yearlyWrapped(interaction([{ name: "when", value }], MANAGE), env);
  await assert.rejects(schedule("not a date"), /couldn't figure out when to post/);
  await assert.rejects(schedule(" "), /couldn't figure out when to post/);
  await assert.rejects(schedule("yesterday at noon"), /has already passed/);
  await assert.rejects(schedule("in three years"), /up to 2 years ahead/);
  assert.deepEqual(calls.map((c) => c.hostname), Array(3).fill("api.anthropic.com"));
});

test("cron posts only the earliest due recap per run and leaves future schedules queued", async (t) => {
  const db = scheduleDb(t);
  const runtime = { ...env, DB: db };
  const now = Date.now();
  const second = Math.floor(now / 1000);
  assert.equal(await postDueYearlyWrapped(env, { now }), 0);
  assert.equal(await postDueYearlyWrapped(runtime, { now }), 0);
  const insert = db.sqlite.prepare("INSERT INTO yearly_wrapped_schedules (channel_id, guild_id, year, send_at) VALUES (?, ?, ?, ?)");
  insert.run("general", "g", null, second);
  insert.run("news", "g", 2024, second - 30);
  insert.run("future", "g", null, second + 600);
  const calls = mockServer(t);
  await runScheduledPosts(runtime);
  assert.deepEqual(schedules(db).map((row) => row.channel_id), ["general", "future"]);
  assert.equal(await postDueYearlyWrapped(runtime, { now }), 1);
  assert.equal(await postDueYearlyWrapped(runtime, { now }), 0);
  assert.deepEqual(schedules(db).map((row) => row.channel_id), ["future"]);
  const posts = calls.filter((c) => c.method === "POST");
  assert.deepEqual(posts.map((c) => c.pathname.split("/").at(-2)), ["news", "general"]);
  assert.match(posts[0].body.content, /Yearly Wrapped\*\* · 2024/);
  assert.match(posts[1].body.content, /Yearly Wrapped\*\* · Last 365 days/);
  assert.deepEqual(posts.map((c) => c.body.allowed_mentions), [{ parse: [] }, { parse: [] }]);
});

test("a failed scheduled Discord post is logged and does not requeue the recap", async (t) => {
  const db = scheduleDb(t);
  const runtime = { ...env, DB: db };
  const now = Date.now();
  assert.equal(await postDueYearlyWrapped(runtime, { now }), 0);
  db.sqlite.prepare("INSERT INTO yearly_wrapped_schedules (channel_id, guild_id, send_at) VALUES (?, ?, ?)").run("news", "g", Math.floor(now / 1000));
  const log = t.mock.method(console, "error", () => {});
  const calls = mockServer(t, { post: () => Response.json({ code: 50001 }, { status: 403 }) });
  assert.equal(await postDueYearlyWrapped(runtime, { now }), 1);
  assert.equal(await postDueYearlyWrapped(runtime, { now }), 0);
  assert.deepEqual(schedules(db), []);
  assert.equal(calls.filter((c) => c.method === "POST").length, 1);
  assert.equal(log.mock.calls[0].arguments[0], "Scheduled Yearly Wrapped for news failed:");
});
