import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { isForBot, listen, pollMentions } from "../src/commands/listen.js";
import { allowAiUsage, sqliteD1 } from "./fake-d1.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const BOT = "bot";

/** A tiny in-memory stand-in for the D1 watched_channels table. */
function fakeDb(rows = []) {
  const table = new Map(rows.map((r) => [r.channel_id, { ...r }]));
  return allowAiUsage({
    table,
    prepare: (sql) => ({
      bind: (...args) => stmt(sql, args),
      ...stmt(sql, []),
    }),
  });
  function stmt(sql, args) {
    return {
      run: async () => {
        if (sql.startsWith("INSERT")) {
          const [channel_id, guild_id, last_seen_id, added_by] = args;
          table.set(channel_id, { channel_id, guild_id, last_seen_id, added_by });
        } else if (sql.startsWith("UPDATE")) {
          table.get(args[1]).last_seen_id = args[0];
        } else if (sql.startsWith("DELETE")) {
          table.delete(args[0]);
        }
      },
      all: async () => ({ results: [...table.values()] }),
    };
  }
}

function mock(handlers) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    url = String(url);
    calls.push({ url, method: init.method ?? "GET", body: init.body ? JSON.parse(init.body) : undefined });
    for (const [match, respond] of handlers) {
      if (url.includes(match)) {
        const out = respond(url, init);
        return out instanceof Response ? out : Response.json(out);
      }
    }
    return Response.json({ id: "sent" });
  };
  return calls;
}

const msg = (id, content, extra = {}) => ({
  id,
  content,
  author: { id: "u1", username: "sunny" },
  ...extra,
});

test("recognizes @mentions and replies to the bot, but not bots or other mentions", () => {
  assert.ok(isForBot(msg("1", `<@${BOT}> hi`, { mentions: [{ id: BOT }] }), BOT));
  assert.ok(isForBot(msg("1", `hey <@!${BOT}>`), BOT));
  assert.ok(isForBot(msg("1", "lol yes", { referenced_message: { author: { id: BOT } } }), BOT));
  assert.ok(!isForBot(msg("1", "<@someone-else> hi", { mentions: [{ id: "someone-else" }] }), BOT));
  assert.ok(!isForBot(msg("1", `<@${BOT}> hi`, { author: { id: "other-bot", bot: true } }), BOT));
  assert.ok(!isForBot(msg("1", "just chatting"), BOT));
});

test("answers new mentions as a reply, with recent chat as context, and claims them first", async () => {
  const db = fakeDb([{ channel_id: "c1", last_seen_id: "100" }]);
  let prompt;
  let claimedBeforeAnswer;
  const calls = mock([
    ["anthropic", (_u, init) => {
      claimedBeforeAnswer = db.table.get("c1").last_seen_id;
      prompt = JSON.parse(init.body).messages[0].content;
      return { content: [{ type: "text", text: "Joe's Shanghai, get the soup dumplings." }] };
    }],
    ["messages?limit=50&after=100", () => [
      msg("103", "anyway"),
      msg("102", `<@${BOT}> where should we eat?`, { mentions: [{ id: BOT }] }),
      msg("101", "we're in chinatown"),
    ]],
    ["before=102", () => [msg("101", "we're in chinatown"), msg("99", "hungry")]],
  ]);

  await pollMentions({ DB: db, DISCORD_APP_ID: BOT });

  assert.equal(claimedBeforeAnswer, "103", "claimed the newest message before answering");
  assert.equal(db.table.get("c1").last_seen_id, "103");
  assert.match(prompt, /Recent chat:\nsunny: hungry\nsunny: we're in chinatown/);
  assert.match(prompt, /Latest message, from sunny: where should we eat\?$/);
  assert.ok(calls.some((c) => c.url.endsWith("/channels/c1/typing")), "shows typing");

  const sent = calls.filter((c) => c.url.endsWith("/channels/c1/messages") && c.method === "POST");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.content, "Joe's Shanghai, get the soup dumplings.");
  assert.deepEqual(sent[0].body.message_reference, { message_id: "102", fail_if_not_exists: false });
  assert.deepEqual(sent[0].body.allowed_mentions, { parse: [], replied_user: true });
});

test("ignores mentions in servers left out of ALLOWED_GUILD_IDS", async () => {
  const db = fakeDb([{ channel_id: "c1", guild_id: "mallory", last_seen_id: "100" }]);
  const calls = mock([
    ["anthropic", () => assert.fail("no AI call")],
    ["after=100", () => [msg("101", `<@${BOT}> hi`, { mentions: [{ id: BOT }] })]],
  ]);
  await pollMentions({ DB: db, DISCORD_APP_ID: BOT, ALLOWED_GUILD_IDS: "mine" });
  assert.equal(calls.length, 0);
});

test("does nothing when there are no new messages or no mentions", async () => {
  const db = fakeDb([{ channel_id: "c1", last_seen_id: "100" }]);
  const calls = mock([
    ["anthropic", () => assert.fail("no AI call")],
    ["after=100", () => [msg("101", "just chatting")]],
  ]);
  await pollMentions({ DB: db, DISCORD_APP_ID: BOT });
  assert.equal(db.table.get("c1").last_seen_id, "101");
  assert.ok(!calls.some((c) => c.method === "POST"));
});

