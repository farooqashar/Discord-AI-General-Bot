import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { callClaude } from "../src/claude.js";
import { autoPin } from "../src/commands/auto-pin.js";
import { digest } from "../src/commands/digest.js";
import worker from "../src/index.js";
import { guildAllowed, pruneAiUsage } from "../src/usage.js";
import { sqliteD1 } from "./fake-d1.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const ANSWER = { stop_reason: "end_turn", content: [{ type: "text", text: "Here's what I found." }] };

function mock() {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    url = String(url);
    calls.push({ url, method: init.method ?? "GET", body: init.body ? JSON.parse(init.body) : undefined });
    if (url.includes("anthropic")) return Response.json(ANSWER);
    return Response.json({ id: "1" });
  };
  return calls;
}

const keys = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
const publicKeyHex = Buffer.from(await crypto.subtle.exportKey("raw", keys.publicKey)).toString("hex");

async function signed(payload) {
  const body = JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const sig = await crypto.subtle.sign("Ed25519", keys.privateKey, new TextEncoder().encode(timestamp + body));
  return new Request("https://bot.example/", {
    method: "POST",
    headers: { "X-Signature-Ed25519": Buffer.from(sig).toString("hex"), "X-Signature-Timestamp": timestamp },
    body,
  });
}

const research = (userId, guildId = "g") => ({
  type: 2,
  application_id: "app",
  token: `tok-${userId}`,
  channel_id: "chan",
  guild_id: guildId,
  member: { user: { id: userId }, permissions: "0" },
  data: { name: "research", options: [{ name: "question", value: "Best pizza in NYC?" }] },
});

/** Run a slash command through the Worker; returns its immediate response and finishes its background work. */
async function run(payload, env) {
  let background;
  const res = await worker.fetch(await signed(payload), { DISCORD_PUBLIC_KEY: publicKeyHex, ANTHROPIC_API_KEY: "k", DISCORD_TOKEN: "t", ...env }, {
    waitUntil: (p) => (background = p),
  });
  await background;
  return res.json();
}

const anthropicCalls = (calls) => calls.filter((c) => c.url.includes("anthropic")).length;
const lastEdit = (calls, token) => calls.filter((c) => c.url.endsWith(`/webhooks/app/${token}/messages/@original`)).at(-1)?.body;

test("/research past the per-user limit gets a friendly refusal and never reaches Anthropic", async () => {
  const calls = mock();
  const env = { DB: sqliteD1(), AI_DAILY_LIMIT_PER_USER: "2" };
  await run(research("mallory"), env);
  await run(research("mallory"), env);
  assert.equal(anthropicCalls(calls), 2);

  const realError = console.error;
  console.error = () => {};
  try {
    for (let i = 0; i < 5; i++) await run(research("mallory"), env);
  } finally {
    console.error = realError;
  }
  assert.equal(anthropicCalls(calls), 2, "refused calls never reach Anthropic");
  assert.equal(lastEdit(calls, "tok-mallory").content, "⚠️ You've reached today's limit of 2 AI requests. It resets at midnight UTC.");

  await run(research("alice"), env);
  assert.equal(anthropicCalls(calls), 3, "other people still get answers");
});

test("the per-server cap covers everyone in that server, and refused requests use up nothing", async () => {
  const calls = mock();
  const db = sqliteD1();
  const env = { DB: db, AI_DAILY_LIMIT_PER_USER: "1", AI_DAILY_LIMIT_PER_SERVER: "2" };
  const realError = console.error;
  console.error = () => {};
  try {
    await run(research("a"), env);
    for (let i = 0; i < 3; i++) await run(research("a"), env); // refused per user
    await run(research("b"), env);
    await run(research("c"), env); // server is full
    await run(research("d", "other"), env);
  } finally {
    console.error = realError;
  }
  assert.equal(anthropicCalls(calls), 3);
  assert.equal(lastEdit(calls, "tok-c").content, "⚠️ This server has reached today's limit of 2 AI requests. It resets at midnight UTC.");
  const counts = Object.fromEntries(db.sqlite.prepare("SELECT scope, count FROM ai_usage").all().map((r) => [r.scope, r.count]));
  assert.deepEqual(counts, { "user:a": 1, "guild:g": 2, "user:b": 1, "user:d": 1, "guild:other": 1, total: 3 });
});

test("parallel AI requests share one table check and one write each", async () => {
  mock();
  const db = sqliteD1();
  const prepare = db.prepare;
  const sql = [];
  db.prepare = (s) => (sql.push(s), prepare(s));
  const env = { DB: db, ANTHROPIC_API_KEY: "k", aiUsage: { userId: "u", guildId: "g" } };
  const body = { max_tokens: 10, messages: [{ role: "user", content: "hi" }] };
  await Promise.all(Array.from({ length: 13 }, () => callClaude(env, body)));
  assert.equal(sql.filter((s) => s.includes("CREATE TABLE")).length, 1);
  assert.equal(sql.length, 14);
});

