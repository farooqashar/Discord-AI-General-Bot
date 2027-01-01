import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { BACKFILL_BUDGET_SHARE, backfillQuoteBook, detectQuote, ensureQuoteTables, extractQuotes, formatQuote, quotes, syncDueQuoteBooks, syncQuoteBook } from "../src/commands/quotes.js";
import { finishLogin, safeNext, startLogin } from "../src/web/auth.js";
import { dailyIndex, escapeHtml, handleWeb, highlight, renderQuoteBook } from "../src/web/quotes-site.js";
import { sqliteD1 } from "./fake-d1.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const READ = String((1n << 10n) | (1n << 16n));
const MANAGE = String((1n << 4n) | (1n << 10n) | (1n << 16n));

function mock(handlers) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    url = String(url);
    calls.push({ url, method: init.method ?? "GET", body: init.body, headers: init.headers });
    for (const [match, respond] of handlers) {
      if (url.includes(match)) {
        const out = await respond(url, init);
        return out instanceof Response ? out : Response.json(out);
      }
    }
    return Response.json({ id: "sent" });
  };
  return calls;
}

/** A tiny in-memory D1 that understands the Quote Book's queries. */
function fakeDb() {
  const books = new Map();
  const quotesT = new Map();
  const sessions = new Map();
  const checks = new Map();
  let queries = 0;
  let batches = 0;
  const exec = (sql, args) => {
    if (sql.startsWith("CREATE") || sql.startsWith("ALTER") || sql.startsWith("DELETE FROM web_sessions WHERE expires_at") || sql.includes("NOT IN")) return {};
    if (sql.startsWith("INSERT INTO quote_books")) {
      const [guild_id, guild_name, channel_id, last_message_id] = args;
      books.set(guild_id, { guild_id, guild_name, channel_id, last_message_id, backfill_attempted_at: null, backfill_tries: 0, sync_tries: 0 });
    } else if (sql.startsWith("UPDATE quote_books SET last_message_id")) {
      const b = books.get(args.at(-1));
      b.last_message_id = args[0];
      if (sql.includes("sync_tries")) b.sync_tries = args[1];
    } else if (sql.startsWith("UPDATE quote_books SET backfill_before")) {
      const b = books.get(args.at(-1));
      b.backfill_before = args[0];
      if (sql.includes("backfill_tries")) b.backfill_tries = args[1];
    } else if (sql.startsWith("UPDATE quote_books SET backfill_attempted_at")) {
      books.get(args[1]).backfill_attempted_at = args[0];
    } else if (sql.startsWith("INSERT OR IGNORE INTO quotes")) {
      const [message_id, guild_id, channel_id, text, speaker, speaker_id, poster_id, poster_name, posted_at, stars, reactions, pinned] = args;
      if (!quotesT.has(message_id)) {
        quotesT.set(message_id, { message_id, guild_id, channel_id, text, speaker, speaker_id, poster_id, poster_name, posted_at, stars, reactions, pinned });
      }
    } else if (sql.startsWith("UPDATE quotes SET text")) {
      const q = quotesT.get(args[3]);
      if (q && (q.speaker == null || q.speaker.startsWith("<@") || /<@/.test(q.text))) Object.assign(q, { text: args[0], speaker: args[1], speaker_id: args[2] });
    } else if (sql.startsWith("UPDATE quotes SET speaker")) {
      const rows = [...quotesT.values()].filter((q) => q.guild_id === args[0]);
      const raw = (r) => r.speaker_id && [`<@${r.speaker_id}>`, `<@!${r.speaker_id}>`].includes(r.speaker);
      const name = (q) => rows.find((r) => r.speaker_id === q.speaker_id && r.speaker && !raw(r))?.speaker;
      for (const q of rows.filter((r) => r.speaker_id && (r.speaker == null || raw(r)))) {
        if (sql.startsWith("UPDATE quotes SET speaker = NULL")) q.speaker = raw(q) ? null : q.speaker;
        else if (name(q)) q.speaker = name(q);
      }
    } else if (sql.startsWith("UPDATE quotes SET stars")) {
      Object.assign(quotesT.get(args[3]), { stars: args[0], reactions: args[1], pinned: args[2] });
    } else if (sql.startsWith("INSERT INTO web_sessions")) {
      const [token, user_id, username, guild_ids, expires_at] = args;
      sessions.set(token, { token, user_id, username, guild_ids, expires_at });
    } else if (sql.startsWith("UPDATE web_sessions SET guild_ids")) {
      const session = sessions.get(args[0]);
      session.guild_ids = JSON.stringify(JSON.parse(session.guild_ids).filter((id) => id !== args[1]));
    } else if (sql.startsWith("INSERT OR REPLACE INTO web_session_checks")) {
      checks.set(`${args[0]}/${args[1]}`, { verified_at: args[2], failed_at: null });
    } else if (sql.startsWith("INSERT INTO web_session_checks")) {
      const key = `${args[0]}/${args[1]}`;
      checks.set(key, { verified_at: 0, ...checks.get(key), failed_at: args[2] });
    } else if (sql.startsWith("DELETE FROM web_session_checks WHERE token = ? AND")) {
      checks.delete(`${args[0]}/${args[1]}`);
    } else if (sql.startsWith("DELETE FROM web_session_checks WHERE token = ?")) {
      for (const key of checks.keys()) if (key.startsWith(`${args[0]}/`)) checks.delete(key);
    } else if (sql.startsWith("DELETE FROM web_sessions WHERE token")) sessions.delete(args[0]);
    else if (sql.startsWith("DELETE FROM quote_books")) books.delete(args[0]);
    return { meta: { changes: 1 } };
  };
  const stmt = (sql, args = []) => ({
    _run: () => exec(sql, args),
    async run() {
      queries++;
      return exec(sql, args);
    },
    async all() {
      queries++;
      if (sql.startsWith("SELECT message_id, stars")) return { results: args.map((id) => quotesT.get(id)).filter(Boolean) };
      if (sql.includes("FROM quote_books")) return { results: [...books.values()] };
      if (sql.includes("COUNT(*) AS n FROM quotes") && !sql.includes("GROUP BY")) return { results: [{ n: [...quotesT.values()].filter((q) => q.guild_id === args[0]).length }] };
      if (sql.includes("GROUP BY")) return { results: [] };
      return { results: [...quotesT.values()].filter((q) => q.guild_id === args[0]) };
    },
    async first() {
      queries++;
      if (sql.includes("FROM web_session_checks")) return checks.get(`${args[0]}/${args[1]}`) ?? null;
      if (sql.includes("FROM web_sessions")) return sessions.get(args[0]) ?? null;
      if (sql.includes("FROM quote_books") && sql.includes("backfill_before")) {
        return (
          [...books.values()]
            .filter((b) => b.backfill_before !== args[0])
            .sort((a, b) => (a.backfill_attempted_at ?? 0) - (b.backfill_attempted_at ?? 0) || a.guild_id.localeCompare(b.guild_id))[0] ?? null
        );
      }
      if (sql.includes("FROM quote_books")) return books.get(args[0]) ?? null;
      if (sql.includes("ORDER BY posted_at LIMIT 1")) {
        const rows = [...quotesT.values()].filter((q) => q.guild_id === args[0] && q.channel_id === args[1]);
        return rows.sort((a, b) => a.posted_at - b.posted_at)[0] ?? null;
      }
      const rows = [...quotesT.values()].filter((q) => q.guild_id === args[0]);
      return rows[0] ?? null;
    },
  });
  return {
    books,
    quotes: quotesT,
    sessions,
    checks,
    get queries() { return queries; },
    get batches() { return batches; },
    resetStats() { queries = 0; batches = 0; },
    prepare: (sql) => ({ ...stmt(sql), bind: (...args) => stmt(sql, args) }),
    async batch(stmts) {
      queries++;
      batches++;
      return stmts.map((s) => s._run());
    },
  };
}

const publicChannel = (guildId = "g", channelId = "q") => [
  [`/guilds/${guildId}`, () => ({ id: guildId, name: "Server", roles: [{ id: guildId, permissions: READ }] })],
  [`/channels/${channelId}`, () => ({ id: channelId, permission_overwrites: [] })],
];

const msg = (id, content, extra = {}) => ({
  id,
  content,
  timestamp: new Date(Date.now() - Number(id) * 1000).toISOString(),
  author: { id: "u1", username: "ashar" },
  ...extra,
});

// --- detection ---