test("caps replies per channel per run", async () => {
  const db = fakeDb([{ channel_id: "c1", last_seen_id: "100" }]);
  const many = Array.from({ length: 8 }, (_, i) => msg(String(110 - i), `<@${BOT}> q${i}`, { mentions: [{ id: BOT }] }));
  let aiCalls = 0;
  mock([
    ["anthropic", () => {
      aiCalls++;
      return { content: [{ type: "text", text: "ok" }] };
    }],
    ["after=100", () => many],
    ["before=", () => []],
  ]);
  await pollMentions({ DB: db, DISCORD_APP_ID: BOT });
  assert.equal(aiCalls, 5);
});

test("stops watching a channel the bot lost access to", async () => {
  const db = fakeDb([{ channel_id: "gone", last_seen_id: "1" }]);
  mock([["/channels/gone/messages", () => new Response("{}", { status: 404 })]]);
  const warn = console.warn;
  console.warn = () => {};
  try {
    await pollMentions({ DB: db, DISCORD_APP_ID: BOT });
  } finally {
    console.warn = warn;
  }
  assert.ok(!db.table.has("gone"));
});

const interaction = (action, permissions) => ({
  application_id: BOT,
  token: "tok",
  channel_id: "c1",
  guild_id: "g1",
  member: { user: { id: "u1" }, permissions },
  data: { name: "listen", options: action ? [{ name: "action", value: action }] : [] },
});