test("a failed table check is retried on the next request", async () => {
  const calls = mock();
  const db = sqliteD1();
  const prepare = db.prepare;
  let fail = true;
  db.prepare = (s) => {
    if (fail && s.includes("CREATE TABLE")) {
      fail = false;
      return { run: async () => { throw new Error("D1 is down"); } };
    }
    return prepare(s);
  };
  const env = { DB: db, ANTHROPIC_API_KEY: "k" };
  const body = { max_tokens: 10, messages: [{ role: "user", content: "hi" }] };
  await assert.rejects(callClaude(env, body), /D1 is down/);
  await callClaude(env, body);
  assert.equal(anthropicCalls(calls), 1);
});

test("scheduled AI calls count toward the daily total", async () => {
  const calls = mock();
  const env = { DB: sqliteD1(), ANTHROPIC_API_KEY: "k", AI_DAILY_LIMIT_TOTAL: "2" };
  const body = { max_tokens: 10, messages: [{ role: "user", content: "hi" }] };
  await callClaude(env, body);
  await callClaude(env, body);
  await assert.rejects(callClaude(env, body), /used up today's AI budget/);
  assert.equal(anthropicCalls(calls), 2);
});

test("old usage counts are pruned", async () => {
  const db = sqliteD1();
  await pruneAiUsage({ DB: db });
  db.sqlite.prepare("INSERT INTO ai_usage (day, scope, count) VALUES ('2000-01-01', 'total', 5), (?, 'total', 1)").run(new Date().toISOString().slice(0, 10));
  await pruneAiUsage({ DB: db });
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM ai_usage").get().n, 1);
});

test("ALLOWED_GUILD_IDS limits slash commands to listed servers", async () => {
  assert.equal(guildAllowed({}, "any"), true);
  assert.equal(guildAllowed({ ALLOWED_GUILD_IDS: "" }, undefined), true);
  assert.equal(guildAllowed({ ALLOWED_GUILD_IDS: "1, 2" }, "2"), true);
  assert.equal(guildAllowed({ ALLOWED_GUILD_IDS: "1,2" }, "3"), false);
  assert.equal(guildAllowed({ ALLOWED_GUILD_IDS: "1,2" }, undefined), false, "DMs too");

  const calls = mock();
  const res = await run(research("mallory", "hers"), { DB: sqliteD1(), ALLOWED_GUILD_IDS: "g" });
  assert.deepEqual(res, { type: 4, data: { content: "I'm not available here.", flags: 64 } });
  assert.equal(anthropicCalls(calls), 0);
});

const MANAGE = String((1n << 4n) | (1n << 10n) | (1n << 16n));
const setup = (name, channel, options) => ({
  application_id: "app",
  token: "tok",
  channel_id: channel,
  guild_id: "g",
  member: { user: { id: "me" }, roles: [], permissions: MANAGE },
  data: {
    name,
    options: [{ type: 1, name: "setup", options: [{ name: "channel", value: channel }, ...options] }],
    resolved: { channels: { [channel]: { id: channel, permissions: MANAGE } } },
  },
});

test("a server can have at most 10 daily digests", async () => {
  mock();
  const env = { DB: sqliteD1() };
  for (let i = 0; i < 10; i++) await digest(setup("digest", `c${i}`, [{ name: "topics", value: "AI news" }]), env);
  await assert.rejects(digest(setup("digest", "c10", [{ name: "topics", value: "AI news" }]), env), /already has 10 daily digests/);
  await digest(setup("digest", "c3", [{ name: "topics", value: "NYC events" }]), env);
  assert.equal(env.DB.sqlite.prepare("SELECT topics FROM digests WHERE channel_id = 'c3'").get().topics, "NYC events", "existing ones can still be edited");
  await digest({ ...setup("digest", "c10", [{ name: "topics", value: "x" }]), guild_id: "other" }, env);
});

test("a server can have at most 10 auto-pin channels", async () => {
  mock();
  const env = { DB: sqliteD1() };
  for (let i = 0; i < 10; i++) await autoPin(setup("auto-pin", `c${i}`, [{ name: "rule", value: "plans" }]), env);
  await assert.rejects(autoPin(setup("auto-pin", "c10", [{ name: "rule", value: "plans" }]), env), /already has 10 auto-pin channels/);
  await autoPin(setup("auto-pin", "c3", [{ name: "rule", value: "recs" }]), env);
  assert.equal(env.DB.sqlite.prepare("SELECT rule FROM auto_pins WHERE channel_id = 'c3'").get().rule, "recs");
});