test("detects the common quote formats and ignores chatter", () => {
  assert.deepEqual(detectQuote('"I\'m not lost, the LIRR is" - Ashar'), { text: "I'm not lost, the LIRR is", speaker: "Ashar", speakerId: null });
  assert.deepEqual(
    detectQuote("“Never trust a deli without a cat” — <@42>", [{ id: "42", username: "ashar", global_name: "Ashar", member: { nick: "Ash" } }]),
    { text: "Never trust a deli without a cat", speaker: "Ash", speakerId: "42" },
  );
  assert.deepEqual(detectQuote('Sunny: "i eat around vegetables"'), { text: "i eat around vegetables", speaker: "Sunny", speakerId: null });
  assert.deepEqual(detectQuote('"just vibes"'), { text: "just vibes", speaker: null, speakerId: null });
  assert.equal(detectQuote("lol what time is it"), null);
  assert.equal(detectQuote('"quoted" and then a long story that keeps going and going and going for a while'), null);
});

test("messier quotes go to the AI; bots and slash commands are skipped", async () => {
  let prompt;
  mock([["anthropic", (_u, init) => {
    prompt = JSON.parse(init.body).messages[0].content;
    return { content: [{ type: "tool_use", name: "save_quotes", input: { quotes: [{ index: 0, text: "i only eat beige food", speaker: "Jo" }] } }] };
  }]]);
  const { found, failed } = await extractQuotes({}, [
    msg("1", '"clean one" - Ashar'),
    msg("2", "jo at dinner tonight: i only eat beige food"),
    msg("3", "bot stuff", { author: { id: "b", bot: true } }),
    msg("4", "/quotes random"),
  ]);
  assert.doesNotMatch(prompt, /clean one|bot stuff|\/quotes/);
  assert.deepEqual(found.map((f) => [f.message.id, f.quote.text, f.quote.speaker]), [
    ["1", "clean one", "Ashar"],
    ["2", "i only eat beige food", "Jo"],
  ]);
  assert.deepEqual(failed, []);
});

test("mentions become names, in the speaker and in the text", () => {
  const mentions = [{ id: "42", username: "ashar", global_name: "Ashar" }, { id: "7", username: "sunny" }];
  assert.deepEqual(detectQuote('"<@7> stole my fries, <@!42>" - <@!42>', mentions), {
    text: "@sunny stole my fries, @Ashar",
    speaker: "Ashar",
    speakerId: "42",
  });
  // Without the user in mentions, the speaker is left empty, never "<@id>".
  assert.deepEqual(detectQuote('"hi" - <@99>'), { text: "hi", speaker: null, speakerId: "99" });
});

// --- syncing ---

test("sync catches up in order when more than 100 messages are new", async () => {
  const db = fakeDb();
  db.books.set("g", { guild_id: "g", channel_id: "q", last_message_id: "1000" });
  const all = Array.from({ length: 150 }, (_, i) => msg(String(1150 - i), `"quote ${1150 - i}" - Sunny`));
  mock([
    ["after=", (url) => {
      const after = Number(new URL(url).searchParams.get("after"));
      return all.filter((m) => Number(m.id) > after).slice(-100);
    }],
    ["/channels/q/messages?limit=100", () => all.slice(0, 100)],
    ...publicChannel(),
  ]);
  await syncQuoteBook({ DB: db }, db.books.get("g"));
  assert.equal(db.books.get("g").last_message_id, "1100");
  await syncQuoteBook({ DB: db }, db.books.get("g"));
  assert.equal(db.books.get("g").last_message_id, "1150");
  assert.equal(db.quotes.size, 150);
});

test("sync saves new quotes and never pins anything", async () => {
  const db = fakeDb();
  db.books.set("g", { guild_id: "g", channel_id: "q", last_message_id: "10" });
  const calls = mock([
    ["/channels/q/messages?limit=100", () => [
      msg("12", '"brand new" - Sunny', { reactions: [{ count: 5, emoji: { name: "⭐" } }] }),
      msg("11", "just chatting", {}),
      msg("9", '"old one" - Jo'),
    ]],
    ...publicChannel(),
    ["anthropic", () => ({ content: [{ type: "tool_use", name: "save_quotes", input: { quotes: [] } }] })],
  ]);
  const out = await syncQuoteBook({ DB: db }, db.books.get("g"));
  assert.deepEqual(out, { added: 1 });
  assert.equal(db.quotes.get("12").text, "brand new");
  assert.ok(!db.quotes.has("9"), "messages from before the last sync are left alone");
  assert.equal(db.books.get("g").last_message_id, "12");
  assert.ok(!calls.some((c) => c.method === "PUT" || c.url.includes("/pins")), "no pinning");
});

test("sync saves a mentioned speaker by name, so /quotes random from: finds them", async () => {
  const db = fakeDb();
  db.books.set("g", { guild_id: "g", channel_id: "q", last_message_id: "10" });
  mock([
    ["/channels/q/messages?limit=100", () => [
      msg("11", '"I am not lost" - <@123456789012345678>', {
        mentions: [{ id: "123456789012345678", username: "ashar", global_name: "Ashar", member: { nick: "Ash" } }],
      }),
    ]],
    ...publicChannel(),
  ]);
  await syncQuoteBook({ DB: db }, db.books.get("g"));
  const saved = db.quotes.get("11");
  assert.deepEqual({ text: saved.text, speaker: saved.speaker, speaker_id: saved.speaker_id }, {
    text: "I am not lost",
    speaker: "Ash",
    speaker_id: "123456789012345678",
  });
  assert.match(formatQuote(saved), /— <@123456789012345678>,/, "Discord still shows the mention");
});

test("sync retries messages the AI couldn't check once it works again", async () => {
  const db = fakeDb();
  db.books.set("g", { guild_id: "g", channel_id: "q", last_message_id: "10" });
  let aiDown = true;
  let aiPrompt;
  mock([
    ["/channels/q/messages?limit=100", () => [
      msg("13", '"clean one" - Sunny'),
      msg("12", "Jo said she only eats beige food"),
      msg("11", "just chatting"),
    ]],
    ...publicChannel(),
    ["anthropic", (_u, init) => {
      if (aiDown) return new Response("overloaded", { status: 500 });
      aiPrompt = JSON.parse(init.body).messages[0].content;
      const index = aiPrompt.split("\n").findIndex((line) => line.includes("beige food"));
      return { content: [{ type: "tool_use", name: "save_quotes", input: { quotes: [{ index, text: "she only eats beige food", speaker: "Jo" }] } }] };
    }],
  ]);

  await syncQuoteBook({ DB: db }, db.books.get("g"));
  assert.equal(db.quotes.get("13").text, "clean one", "pattern matches are saved right away");
  assert.ok(!db.quotes.has("12"));
  assert.equal(db.books.get("g").last_message_id, "10", "the cursor stops before the messages the AI missed");

  aiDown = false;
  await syncQuoteBook({ DB: db }, db.books.get("g"));
  assert.equal(db.quotes.get("12").text, "she only eats beige food");
  assert.equal(db.quotes.size, 2);
  assert.equal(db.books.get("g").last_message_id, "13");
  assert.doesNotMatch(aiPrompt, /clean one/);
});

test("sync hands the messages back if saving fails", async () => {
  const db = fakeDb();
  db.books.set("g", { guild_id: "g", channel_id: "q", last_message_id: "10" });
  mock([["/channels/q/messages?limit=100", () => [msg("12", '"brand new" - Sunny')]], ...publicChannel()]);
  const prepare = db.prepare;
  db.prepare = (sql) => (sql.startsWith("INSERT OR IGNORE INTO quotes") ? assert.fail("D1 is down") : prepare(sql));
  await assert.rejects(syncQuoteBook({ DB: db }, db.books.get("g")), /D1 is down/);
  assert.equal(db.books.get("g").last_message_id, "10");
});