test("/listen on starts from the newest message so old mentions are ignored", async () => {
  const db = fakeDb();
  const calls = mock([["/channels/c1/messages?limit=1", () => [{ id: "555" }]]]);
  await listen(interaction("on", String(1n << 4n)), { DB: db });
  assert.equal(db.table.get("c1").last_seen_id, "555");
  assert.match(calls.at(-1).body.content, /I'm listening here now/);
});

test("/listen on and off need channel-management permission; status doesn't", async () => {
  const db = fakeDb([{ channel_id: "c1", guild_id: "g1", last_seen_id: "1" }]);
  mock([]);
  await assert.rejects(listen(interaction("off", "0"), { DB: db }), /Only people who can manage channels/);
  assert.ok(db.table.has("c1"));

  const calls = mock([]);
  await listen(interaction(null, "0"), { DB: db });
  assert.match(calls.at(-1).body.content, /I answer @mentions in: <#c1>/);

  await listen(interaction("off", String(1n << 3n)), { DB: db });
  assert.ok(!db.table.has("c1"));
});

test("@mention replies can search the web and know the real command list", async () => {
  const db = fakeDb([{ channel_id: "c1", last_seen_id: "100" }]);
  let request;
  const calls = mock([
    ["anthropic", (_u, init) => {
      request = JSON.parse(init.body);
      return {
        stop_reason: "end_turn",
        content: [
          { type: "server_tool_use", id: "s1", name: "web_search", input: { query: "knicks score" } },
          { type: "web_search_tool_result", tool_use_id: "s1", content: [{ type: "web_search_result", url: "https://espn.com/x", title: "Knicks win" }] },
          { type: "text", text: "Knicks won 112–104.", citations: [{ url: "https://espn.com/x", title: "Knicks win" }] },
        ],
      };
    }],
    ["after=100", () => [msg("101", `<@${BOT}> did the knicks win?`, { mentions: [{ id: BOT }] })]],
    ["before=", () => []],
  ]);
  await pollMentions({ DB: db, DISCORD_APP_ID: BOT });

  assert.equal(request.tools[0].type, "web_search_20250305");
  assert.equal(request.tools[0].max_uses, 2);
  assert.match(request.system, /\/research: Research a question/);
  assert.match(request.system, /Don't offer anything else \(no polls/);
  const sent = calls.find((c) => c.url.endsWith("/channels/c1/messages") && c.method === "POST");
  assert.match(sent.body.content, /^Knicks won 112–104\.\n\n\*\*Sources\*\*\n1\. \[Knicks win\]\(<https:\/\/espn\.com\/x>\)$/);
});

test("@mentions over a daily AI cap get one notice per user per day without typing or reading history", async () => {
  const db = sqliteD1();
  db.sqlite.exec(`CREATE TABLE watched_channels (channel_id TEXT PRIMARY KEY, guild_id TEXT, last_seen_id TEXT, added_by TEXT, created_at INTEGER NOT NULL DEFAULT (unixepoch()))`);
  db.sqlite.prepare("INSERT INTO watched_channels (channel_id, guild_id, last_seen_id) VALUES ('c1', 'g1', '100')").run();

  let batch = [
    msg("101", `<@${BOT}> first question`, { mentions: [{ id: BOT }] }),
    msg("102", `<@${BOT}> second question`, { mentions: [{ id: BOT }] }),
    msg("103", `<@${BOT}> third question`, { mentions: [{ id: BOT }] }),
  ];
  const calls = mock([
    ["anthropic", () => ({ content: [{ type: "text", text: "Here you go." }] })],
    ["messages?limit=50&after=", () => batch],
    ["before=", () => []],
  ]);

  const env = { DB: db, DISCORD_APP_ID: BOT, AI_DAILY_LIMIT_PER_USER: "1", AI_DAILY_LIMIT_PER_SERVER: "1" };
  await pollMentions(env);

  assert.equal(calls.filter((c) => c.url.includes("anthropic")).length, 1, "only the first mention reaches Anthropic");
  assert.equal(calls.filter((c) => c.url.endsWith("/typing")).length, 1, "over-cap mentions don't trigger typing");
  assert.equal(calls.filter((c) => c.url.includes("before=")).length, 1, "over-cap mentions don't fetch context");

  const sent = calls.filter((c) => c.url.endsWith("/channels/c1/messages") && c.method === "POST");
  assert.equal(sent.length, 2, "one answer plus one notice for the repeated over-cap mentions");
  assert.equal(sent[0].body.content, "Here you go.");
  assert.match(sent[1].body.content, /limit of 1 AI requests.*midnight UTC/);
  assert.deepEqual(sent[1].body.message_reference, { message_id: "102", fail_if_not_exists: false });
  assert.deepEqual(sent[1].body.allowed_mentions, { parse: [], replied_user: true });

  // A different user hitting the server cap gets their own one-time notice, not repeated.
  batch = [
    msg("104", `<@${BOT}> hey`, { author: { id: "u2", username: "jo" }, mentions: [{ id: BOT }] }),
    msg("105", `<@${BOT}> hello?`, { author: { id: "u2", username: "jo" }, mentions: [{ id: BOT }] }),
  ];
  await pollMentions(env);

  const sentAfter = calls.filter((c) => c.url.endsWith("/channels/c1/messages") && c.method === "POST").slice(2);
  assert.equal(sentAfter.length, 1);
  assert.match(sentAfter[0].body.content, /This server has reached today's limit of 1 AI requests.*midnight UTC/);
  assert.deepEqual(sentAfter[0].body.message_reference, { message_id: "104", fail_if_not_exists: false });
});

test("non-limit errors during @mention replies are still logged without replying", async () => {
  const db = fakeDb([{ channel_id: "c1", guild_id: "g1", last_seen_id: "100" }]);
  const calls = mock([
    ["anthropic", () => new Response("overloaded", { status: 529 })],
    ["after=100", () => [msg("101", `<@${BOT}> hi`, { mentions: [{ id: BOT }] })]],
    ["before=", () => []],
  ]);
  const errors = [];
  const realError = console.error;
  console.error = (...args) => errors.push(args);
  try {
    await pollMentions({ DB: db, DISCORD_APP_ID: BOT });
  } finally {
    console.error = realError;
  }
  assert.equal(calls.filter((c) => c.url.endsWith("/channels/c1/messages") && c.method === "POST").length, 0);
  assert.equal(errors.length, 1);
});

test("a failed over-cap notice delivery releases the daily claim so a later mention can still notify", async () => {
  const db = sqliteD1();
  db.sqlite.exec(`CREATE TABLE watched_channels (channel_id TEXT PRIMARY KEY, guild_id TEXT, last_seen_id TEXT, added_by TEXT, created_at INTEGER NOT NULL DEFAULT (unixepoch()))`);
  db.sqlite.prepare("INSERT INTO watched_channels (channel_id, guild_id, last_seen_id) VALUES ('c1', 'g1', '100')").run();
  // Pre-fill user cap so both mentions are over cap.
  db.sqlite.exec(`CREATE TABLE ai_usage (day TEXT NOT NULL, scope TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (day, scope))`);
  db.sqlite.prepare("INSERT INTO ai_usage (day, scope, count) VALUES (?, 'user:u1', 1)").run(new Date().toISOString().slice(0, 10));

  let failPost = true;
  let batch = [msg("101", `<@${BOT}> first`, { mentions: [{ id: BOT }] })];
  const calls = mock([
    ["messages?limit=50&after=", () => batch],
    ["/channels/c1/messages", (_u, init) => {
      if (init.method === "POST" && failPost) return new Response("Forbidden", { status: 403 });
      return Response.json({ id: "sent" });
    }],
  ]);

  const env = { DB: db, DISCORD_APP_ID: BOT, AI_DAILY_LIMIT_PER_USER: "1" };
  const realError = console.error;
  console.error = () => {};
  try {
    await pollMentions(env);
    failPost = false;
    batch = [msg("102", `<@${BOT}> second`, { mentions: [{ id: BOT }] })];
    await pollMentions(env);
  } finally {
    console.error = realError;
  }

  const posts = calls.filter((c) => c.url.endsWith("/channels/c1/messages") && c.method === "POST");
  assert.equal(posts.length, 2, "retried notice on the second mention after the first send failed");
  assert.deepEqual(posts[1].body.message_reference, { message_id: "102", fail_if_not_exists: false });
});
