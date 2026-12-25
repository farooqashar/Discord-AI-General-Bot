import assert from "node:assert/strict";
import { test } from "node:test";
import { buildYearlyWrapped, yearlyWrapped } from "../src/commands/yearly-wrapped.js";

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

function mockServer(t, { general = [], news = [], ai, page } = {}) {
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
        content: [{ type: "tool_use", name: "yearly_wrapped", input: response }],
      });
    }
    if (method === "POST" || method === "PATCH") return Response.json({ id: "sent" });
    if (pathname.endsWith("/guilds/g")) return Response.json({ id: "g", roles: [{ id: "g", permissions: READ }] });
    if (pathname.endsWith("/guilds/g/channels")) {
      return Response.json([
        { id: "general", type: 0, last_message_id: latest },
        { id: "news", type: 5, last_message_id: snowAt(now + 1) },
        { id: "staff", type: 0, last_message_id: latest, permission_overwrites: [{ id: "g", type: 0, deny: String(1n << 10n) }] },
      ]);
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
  assert.ok(!calls.some((c) => c.pathname.includes("/channels/staff")));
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

test("oversized AI output is shortened and a most-reacted pick isn't linked twice", async (t) => {
  mockServer(t, {
    general: [message("1", Date.now() - 60000, "The best joke", "ashar", { reactions: [{ count: 5, emoji: { name: "😂" } }] })],
    ai: () => ({ headline: "A".repeat(2000), summary: "B".repeat(2000), highlights: Array(4).fill("C".repeat(2000)), funniest_index: 0 }),
  });
  const content = await buildYearlyWrapped(env, server);
  assert.ok(content.length <= 1990);
  assert.match(content, /Most reacted:\*\*.*https:\/\/discord\.com\/channels\/g\/general\/1/);
  assert.doesNotMatch(content, /Funniest/);
  assert.equal(content.split("\n").filter((line) => line.startsWith("• ")).length, 3);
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