test("/quotes setup needs a public channel and imports history", async () => {
  const db = fakeDb();
  const base = { application_id: "app", token: "t", channel_id: "q", guild_id: "g", member: { user: { id: "me" }, permissions: MANAGE } };
  const setup = (channel) => ({ ...base, data: { name: "quotes", options: [{ type: 1, name: "setup", options: [{ name: "channel", value: channel }] }] } });
  const calls = mock([
    ["/guilds/g", () => ({ id: "g", name: "MIT friends", roles: [{ id: "g", permissions: READ }] })],
    ["/channels/staff/messages", () => assert.fail("never reads a private channel")],
    ["/channels/staff", () => ({ id: "staff", permission_overwrites: [{ id: "g", type: 0, allow: "0", deny: String(1n << 10n) }] })],
    ["/channels/q/messages", () => [msg("2", '"two" - Jo'), msg("1", '"one" - Sunny')]],
    ["/channels/q", () => ({ id: "q", permission_overwrites: [] })],
  ]);
  await assert.rejects(quotes(setup("staff"), { DB: db }), /needs a channel everyone in the server can see/);
  await quotes(setup("q"), { DB: db, PUBLIC_URL: "https://bot.example" });
  assert.equal(db.quotes.size, 2);
  assert.equal(db.books.get("g").guild_name, "MIT friends");
  const reply = calls.filter((c) => c.url.endsWith("/messages/@original")).at(-1);
  assert.match(JSON.parse(reply.body).content, /saved \*\*2\*\* quotes .*\nBrowse them: https:\/\/bot\.example\/quotes\/g/s);

  await assert.rejects(
    quotes({ ...setup("q"), member: { user: { id: "x" }, permissions: READ } }, { DB: db }),
    /Only people who can manage channels/,
  );

  // Private threads and threads under private parents are also rejected when channel is omitted.
  mock([
    ["/guilds/g", () => ({ id: "g", name: "MIT friends", roles: [{ id: "g", permissions: READ }] })],
    ["/channels/priv-thread/messages", () => assert.fail("never reads a private thread")],
    ["/channels/priv-thread", () => ({ id: "priv-thread", type: 12, parent_id: "q" })],
    ["/channels/staff-thread/messages", () => assert.fail("never reads a thread under a private channel")],
    ["/channels/staff-thread", () => ({ id: "staff-thread", type: 11, parent_id: "staff" })],
    ["/channels/staff", () => ({ id: "staff", permission_overwrites: [{ id: "g", type: 0, allow: "0", deny: String(1n << 10n) }] })],
  ]);
  const setupHere = (channel_id) => ({ ...base, channel_id, data: { name: "quotes", options: [{ type: 1, name: "setup", options: [] }] } });
  await assert.rejects(quotes(setupHere("priv-thread"), { DB: db }), /needs a channel everyone in the server can see/);
  await assert.rejects(quotes(setupHere("staff-thread"), { DB: db }), /needs a channel everyone in the server can see/);
});

test("formats a quote for Discord with a link and no pings", () => {
  const line = formatQuote({ guild_id: "g", channel_id: "q", message_id: "5", text: "hi", speaker: "Jo", speaker_id: null, posted_at: Date.UTC(2026, 10, 1, 15), stars: 4 });
  assert.equal(line, '💬 "hi" — Jo, Nov 1, 2026\nhttps://discord.com/channels/g/q/5');
});

test("dates a late-evening quote by the day it was posted in TIMEZONE, not UTC", () => {
  // 10:30pm Nov 21 in New York is 3:30am Nov 22 UTC.
  const q = { guild_id: "g", channel_id: "q", message_id: "5", text: "hi", speaker: "Jo", posted_at: Date.UTC(2026, 10, 22, 3, 30), stars: 0 };
  assert.match(formatQuote(q), /Jo, Nov 21, 2026\n/);
  assert.match(formatQuote(q, "America/New_York"), /Jo, Nov 21, 2026\n/);
  assert.match(formatQuote(q, "Europe/London"), /Jo, Nov 22, 2026\n/);
});

// --- sign-in and the website ---

test("only redirects back to our own Quote Book pages after sign-in", () => {
  assert.equal(safeNext("/quotes/123456789"), "/quotes/123456789");
  assert.equal(safeNext("/quotes/123456789?q=tacos"), "/quotes/123456789?q=tacos");
  assert.equal(safeNext("https://evil.example"), "/quotes");
  assert.equal(safeNext("//evil.example/quotes"), "/quotes");
  assert.equal(safeNext("/auth/logout"), "/quotes");
});

test("sign-in sends people to Discord with a state cookie", () => {
  const res = startLogin(new Request("https://bot.example/auth/login?next=/quotes/123456789"), {
    DISCORD_APP_ID: "app",
    DISCORD_CLIENT_SECRET: "secret",
  });
  assert.equal(res.status, 302);
  const to = new URL(res.headers.get("Location"));
  assert.equal(to.origin + to.pathname, "https://discord.com/oauth2/authorize");
  assert.equal(to.searchParams.get("scope"), "identify guilds");
  assert.equal(to.searchParams.get("redirect_uri"), "https://bot.example/auth/callback");
  const state = to.searchParams.get("state");
  assert.match(res.headers.get("Set-Cookie"), new RegExp(`^qb_state=${encodeURIComponent(state).replace(/[.%]/g, "\\$&")}; Path=/; HttpOnly; Secure; SameSite=Lax`));
  assert.ok(!to.searchParams.has("client_secret"), "the secret never goes to the browser");
});

test("the callback rejects a mismatched state and signs in a valid one", async () => {
  const db = fakeDb();
  const env = { DB: db, DISCORD_APP_ID: "app", DISCORD_CLIENT_SECRET: "secret" };
  const bad = await finishLogin(
    new Request("https://bot.example/auth/callback?code=c&state=aaa.x", { headers: { Cookie: "qb_state=bbb.x" } }),
    env,
  );
  assert.equal(bad.status, 400);

  const calls = mock([
    ["/oauth2/token", () => ({ access_token: "tok" })],
    ["/users/@me/guilds", () => [{ id: "123456789" }, { id: "987654321" }]],
    ["/users/@me", () => ({ id: "u1", username: "ashar", global_name: "Ashar" })],
  ]);
  const state = `abc.${encodeURIComponent("/quotes/123456789")}`;
  const res = await finishLogin(
    new Request(`https://bot.example/auth/callback?code=c&state=${encodeURIComponent(state)}`, { headers: { Cookie: `qb_state=${encodeURIComponent(state)}` } }),
    env,
  );
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("Location"), "/quotes/123456789");
  const tokenCall = calls.find((c) => c.url.endsWith("/oauth2/token"));
  assert.match(String(tokenCall.body), /client_secret=secret/);
  const [session] = [...db.sessions.values()];
  assert.equal(session.user_id, "u1");
  assert.deepEqual(JSON.parse(session.guild_ids), ["123456789", "987654321"]);
  assert.ok(!Object.values(session).includes("tok"), "Discord's access token isn't stored");
  assert.match(res.headers.get("Set-Cookie"), /qb_session=[0-9a-f]{64}; Path=\/; HttpOnly; Secure; SameSite=Lax/);
});

function signedIn(db, guildIds) {
  const token = "a".repeat(64);
  db.sessions.set(token, { token, user_id: "u1", username: "Ashar", guild_ids: JSON.stringify(guildIds), expires_at: Date.now() + 60000 });
  return { headers: { Cookie: `qb_session=${token}` } };
}

test("the site shows a sign-in page, blocks non-members, and shows members the quotes", async () => {
  const db = fakeDb();
  db.books.set("123456789", { guild_id: "123456789", guild_name: "MIT friends", channel_id: "q" });
  db.quotes.set("5", { message_id: "5", guild_id: "123456789", channel_id: "q", text: "I'm not lost, the LIRR is", speaker: "Ashar", posted_at: Date.now(), stars: 4, reactions: 4 });

  const anon = await handleWeb(new Request("https://bot.example/quotes/123456789"), { DB: db });
  const anonHtml = await anon.text();
  assert.match(anonHtml, /Sign in with Discord/);
  assert.match(anonHtml, /href="\/auth\/login\?next=%2Fquotes%2F123456789"/);
  assert.doesNotMatch(anonHtml, /LIRR/, "no quotes before signing in");

  const outsider = await handleWeb(new Request("https://bot.example/quotes/123456789", signedIn(db, ["999"])), { DB: db });
  assert.equal(outsider.status, 403);
  assert.doesNotMatch(await outsider.text(), /LIRR/);

  mock([["/guilds/123456789/members/u1", () => ({ user: { id: "u1" } })]]);
  const member = await handleWeb(new Request("https://bot.example/quotes/123456789", signedIn(db, ["123456789"])), { DB: db });
  assert.equal(member.status, 200);
  const page = await member.text();
  assert.match(page, /I&#39;m not lost, the LIRR is/);
  assert.match(page, /Quote Book <span>MIT friends<\/span>/);
  assert.match(member.headers.get("Content-Security-Policy"), /default-src 'none'/);
  assert.doesNotMatch(page, /<script/i, "no JavaScript on the page");
  assert.doesNotMatch(page, /⭐|Most starred|hall of fame/i, "no stars anywhere");
});

test("the site never shows raw <@id> mentions, even on quotes saved before they were named", async () => {
  const db = fakeDb();
  db.books.set("123456789", { guild_id: "123456789", guild_name: "MIT friends", channel_id: "q" });
  const row = (id, extra) => ({ message_id: id, guild_id: "123456789", channel_id: "q", posted_at: Date.now(), stars: 0, ...extra });
  db.quotes.set("6", row("6", { text: "<@7> stole my fries", speaker: "<@42>", speaker_id: "42" }));
  mock([["/guilds/123456789/members/u1", () => ({ user: { id: "u1" } })]]);
  const res = await handleWeb(new Request("https://bot.example/quotes/123456789", signedIn(db, ["123456789"])), { DB: db });
  const page = await res.text();
  assert.doesNotMatch(page, /&lt;@!?\d+&gt;|<@!?\d+>/);
  assert.match(page, /@someone stole my fries/);
  assert.match(page, /<a class="person" href="[^"]+" title="See only Unknown's quotes">Unknown<\/a>/);
  assert.equal(db.quotes.get("6").speaker, "<@42>", "rendering a page doesn't write to the database");
});

test("sync names old <@id> speakers from the person's other quotes, and keeps the rest recoverable", async () => {
  const db = fakeDb();
  db.books.set("g", { guild_id: "g", channel_id: "q", last_message_id: "10" });
  const row = (id, extra) => ({ message_id: id, guild_id: "g", channel_id: "q", text: "words", posted_at: 1, stars: 0, ...extra });
  db.quotes.set("5", row("5", { speaker: "Ashar", speaker_id: "42" }));
  db.quotes.set("6", row("6", { speaker: "<@42>", speaker_id: "42" }));
  db.quotes.set("7", row("7", { speaker: "<@!99>", speaker_id: "99" }));
  db.quotes.set("8", row("8", { speaker: "<@42> and Jo", speaker_id: null }));
  mock([["/channels/q/messages?limit=100", () => [msg("9", "just chatting")]], ...publicChannel()]);
  await syncQuoteBook({ DB: db }, db.books.get("g"));
  assert.equal(db.quotes.get("6").speaker, "Ashar", "takes the name the same person has on another quote");
  assert.equal(db.quotes.get("7").speaker, null, "Unknown while there's no name to use");
  assert.equal(db.quotes.get("7").speaker_id, "99");
  assert.equal(db.quotes.get("8").speaker, "<@42> and Jo", "a compound speaker isn't erased");

  // Once user 99 is named on a new quote, the old one gets the name too.
  db.books.get("g").last_message_id = "10";
  mock([["/channels/q/messages?limit=100", () => [msg("11", '"hello" - <@99>', { mentions: [{ id: "99", username: "sunny" }] })]], ...publicChannel()]);
  await syncQuoteBook({ DB: db }, db.books.get("g"));
  assert.equal(db.quotes.get("7").speaker, "sunny");
});

test("re-importing a message replaces its speaker and speaker_id together", async () => {
  const db = fakeDb();
  db.books.set("g", { guild_id: "g", channel_id: "q", last_message_id: "10" });
  db.quotes.set("11", { message_id: "11", guild_id: "g", channel_id: "q", text: "hi", speaker: "<@42>", speaker_id: "42", posted_at: 1, stars: 0 });
  mock([["/channels/q/messages?limit=100", () => [msg("11", '"hi" - <@7>', { mentions: [{ id: "7", username: "sunny" }] })]], ...publicChannel()]);
  await syncQuoteBook({ DB: db }, db.books.get("g"));
  assert.deepEqual([db.quotes.get("11").speaker, db.quotes.get("11").speaker_id], ["sunny", "7"]);
});

test("membership is re-checked with Discord every 15 minutes, and removed members lose access", async () => {
  const db = fakeDb();
  db.books.set("123456789", { guild_id: "123456789", guild_name: "MIT friends", channel_id: "q" });
  db.quotes.set("5", { message_id: "5", guild_id: "123456789", channel_id: "q", text: "I'm not lost, the LIRR is", speaker: "Ashar", posted_at: Date.now(), stars: 0 });
  const req = signedIn(db, ["123456789", "987654321"]);
  const view = () => handleWeb(new Request("https://bot.example/quotes/123456789", req), { DB: db, DISCORD_TOKEN: "bot" });
  const key = `${"a".repeat(64)}/123456789`;

  // A current member: Discord is asked once, then trusted for 15 minutes without signing in again.
  let calls = mock([["/guilds/123456789/members/u1", () => ({ user: { id: "u1" } })]]);
  assert.equal((await view()).status, 200);
  assert.equal((await view()).status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers.Authorization, "Bot bot");

  // Kicked or banned: still allowed inside the window, denied once it's stale.
  calls = mock([["/guilds/123456789/members/u1", () => Response.json({ message: "Unknown Member", code: 10007 }, { status: 404 })]]);
  assert.equal((await view()).status, 200);
  assert.equal(calls.length, 0);
  db.checks.get(key).verified_at = Date.now() - 16 * 60000;
  const removed = await view();
  assert.equal(removed.status, 403);
  const html = await removed.text();
  assert.match(html, /Members only/);
  assert.doesNotMatch(html, /LIRR/);
  assert.deepEqual(JSON.parse(db.sessions.get("a".repeat(64)).guild_ids), ["987654321"], "the server is dropped from the session");
  assert.equal(db.checks.has(key), false);
  calls = mock([]);
  assert.equal((await view()).status, 403);
  assert.equal(calls.length, 0, "no need to ask Discord again");
});

test("a failed membership re-check denies access and is logged", async () => {
  const db = fakeDb();
  db.books.set("123456789", { guild_id: "123456789", guild_name: "MIT friends", channel_id: "q" });
  db.quotes.set("5", { message_id: "5", guild_id: "123456789", channel_id: "q", text: "I'm not lost, the LIRR is", speaker: "Ashar", posted_at: Date.now(), stars: 0 });
  const req = signedIn(db, ["123456789"]);
  db.checks.set(`${"a".repeat(64)}/123456789`, { verified_at: Date.now() - 20 * 60000 });
  mock([["/guilds/123456789/members/u1", () => new Response("oops", { status: 500 })]]);
  const logged = [];
  const realError = console.error;
  console.error = (...args) => logged.push(args.join(" "));
  try {
    const res = await handleWeb(new Request("https://bot.example/quotes/123456789", req), { DB: db });
    assert.equal(res.status, 503);
    assert.doesNotMatch(await res.text(), /LIRR/);
  } finally {
    console.error = realError;
  }
  assert.match(logged.join("\n"), /membership re-check failed.*500/);
  assert.deepEqual(JSON.parse(db.sessions.get("a".repeat(64)).guild_ids), ["123456789"], "an outage doesn't sign anyone out of a server");

  // Reloading within the minute doesn't ask Discord again; after it, Discord is asked and a member gets in.
  let calls = mock([["/guilds/123456789/members/u1", () => ({ user: { id: "u1" } })]]);
  console.error = () => {};
  try {
    assert.equal((await handleWeb(new Request("https://bot.example/quotes/123456789", req), { DB: db })).status, 503);
  } finally {
    console.error = realError;
  }
  assert.equal(calls.length, 0);
  db.checks.get(`${"a".repeat(64)}/123456789`).failed_at = Date.now() - 61000;
  assert.equal((await handleWeb(new Request("https://bot.example/quotes/123456789", req), { DB: db })).status, 200);
  assert.equal(calls.length, 1);
});

test("a 404 that isn't Unknown Member, or a long rate limit, denies access without dropping the server", async () => {
  const db = fakeDb();
  db.books.set("123456789", { guild_id: "123456789", guild_name: "MIT friends", channel_id: "q" });
  db.quotes.set("5", { message_id: "5", guild_id: "123456789", channel_id: "q", text: "I'm not lost, the LIRR is", speaker: "Ashar", posted_at: Date.now(), stars: 0 });
  const req = signedIn(db, ["123456789"]);
  const key = `${"a".repeat(64)}/123456789`;
  const realError = console.error;
  console.error = () => {};
  try {
    // The bot lost access to the server: Discord says Unknown Guild, which says nothing about the visitor.
    mock([["/guilds/123456789/members/u1", () => Response.json({ message: "Unknown Guild", code: 10004 }, { status: 404 })]]);
    const res = await handleWeb(new Request("https://bot.example/quotes/123456789", req), { DB: db });
    assert.equal(res.status, 503);
    assert.doesNotMatch(await res.text(), /LIRR/);
    assert.deepEqual(JSON.parse(db.sessions.get("a".repeat(64)).guild_ids), ["123456789"]);

    // Rate limited for a minute: give up at once instead of keeping the visitor waiting.
    db.checks.delete(key);
    const calls = mock([["/guilds/123456789/members/u1", () => Response.json({ retry_after: 60 }, { status: 429 })]]);
    const started = Date.now();
    assert.equal((await handleWeb(new Request("https://bot.example/quotes/123456789", req), { DB: db })).status, 503);
    assert.ok(Date.now() - started < 1000);
    assert.equal(calls.length, 1);
  } finally {
    console.error = realError;
  }
  assert.deepEqual(JSON.parse(db.sessions.get("a".repeat(64)).guild_ids), ["123456789"]);
});

test("everything shown on the page is escaped", async () => {
  assert.equal(escapeHtml(`<img src=x onerror="alert(1)">'&`), "&lt;img src=x onerror=&quot;alert(1)&quot;&gt;&#39;&amp;");
  const db = fakeDb();
  db.books.set("123456789", { guild_id: "123456789", guild_name: "<b>srv</b>", channel_id: "q" });
  db.quotes.set("5", { message_id: "5", guild_id: "123456789", channel_id: "q", text: "<script>alert(1)</script>", speaker: '"><img src=x>', posted_at: Date.now(), stars: 0 });
  mock([]);
  const res = await handleWeb(new Request('https://bot.example/quotes/123456789?q="><script>', signedIn(db, ["123456789"])), { DB: db });
  const page = await res.text();
  assert.doesNotMatch(page, /<script|<img src=x|<b>srv/);
});

test("the site dates quotes and rolls the quote of the day over in TIMEZONE", async () => {
  const db = fakeDb();
  db.books.set("123456789", { guild_id: "123456789", guild_name: "MIT friends", channel_id: "q" });
  // 10:30pm Nov 21 in Los Angeles is Nov 22 in New York and UTC.
  db.quotes.set("5", { message_id: "5", guild_id: "123456789", channel_id: "q", text: "late one", speaker: "Jo", posted_at: Date.UTC(2026, 10, 22, 6, 30), stars: 0 });
  mock([]);
  const render = async (env) => (await handleWeb(new Request("https://bot.example/quotes/123456789", signedIn(db, ["123456789"])), env)).text();
  assert.match(await render({ DB: db, TIMEZONE: "America/Los_Angeles" }), /<span>Nov 21, 2026<\/span>/);
  assert.match(await render({ DB: db }), /<span>Nov 22, 2026<\/span>/);

  // 2am UTC Nov 22 is still Nov 21 in New York, so it picks the same quote as earlier that evening there.
  const lateNy = new Date(Date.UTC(2026, 10, 22, 2));
  const eveningNy = new Date(Date.UTC(2026, 10, 21, 23));
  const nextDayNy = new Date(Date.UTC(2026, 10, 22, 15));
  assert.equal(dailyIndex(1000, "America/New_York", lateNy), dailyIndex(1000, "America/New_York", eveningNy));
  assert.equal(dailyIndex(1000, "UTC", lateNy), dailyIndex(1000, "UTC", nextDayNy));
  assert.notEqual(dailyIndex(1000, "America/New_York", lateNy), dailyIndex(1000, "America/New_York", nextDayNy));
});

test("search words are highlighted safely", () => {
  assert.equal(highlight("I'm not LOST, lost", "lost"), "I&#39;m not <mark>LOST</mark>, <mark>lost</mark>");
  assert.equal(highlight("<b>hi</b>", "b"), "&lt;<mark>b</mark>&gt;hi&lt;/<mark>b</mark>&gt;");
  assert.equal(highlight("<script>", "<script>"), "<mark>&lt;script&gt;</mark>");
  assert.equal(highlight("plain", ""), "plain");
});

test("the page labels its controls and shows how to clear filters", async () => {
  const db = fakeDb();
  db.books.set("123456789", { guild_id: "123456789", guild_name: "MIT friends", channel_id: "q" });
  db.quotes.set("5", { message_id: "5", guild_id: "123456789", channel_id: "q", text: "I'm not lost, the LIRR is", speaker: "Ashar", posted_at: Date.now() });
  mock([["/guilds/123456789/members/u1", () => ({ user: { id: "u1" } })]]);
  const res = await handleWeb(new Request("https://bot.example/quotes/123456789", signedIn(db, ["123456789"])), { DB: db });
  const page = await res.text();
  assert.match(page, /Who said it/);
  assert.match(page, /<label class="label" for="q">Search/);
  assert.match(page, /Quote of the day/);
  assert.match(page, /All 1 quote, newest first/);
  assert.match(page, /href="https:\/\/discord\.com\/channels\/123456789\/q">the quotes channel/);

  const filtered = await (await handleWeb(new Request("https://bot.example/quotes/123456789?q=lost&by=Ashar", signedIn(db, ["123456789"])), { DB: db })).text();
  assert.doesNotMatch(filtered, /Quote of the day/, "results come first while filtering");
  assert.match(filtered, /from <strong>Ashar<\/strong> matching “<strong>lost<\/strong>”/);
  assert.match(filtered, />Clear filters</);
  assert.match(filtered, /<mark>lost<\/mark>/);
});

test("long unbroken words in quotes wrap instead of widening the page", async () => {
  const db = fakeDb();
  db.quotes.set("5", { message_id: "5", guild_id: "1", channel_id: "q", text: "HAHAHAHAHAHAHAHAHAHAHAHAHAHAHA I can't breathe", speaker: "Mo", posted_at: Date.now() });
  const page = await (await renderQuoteBook({ DB: db }, { guild_id: "1" }, {}, new URLSearchParams())).text();
  for (const rule of [".today blockquote p", ".wall blockquote p"]) {
    const start = page.indexOf(`${rule} {`);
    assert.ok(start !== -1, `${rule} is styled`);
    assert.match(page.slice(start, page.indexOf("}", start)), /overflow-wrap: anywhere/, `${rule} wraps long words`);
  }
});

// node:sqlite runs the search's real SQL (Node 22.5+); the fake D1 above doesn't evaluate LIKE.
const sqlite = await import("node:sqlite").catch(() => null);

test("search matches %, _ and \\ literally, not as LIKE wildcards", { skip: !sqlite && "needs node:sqlite (Node 22.5+)" }, async () => {
  const db = new sqlite.DatabaseSync(":memory:");
  db.exec("CREATE TABLE quotes (message_id TEXT PRIMARY KEY, guild_id TEXT, channel_id TEXT, text TEXT, speaker TEXT, posted_at INTEGER)");
  const add = db.prepare("INSERT INTO quotes VALUES (?, '1', 'q', ?, ?, ?)");
  [
    ["1", "50% off bagels", "Jo"],
    ["2", "I ate 500 bagels", "Sam"],
    ["3", "snake_case forever", "Ashar"],
    ["4", "snakescase is not a thing", "Ashar"],
    ["5", "saved it to C:\\temp", "Lee"],
    ["6", "nothing special", "Under_score"],
  ].forEach(([id, text, speaker], i) => add.run(id, text, speaker, i));
  const d1 = {
    prepare(sql) {
      const stmt = (args) => ({
        bind: (...a) => stmt(a),
        all: async () => ({ results: db.prepare(sql).all(...args) }),
        first: async () => db.prepare(sql).get(...args) ?? null,
      });
      return stmt([]);
    },
  };
  const search = async (q) => {
    const page = await (await renderQuoteBook({ DB: d1 }, { guild_id: "1" }, {}, new URLSearchParams({ q }))).text();
    return [...page.matchAll(/<blockquote><p>“(.*?)”/g)].map((m) => m[1].replace(/<\/?mark>/g, "")).sort();
  };
  assert.deepEqual(await search("50%"), ["50% off bagels"]);
  assert.deepEqual(await search("%"), ["50% off bagels"]);
  assert.deepEqual(await search("_"), ["nothing special", "snake_case forever"]);
  assert.deepEqual(await search("snake_case"), ["snake_case forever"]);
  assert.deepEqual(await search("\\"), ["saved it to C:\\temp"]);
  assert.deepEqual(await search("bagels"), ["50% off bagels", "I ate 500 bagels"]);
  assert.match(await (await renderQuoteBook({ DB: d1 }, { guild_id: "1" }, {}, new URLSearchParams({ q: "50%" }))).text(), /<mark>50%<\/mark>/);
});

// --- importing the whole history ---

/** A fake quotes channel of `n` messages (ids 1..n), served newest first like Discord, honoring limit/before. */
function channelOf(n) {
  const all = Array.from({ length: n }, (_, i) => msg(String(i + 1), `"quote ${i + 1}" - Sunny`)).reverse();
  return (url) => {
    const u = new URL(url);
    const limit = Number(u.searchParams.get("limit"));
    const before = u.searchParams.get("before");
    return all.filter((m) => !before || BigInt(m.id) < BigInt(before)).slice(0, limit);
  };
}
const noAi = ["anthropic", () => ({ content: [{ type: "tool_use", name: "save_quotes", input: { quotes: [] } }] })];

test("setup on a big channel imports the newest 500 and keeps going back in later runs until it reaches the start", async () => {
  const db = fakeDb();
  const base = { application_id: "app", token: "t", channel_id: "q", guild_id: "g", member: { user: { id: "me" }, permissions: MANAGE } };
  const calls = mock([
    ["/guilds/g", () => ({ id: "g", name: "MIT friends", roles: [{ id: "g", permissions: READ }] })],
    ["/channels/q/messages", channelOf(1150)],
    ["/channels/q", () => ({ id: "q", permission_overwrites: [] })],
    noAi,
  ]);
  await quotes({ ...base, data: { name: "quotes", options: [{ type: 1, name: "setup", options: [] }] } }, { DB: db });
  assert.equal(db.quotes.size, 500);
  assert.equal(db.books.get("g").backfill_before, "651", "remembers the oldest message read");
  const reply = calls.filter((c) => c.url.endsWith("/messages/@original")).at(-1);
  assert.match(JSON.parse(reply.body).content, /Older quotes are importing in the background/);

  for (let i = 0; i < 3; i++) await syncDueQuoteBooks({ DB: db });
  assert.equal(db.quotes.size, 1100, "200 older messages per run");
  await syncDueQuoteBooks({ DB: db });
  assert.equal(db.quotes.size, 1150, "reached the very first message");
  assert.ok(db.quotes.has("1"));
  assert.equal(db.books.get("g").backfill_before, "done");

  const reads = calls.length;
  await syncDueQuoteBooks({ DB: db });
  assert.ok(!calls.slice(reads).some((c) => c.url.includes("before=")), "stops once it's done");
});

test("a small channel is fully imported at setup", async () => {
  const db = fakeDb();
  const base = { application_id: "app", token: "t", channel_id: "q", guild_id: "g", member: { user: { id: "me" }, permissions: MANAGE } };
  const calls = mock([
    ["/guilds/g", () => ({ id: "g", name: "x", roles: [{ id: "g", permissions: READ }] })],
    ["/channels/q/messages", channelOf(30)],
    ["/channels/q", () => ({ id: "q", permission_overwrites: [] })],
    noAi,
  ]);
  await quotes({ ...base, data: { name: "quotes", options: [{ type: 1, name: "setup", options: [] }] } }, { DB: db });
  assert.equal(db.books.get("g").backfill_before, "done");
  assert.doesNotMatch(JSON.parse(calls.filter((c) => c.url.endsWith("/messages/@original")).at(-1).body).content, /background/);
});

test("a Quote Book set up before this starts importing from its oldest saved quote", async () => {
  const db = fakeDb();
  db.books.set("g", { guild_id: "g", channel_id: "q", last_message_id: "300" });
  for (const id of ["250", "120", "200"]) {
    db.quotes.set(id, { message_id: id, guild_id: "g", channel_id: "q", text: "x", posted_at: Number(id) });
  }
  const calls = mock([["/channels/q/messages", channelOf(300)], ...publicChannel(), noAi]);
  await backfillQuoteBook({ DB: db }, db.books.get("g"));
  const msgCall = calls.find((c) => c.url.includes("/channels/q/messages"));
  assert.ok(msgCall.url.includes("before=120"), "picks up where the old 500-message import stopped");
  assert.ok(db.quotes.has("1") && db.quotes.has("119"));
  assert.equal(db.books.get("g").backfill_before, "done");
});

test("if the AI check fails, the history import redoes that slice next time", async () => {
  const db = fakeDb();
  db.books.set("g", { guild_id: "g", channel_id: "q", backfill_before: "500" });
  const chatter = (url) => channelOf(499)(url).map((m) => ({ ...m, content: "just chatting" }));
  mock([["/channels/q/messages", chatter], ...publicChannel(), ["anthropic", () => new Response("overloaded", { status: 529 })]]);
  await backfillQuoteBook({ DB: db }, db.books.get("g"));
  assert.equal(db.books.get("g").backfill_before, "500", "cursor didn't move");
});

test("backfill batches D1 writes so a quote-rich slice stays well under Cloudflare Free's 50-query limit", async () => {
  const db = fakeDb();
  db.books.set("g", { guild_id: "g", channel_id: "q", backfill_before: "500" });
  const mentionChannel = (url) =>
    channelOf(499)(url).map((m) => ({
      ...m,
      content: `"quote ${m.id}" - <@42>`,
      mentions: [{ id: "42", username: "sunny" }],
    }));
  mock([["/channels/q/messages", mentionChannel], ...publicChannel(), noAi]);
  db.resetStats();
  await backfillQuoteBook({ DB: db }, db.books.get("g"));
  assert.equal(db.quotes.size, 200);
  assert.ok(db.batches >= 2 && db.batches <= 4, `expected 2-4 batches for 400 statements, got ${db.batches}`);
  assert.ok(db.queries < 15, `expected well under 50 D1 queries, got ${db.queries}`);
});

test("a deleted channel returning 404 rotates and does not block other servers' history imports", async () => {
  const db = fakeDb();
  db.books.set("a", { guild_id: "a", channel_id: "gone", last_message_id: "100", backfill_before: "100" });
  db.books.set("b", { guild_id: "b", channel_id: "ok", last_message_id: "300", backfill_before: "300" });
  mock([
    ["/channels/gone", () => new Response("Unknown Channel", { status: 404 })],
    ["/guilds/a", () => ({ id: "a", name: "Gone", roles: [{ id: "a", permissions: READ }] })],
    ["/channels/ok/messages", channelOf(299)],
    ...publicChannel("b", "ok"),
    noAi,
  ]);
  const realError = console.error;
  const realWarn = console.warn;
  console.error = () => {};
  console.warn = () => {};
  try {
    // Run 1 tries "a" (404), Run 2 rotates to "b" (200 msgs), Run 3 tries "a" (404), Run 4 finishes "b".
    for (let i = 0; i < 4; i++) await syncDueQuoteBooks({ DB: db }, { limit: 0 });
  } finally {
    console.error = realError;
    console.warn = realWarn;
  }
  assert.equal(db.books.get("b").backfill_before, "done");
  assert.equal(db.quotes.size, 299);
});

test("first backfill retry with NULL cursor does not skip failed AI messages newer than saved pattern matches", async () => {
  // Case A: pre-existing book with an oldest saved quote (300), NULL backfill_before.
  const db = fakeDb();
  db.books.set("g", { guild_id: "g", channel_id: "q", last_message_id: "300" });
  db.quotes.set("300", { message_id: "300", guild_id: "g", channel_id: "q", text: "existing", posted_at: 300 });
  let aiDown = true;
  const slice = [
    msg("290", "Jo said she only eats beige food", { timestamp: new Date(290).toISOString() }),
    msg("280", '"clean match" - Sunny', { timestamp: new Date(280).toISOString() }),
  ];
  mock([
    ["/channels/q/messages", (url) => {
      const before = new URL(url).searchParams.get("before");
      return slice.filter((m) => !before || BigInt(m.id) < BigInt(before));
    }],
    ...publicChannel(),
    ["anthropic", (_u, init) => {
      if (aiDown) return new Response("overloaded", { status: 529 });
      const lines = JSON.parse(init.body).messages[0].content.split("\n");
      const index = lines.findIndex((l) => l.includes("beige food"));
      return { content: [{ type: "tool_use", name: "save_quotes", input: { quotes: index >= 0 ? [{ index, text: "she only eats beige food", speaker: "Jo" }] : [] } }] };
    }],
  ]);

  await backfillQuoteBook({ DB: db }, db.books.get("g"));
  assert.equal(db.quotes.get("280")?.text, "clean match", "pattern match saved");
  assert.ok(!db.quotes.has("290"), "AI quote not saved yet");
  assert.equal(db.books.get("g").backfill_before, "300", "initial boundary locked before saving 280");

  aiDown = false;
  await backfillQuoteBook({ DB: db }, db.books.get("g"));
  assert.equal(db.quotes.get("290")?.text, "she only eats beige food", "retry still covers 290");
  assert.equal(db.books.get("g").backfill_before, "done");

  // Case B: pre-existing book with NO saved quotes yet and NULL backfill_before.
  const dbEmpty = fakeDb();
  dbEmpty.books.set("g", { guild_id: "g", channel_id: "q", last_message_id: null });
  aiDown = true;
  await backfillQuoteBook({ DB: dbEmpty }, dbEmpty.books.get("g"));
  assert.equal(dbEmpty.quotes.get("280")?.text, "clean match");
  assert.ok(!dbEmpty.quotes.has("290"));
  assert.equal(dbEmpty.books.get("g").backfill_before, "291", "initial boundary locked above newest message");

  aiDown = false;
  await backfillQuoteBook({ DB: dbEmpty }, dbEmpty.books.get("g"));
  assert.equal(dbEmpty.quotes.get("290")?.text, "she only eats beige food");
  assert.equal(dbEmpty.books.get("g").backfill_before, "done");
});

test("sync and backfill skip a channel that has become private without reading its messages", async () => {
  const db = fakeDb();
  db.books.set("g", { guild_id: "g", channel_id: "priv", last_message_id: "100", backfill_before: "100" });
  mock([
    ["/guilds/g", () => ({ id: "g", name: "Server", roles: [{ id: "g", permissions: READ }] })],
    ["/channels/priv/messages", () => assert.fail("must not read messages from a private channel")],
    ["/channels/priv", () => ({ id: "priv", permission_overwrites: [{ id: "g", type: 0, allow: "0", deny: String(1n << 10n) }] })],
  ]);
  const realWarn = console.warn;
  console.warn = () => {};
  try {
    assert.deepEqual(await syncQuoteBook({ DB: db }, db.books.get("g")), { added: 0 });
    assert.equal(await backfillQuoteBook({ DB: db }, db.books.get("g")), 0);
  } finally {
    console.warn = realWarn;
  }
  assert.equal(db.quotes.size, 0);
  assert.equal(db.books.get("g").backfill_before, "100");
});

test("real SQLite executes the backfill rotation query and batched writes cleanly", { skip: !sqlite && "needs node:sqlite (Node 22.5+)" }, async () => {
  const raw = new sqlite.DatabaseSync(":memory:");
  const d1 = {
    prepare(sql) {
      const bind = (args) => ({
        _sql: sql,
        _args: args,
        bind: (...a) => bind(a),
        run: async () => ({ meta: { changes: raw.prepare(sql).run(...args).changes } }),
        all: async () => ({ results: raw.prepare(sql).all(...args) }),
        first: async () => raw.prepare(sql).get(...args) ?? null,
      });
      return bind([]);
    },
    async batch(stmts) {
      return stmts.map((s) => ({ meta: { changes: raw.prepare(s._sql).run(...s._args).changes } }));
    },
  };
  await syncDueQuoteBooks({ DB: d1 }, { limit: 0 });
  raw.prepare("INSERT INTO quote_books (guild_id, channel_id, backfill_before) VALUES ('a', 'gone', '100'), ('b', 'ok', '10')").run();
  mock([
    ["/channels/gone", () => new Response("Unknown Channel", { status: 404 })],
    ["/guilds/a", () => ({ id: "a", name: "A", roles: [{ id: "a", permissions: READ }] })],
    ["/channels/ok/messages", channelOf(9)],
    ...publicChannel("b", "ok"),
    noAi,
  ]);
  const realError = console.error;
  console.error = () => {};
  try {
    await syncDueQuoteBooks({ DB: d1 }, { limit: 0 });
    await syncDueQuoteBooks({ DB: d1 }, { limit: 0 });
  } finally {
    console.error = realError;
  }
  assert.equal(raw.prepare("SELECT backfill_before FROM quote_books WHERE guild_id = 'b'").get().backfill_before, "done");
  assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM quotes WHERE guild_id = 'b'").get().n, 9);
});

test("background Quote Book sync and backfill charge the owning server's daily AI cap", async () => {
  const db = sqliteD1();
  await ensureQuoteTables({ DB: db });
  db.sqlite.prepare("INSERT INTO quote_books (guild_id, channel_id, last_message_id, backfill_before) VALUES ('g1', 'q1', '10', '500')").run();

  let aiCalls = 0;
  mock([
    ["/channels/q1/messages?limit=100", (url) => {
      if (url.includes("before=")) return [msg("450", "jo said something funny")];
      return [msg("11", "sunny said something funny")];
    }],
    ...publicChannel("g1", "q1"),
    ["anthropic", () => {
      aiCalls++;
      return { content: [{ type: "tool_use", name: "save_quotes", input: { quotes: [] } }] };
    }],
  ]);

  const env = { DB: db, AI_DAILY_LIMIT_PER_SERVER: "1", AI_DAILY_LIMIT_TOTAL: "100" };
  const book = () => db.sqlite.prepare("SELECT * FROM quote_books WHERE guild_id = 'g1'").get();

  await syncQuoteBook(env, book());
  assert.equal(aiCalls, 1);
  const afterSync = Object.fromEntries(db.sqlite.prepare("SELECT scope, count FROM ai_usage").all().map((r) => [r.scope, r.count]));
  assert.equal(afterSync["guild:g1"], 1, "sync charges guild:g1");
  assert.equal(afterSync.total, 1);

  // Server cap (1) is now full, so backfill stops without making an Anthropic call or counting a try.
  await backfillQuoteBook(env, book());
  assert.equal(aiCalls, 1, "backfill stopped at server cap");
  assert.equal(book().backfill_before, "500", "cursor stayed in place");
  assert.equal(book().backfill_tries, 0, "AiLimitError does not count as a retry");
});

test("backfill is capped at BACKFILL_BUDGET_SHARE of AI_DAILY_LIMIT_TOTAL and stops the slice early", async () => {
  const db = sqliteD1();
  await ensureQuoteTables({ DB: db });
  db.sqlite.prepare("INSERT INTO quote_books (guild_id, channel_id, backfill_before) VALUES ('g1', 'q1', '500')").run();

  // 200 chatty messages = 5 AI batches of 40. With total=10 and share=0.25, backfill gets floor(2.5) = 2 calls/day.
  const chatter = (url) => channelOf(499)(url).map((m) => ({ ...m, content: "just chatting" }));
  let aiCalls = 0;
  mock([
    ["/channels/q1/messages", chatter],
    ...publicChannel("g1", "q1"),
    ["anthropic", () => {
      aiCalls++;
      return { content: [{ type: "tool_use", name: "save_quotes", input: { quotes: [] } }] };
    }],
  ]);

  const env = { DB: db, AI_DAILY_LIMIT_PER_SERVER: "100", AI_DAILY_LIMIT_TOTAL: "10" };
  const expectedCap = Math.floor(10 * BACKFILL_BUDGET_SHARE);
  const book = () => db.sqlite.prepare("SELECT * FROM quote_books WHERE guild_id = 'g1'").get();

  await backfillQuoteBook(env, book());
  assert.equal(aiCalls, expectedCap, "stops after backfill's share of the daily total");
  assert.equal(book().backfill_before, "420", "cursor advances past the 80 messages in the 2 completed batches");
  assert.equal(book().backfill_tries, 0, "hitting the budget does not consume retry attempts");

  const counts = Object.fromEntries(db.sqlite.prepare("SELECT scope, count FROM ai_usage").all().map((r) => [r.scope, r.count]));
  assert.equal(counts.quotes_backfill, expectedCap);
  assert.equal(counts["guild:g1"], expectedCap);
  assert.equal(counts.total, expectedCap);

  // A second run on the same day makes 0 additional Anthropic calls and leaves cursor and tries unchanged.
  await backfillQuoteBook(env, book());
  assert.equal(aiCalls, expectedCap);
  assert.equal(book().backfill_before, "420");
  assert.equal(book().backfill_tries, 0);

  // After a daily reset, the next run resumes from 420 instead of rechecking 499..420.
  db.sqlite.prepare("DELETE FROM ai_usage").run();
  await backfillQuoteBook(env, book());
  assert.equal(aiCalls, expectedCap * 2);
  assert.equal(book().backfill_before, "340", "advances another 80 messages past 419..340");
});

test("sync advances past completed AI batches when hitting the server cap mid-page", async () => {
  const db = sqliteD1();
  await ensureQuoteTables({ DB: db });
  db.sqlite.prepare("INSERT INTO quote_books (guild_id, channel_id, last_message_id) VALUES ('g1', 'q1', '0')").run();

  // 80 chatty messages (newest-first, IDs 80..1) = 2 AI batches of 40. Server cap = 1.
  const page = Array.from({ length: 80 }, (_, i) => msg(String(80 - i), "just chatting"));
  let aiCalls = 0;
  mock([
    ["/channels/q1/messages?limit=100", () => page],
    ...publicChannel("g1", "q1"),
    ["anthropic", () => {
      aiCalls++;
      return { content: [{ type: "tool_use", name: "save_quotes", input: { quotes: [] } }] };
    }],
  ]);

  const env = { DB: db, AI_DAILY_LIMIT_PER_SERVER: "1", AI_DAILY_LIMIT_TOTAL: "100" };
  const book = () => db.sqlite.prepare("SELECT * FROM quote_books WHERE guild_id = 'g1'").get();

  await syncQuoteBook(env, book());
  assert.equal(aiCalls, 1);
  assert.equal(book().last_message_id, "40", "advanced past the oldest 40 messages (1..40)");
  assert.equal(book().sync_tries, 0);

  // Next day: completes the remaining 40 messages (41..80) without rechecking 1..40.
  db.sqlite.prepare("DELETE FROM ai_usage").run();
  await syncQuoteBook(env, book());
  assert.equal(aiCalls, 2);
  assert.equal(book().last_message_id, "80");
});

test("backfill skips a slice after 3 AI failures, keeps pattern matches, and advances the cursor", async () => {
  const db = sqliteD1();
  await ensureQuoteTables({ DB: db });
  db.sqlite.prepare("INSERT INTO quote_books (guild_id, channel_id, backfill_before) VALUES ('g1', 'q1', '500')").run();

  const slice = [
    msg("499", '"clean quote" - Sunny'),
    msg("498", "messy message that always fails AI"),
  ];
  mock([
    ["/channels/q1/messages", () => slice],
    ...publicChannel("g1", "q1"),
    ["anthropic", () => new Response("overloaded", { status: 529 })],
  ]);

  const env = { DB: db };
  const book = () => db.sqlite.prepare("SELECT * FROM quote_books WHERE guild_id = 'g1'").get();
  const realWarn = console.warn;
  console.warn = () => {};
  try {
    await backfillQuoteBook(env, book());
    assert.equal(book().backfill_before, "500");
    assert.equal(book().backfill_tries, 1);

    await backfillQuoteBook(env, book());
    assert.equal(book().backfill_before, "500");
    assert.equal(book().backfill_tries, 2);

    await backfillQuoteBook(env, book());
    assert.equal(book().backfill_before, "done", "3rd failure skips the failing batch and advances the cursor");
    assert.equal(book().backfill_tries, 0, "tries reset after advancing");
  } finally {
    console.warn = realWarn;
  }
  assert.equal(db.sqlite.prepare("SELECT text FROM quotes WHERE message_id = '499'").get()?.text, "clean quote");
});

test("sync skips a failing batch after 3 AI failures, keeps pattern matches, and advances the cursor", async () => {
  const db = sqliteD1();
  await ensureQuoteTables({ DB: db });
  db.sqlite.prepare("INSERT INTO quote_books (guild_id, channel_id, last_message_id) VALUES ('g1', 'q1', '10')").run();

  const recent = [
    msg("13", '"clean one" - Sunny'),
    msg("12", "messy message that always fails AI"),
    msg("11", '"another clean" - Jo'),
  ];
  mock([
    ["/channels/q1/messages?limit=100", () => recent],
    ...publicChannel("g1", "q1"),
    ["anthropic", () => new Response("overloaded", { status: 529 })],
  ]);

  const env = { DB: db };
  const book = () => db.sqlite.prepare("SELECT * FROM quote_books WHERE guild_id = 'g1'").get();
  const realWarn = console.warn;
  console.warn = () => {};
  try {
    await syncQuoteBook(env, book());
    assert.equal(book().last_message_id, "11", "rewound before failing msg 12");
    assert.equal(book().sync_tries, 1);

    await syncQuoteBook(env, book());
    assert.equal(book().last_message_id, "11");
    assert.equal(book().sync_tries, 2);

    await syncQuoteBook(env, book());
    assert.equal(book().last_message_id, "13", "3rd failure skips msg 12 and advances cursor to newest");
    assert.equal(book().sync_tries, 0, "tries reset after advancing");
  } finally {
    console.warn = realWarn;
  }
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM quotes WHERE guild_id = 'g1'").get().n, 2, "pattern matches saved");
});

test("a failing AI batch before a later batch hits the cap still counts toward the 3-try limit", async () => {
  const db = sqliteD1();
  await ensureQuoteTables({ DB: db });
  db.sqlite.prepare("INSERT INTO quote_books (guild_id, channel_id, last_message_id, backfill_before) VALUES ('g1', 'q1', '0', '500')").run();

  // 80 chatty messages = 2 AI batches of 40. Cap of 1 means batch 0 calls Anthropic (529) and batch 1 hits AiLimitError.
  const backfillPage = Array.from({ length: 80 }, (_, i) => msg(String(499 - i), "just chatting"));
  const syncPage = Array.from({ length: 80 }, (_, i) => msg(String(80 - i), "just chatting"));
  mock([
    ["/channels/q1/messages?limit=100&before=", () => backfillPage],
    ["/channels/q1/messages?limit=100", () => syncPage],
    ...publicChannel("g1", "q1"),
    ["anthropic", () => new Response("overloaded", { status: 529 })],
  ]);

  const env = { DB: db, AI_DAILY_LIMIT_PER_SERVER: "1", AI_DAILY_LIMIT_TOTAL: "4" };
  const book = () => db.sqlite.prepare("SELECT * FROM quote_books WHERE guild_id = 'g1'").get();
  const realWarn = console.warn;
  console.warn = () => {};
  try {
    // Backfill: 3 days where batch 0 fails with 529 and batch 1 hits the daily cap.
    for (let day = 1; day <= 3; day++) {
      if (day > 1) db.sqlite.prepare("DELETE FROM ai_usage").run();
      await backfillQuoteBook(env, book());
      if (day < 3) assert.equal(book().backfill_tries, day);
    }
    assert.equal(book().backfill_before, "done", "backfill gave up after 3 failed attempts despite later quota stop");
    assert.equal(book().backfill_tries, 0);

    // Sync: 3 days where batch 0 fails with 529 and batch 1 hits the server cap.
    for (let day = 1; day <= 3; day++) {
      db.sqlite.prepare("DELETE FROM ai_usage").run();
      await syncQuoteBook(env, book());
      if (day < 3) assert.equal(book().sync_tries, day);
    }
    assert.equal(book().last_message_id, "80", "sync gave up after 3 failed attempts despite later quota stop");
    assert.equal(book().sync_tries, 0);
  } finally {
    console.warn = realWarn;
  }
});

test("backfill does not advance cursor past unsaved quotes if save fails on a quota-limited slice", async () => {
  const db = sqliteD1();
  await ensureQuoteTables({ DB: db });
  db.sqlite.prepare("INSERT INTO quote_books (guild_id, channel_id, last_message_id, backfill_before) VALUES ('g1', 'q1', '500', '500')").run();

  const page = Array.from({ length: 80 }, (_, i) => msg(String(499 - i), "just chatting"));
  mock([
    ["/channels/q1/messages?limit=100&before=", () => page],
    ...publicChannel("g1", "q1"),
    ["anthropic", () => ({ content: [{ type: "tool_use", name: "save_quotes", input: { quotes: [{ index: 0, speaker: "Sunny", text: "hi" }] } }] })],
  ]);

  const failingDb = {
    prepare: (sql) => db.prepare(sql),
    batch: async () => {
      throw new Error("D1 write failed");
    },
  };
  const env = { DB: failingDb, AI_DAILY_LIMIT_PER_SERVER: "100", AI_DAILY_LIMIT_TOTAL: "4" };
  const book = () => db.sqlite.prepare("SELECT * FROM quote_books WHERE guild_id = 'g1'").get();

  await assert.rejects(() => backfillQuoteBook(env, book()), /D1 write failed/);
  assert.equal(book().backfill_before, "500", "cursor stays at 500 when saving found quotes fails");
});
