import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { PINS_PER_RUN, autoPin, findMatches, pinAll, runDueAutoPins } from "../src/commands/auto-pin.js";
import { replyFlags } from "../src/index.js";
import { allowAiUsage } from "./fake-d1.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const READ = String((1n << 10n) | (1n << 16n));
const MANAGE = String((1n << 4n) | (1n << 10n) | (1n << 16n));

function fakeDb() {
  const table = new Map();
  const cols = ["channel_id", "guild_id", "rule", "hour", "minute", "report_channel_id", "last_sent", "created_by", "max_pins"];
  const stmt = (sql, args = []) => ({
    run: async () => {
      if (sql.startsWith("INSERT")) {
        const prev = table.get(args[0]);
        const next = Object.fromEntries(cols.map((c, i) => [c, args[i] ?? null]));
        if (prev && /ON CONFLICT/i.test(sql)) {
          const updateClause = sql.split(/DO UPDATE SET/i)[1] ?? "";
          let pending_pins = prev.pending_pins ?? null;
          let last_sent = next.last_sent;
          const selectionChanged = prev.rule !== next.rule || (prev.max_pins ?? 5) !== next.max_pins;
          if (/pending_pins\s*=\s*NULL/i.test(updateClause)) {
            pending_pins = null;
          } else if (/pending_pins\s*=\s*CASE/i.test(updateClause)) {
            pending_pins = selectionChanged ? null : (prev.pending_pins ?? null);
          }
          if (/last_sent\s*=\s*CASE/i.test(updateClause) && prev.pending_pins != null && !selectionChanged) {
            if (next.last_sent == null || (prev.last_sent != null && prev.last_sent >= next.last_sent)) {
              last_sent = prev.last_sent;
            }
          }
          table.set(args[0], { ...prev, ...next, last_sent, pending_pins });
        } else {
          table.set(args[0], next);
        }
      }
      if (sql.startsWith("UPDATE")) table.get(args[1])[sql.includes("pending_pins") ? "pending_pins" : "last_sent"] = args[0];
      if (sql.startsWith("DELETE")) return { meta: { changes: table.delete(args[0]) ? 1 : 0 } };
      return { meta: { changes: 1 } };
    },
    all: async () => ({ results: [...table.values()] }),
    first: async () => table.get(args[0]) ?? null,
  });
  return allowAiUsage({ table, prepare: (sql) => ({ ...stmt(sql), bind: (...args) => stmt(sql, args) }) });
}

function mock(handlers) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    url = String(url);
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ url, method: init.method ?? "GET", body });
    for (const [match, respond] of handlers) {
      if (url.includes(match)) {
        const out = respond(url, body, init);
        return out instanceof Response ? out : Response.json(out);
      }
    }
    return Response.json({ id: "sent" });
  };
  return calls;
}

const iso = (hoursAgo) => new Date(Date.now() - hoursAgo * 3600000).toISOString();
const HISTORY = [
  { id: "4", content: "lol", timestamp: iso(1), author: { id: "a", username: "ashar" } },
  { id: "3", content: "Dinner Fri 7pm at Joe's Shanghai, booked!", timestamp: iso(2), author: { id: "s", username: "sunny" } },
  { id: "2", content: "Try Xi'an Famous Foods, the noodles slap", timestamp: iso(3), author: { id: "j", username: "javier" }, pinned: true },
  { id: "1", content: "beep", timestamp: iso(4), author: { id: "bot", bot: true } },
];

const ai = (indexes) => ["anthropic", (_u, body) => ({ content: [{ type: "tool_use", name: "pick_messages", input: { indexes } }] })];

const interaction = (sub, options, perms = MANAGE) => ({
  application_id: "app",
  token: "tok",
  channel_id: "bot",
  guild_id: "g",
  member: { user: { id: "me" }, roles: [], permissions: perms },
  data: {
    name: "auto-pin",
    options: [{ type: 1, name: sub, options }],
    resolved: { channels: { general: { id: "general", permissions: READ } } },
  },
});
const lastEdit = (calls) => calls.filter((c) => c.url.endsWith("/messages/@original")).at(-1)?.body;

test("findMatches shows the AI only unpinned human messages and keeps valid picks", async () => {
  let prompt;
  mock([
    ["anthropic", (_u, body) => {
      prompt = body.messages[0].content;
      return { content: [{ type: "tool_use", name: "pick_messages", input: { indexes: [0, 0, 7] } }] };
    }],
    ["/channels/general/messages", () => HISTORY],
  ]);
  const matches = await findMatches({}, "general", "confirmed plans");
  assert.match(prompt, /Pin messages that match: "confirmed plans"/);
  assert.match(prompt, /0: sunny: Dinner Fri 7pm/);
  assert.doesNotMatch(prompt, /Xi'an|beep/, "already-pinned and bot messages are skipped");
  assert.deepEqual(matches.map((m) => m.id), ["3"], "duplicates and out-of-range picks dropped");
});

test("pinAll uses Discord's pin endpoint and explains a missing permission", async () => {
  const calls = mock([["/messages/pins/", () => new Response(null, { status: 204 })]]);
  const out = await pinAll({}, "general", [{ id: "3" }]);
  assert.equal(out.pinned.length, 1);
  assert.equal(calls[0].method, "PUT");
  assert.ok(calls[0].url.endsWith("/channels/general/messages/pins/3"));

  mock([["/messages/pins/", () => new Response('{"code":50013}', { status: 403 })]]);
  await assert.rejects(pinAll({}, "general", [{ id: "3" }]), /Pin Messages permission/);
});

test("pinAll stops when the channel is full", async () => {
  mock([["/messages/pins/", () => new Response('{"code":30003,"message":"Maximum number of pins reached"}', { status: 400 })]]);
  const out = await pinAll({}, "general", [{ id: "3" }, { id: "5" }]);
  assert.deepEqual(out, { pinned: [], full: true });
});

test("/auto-pin setup needs Manage Channels and a channel you can read", async () => {
  const db = fakeDb();
  const calls = mock([]);
  await autoPin(
    interaction("setup", [
      { name: "channel", value: "general" },
      { name: "rule", value: "restaurant recs and confirmed plans" },
      { name: "time", value: "11:58pm" },
      { name: "report", value: "bot" },
      { name: "max", value: 12 },
    ]),
    { DB: db, TIMEZONE: "America/New_York" },
  );
  const saved = db.table.get("general");
  assert.equal(saved.rule, "restaurant recs and confirmed plans");
  assert.equal(saved.hour, 23);
  assert.equal(saved.minute, 55, "rounded down so the 5-minute run reaches it");
  assert.equal(saved.report_channel_id, "bot");
  assert.equal(saved.max_pins, 12);
  assert.match(lastEdit(calls).content, /Every day at \*\*11:55pm\*\* I'll pin up to 12 messages/);

  await assert.rejects(
    autoPin(interaction("setup", [{ name: "channel", value: "general" }, { name: "rule", value: "x" }], READ), { DB: db }),
    /Only people who can manage channels/,
  );
  const hidden = interaction("setup", [{ name: "channel", value: "secret" }, { name: "rule", value: "x" }]);
  hidden.data.resolved.channels.secret = { id: "secret", permissions: "0" };
  await assert.rejects(autoPin(hidden, { DB: fakeDb() }), /only auto-pin channels you can read/);
});

test("/auto-pin now previews without pinning", async () => {
  const db = fakeDb();
  const calls = mock([ai([0]), ["/channels/general/messages", () => HISTORY]]);
  await autoPin(interaction("now", [{ name: "channel", value: "general" }, { name: "rule", value: "plans" }]), { DB: db });
  assert.ok(!calls.some((c) => c.method === "PUT"), "nothing pinned");
  const text = lastEdit(calls).content;
  assert.match(text, /Preview:\*\* I'd pin 1 .* \(nothing was pinned\)/);
  assert.match(text, /"Dinner Fri 7pm at Joe's Shanghai, booked!" · sunny https:\/\/discord\.com\/channels\/g\/general\/3/);
});

test("the daily run pins matches once and reports links only", async () => {
  const db = fakeDb();
  db.table.set("general", { channel_id: "general", guild_id: "g", rule: "plans", hour: 23, minute: 0, report_channel_id: "bot", last_sent: null });
  const calls = mock([
    ai([0]),
    ["/channels/general/messages/pins/", () => new Response(null, { status: 204 })],
    ["/channels/general/messages", () => HISTORY],
  ]);
  const now = { date: "2026-11-16", day: 16, weekday: 1, minutes: 23 * 60 + 2 };
  assert.equal(await runDueAutoPins({ DB: db }, { now }), 1);

  const pins = calls.filter((c) => c.method === "PUT");
  assert.equal(pins.length, 1);
  const report = calls.find((c) => c.method === "POST" && c.url.endsWith("/channels/bot/messages"));
  assert.equal(report.body.content, "📌 Pinned 1 message in <#general> today:\nhttps://discord.com/channels/g/general/3");
  assert.doesNotMatch(report.body.content, /Joe's/, "no message text in the report");
  assert.equal(await runDueAutoPins({ DB: db }, { now }), 0, "only once a day");
});

test("a quiet day pins nothing and posts no report", async () => {
  const db = fakeDb();
  db.table.set("general", { channel_id: "general", guild_id: "g", rule: "plans", hour: 23, minute: 0, report_channel_id: "bot", last_sent: null });
  const calls = mock([ai([]), ["/channels/general/messages", () => HISTORY]]);
  await runDueAutoPins({ DB: db }, { now: { date: "2026-11-16", day: 16, weekday: 1, minutes: 23 * 60 + 2 } });
  const discordWrites = calls.filter((c) => c.url.includes("discord.com") && (c.method === "PUT" || c.method === "POST"));
  assert.equal(discordWrites.length, 0, "no pins, no report");
});

test("previewing a private channel replies privately", async () => {
  mock([
    ["/guilds/g/channels", () => []],
    ["/guilds/g", () => ({ id: "g", roles: [{ id: "g", permissions: READ }] })],
    ["/channels/staff", () => ({ id: "staff", permission_overwrites: [{ id: "g", type: 0, allow: "0", deny: String(1n << 10n) }] })],
  ]);
  const i = interaction("now", [{ name: "channel", value: "staff" }]);
  assert.equal(await replyFlags(i, {}), 1 << 6);
});

test("the daily limit is adjustable, capped at 50, and passed to the AI", async () => {
  const many = Array.from({ length: 60 }, (_, i) => ({
    id: String(100 - i),
    content: `"quote ${i}" - sam`,
    timestamp: iso(1),
    author: { id: "s", username: "sam" },
  }));
  let maxItems;
  mock([
    ["anthropic", (_u, body) => {
      maxItems = body.tools[0].input_schema.properties.indexes.maxItems;
      return { content: [{ type: "tool_use", name: "pick_messages", input: { indexes: Array.from({ length: 60 }, (_, i) => i) } }] };
    }],
    ["/channels/quotes/messages", () => many],
  ]);
  assert.equal((await findMatches({}, "quotes", "quotes", 12)).length, 12);
  assert.equal(maxItems, 12);
  assert.equal((await findMatches({}, "quotes", "quotes", 99)).length, 50, "never more than 50");
  assert.equal((await findMatches({}, "quotes", "quotes", null)).length, 5, "default 5");
});

test("a private channel's auto-pin only shows up in /auto-pin list there", async () => {
  const DB = fakeDb();
  DB.table.set("general", { channel_id: "general", guild_id: "g", rule: "restaurant recs", hour: 23, minute: 0 });
  DB.table.set("planning", { channel_id: "planning", guild_id: "g", rule: "Sam's surprise party", hour: 23, minute: 0 });
  const channels = [
    { id: "general", type: 0, permission_overwrites: [] },
    { id: "planning", type: 0, permission_overwrites: [{ id: "g", type: 0, allow: "0", deny: READ }] },
  ];
  const calls = mock([
    ["/guilds/g/channels", () => channels],
    ["/guilds/g", () => ({ id: "g", roles: [{ id: "g", permissions: READ }] })],
  ]);
  const list = (channel_id) => ({ ...interaction("list", [], READ), channel_id });

  await autoPin(list("general"), { DB });
  assert.match(lastEdit(calls).content, /restaurant recs/);
  assert.doesNotMatch(lastEdit(calls).content, /surprise|planning/);
  assert.match(lastEdit(calls).content, /1 more auto-pin is set up in a channel not everyone can see/);

  await autoPin(list("planning"), { DB });
  assert.match(lastEdit(calls).content, /restaurant recs[^]*Sam's surprise party/);
  assert.doesNotMatch(lastEdit(calls).content, /not everyone can see/);

  // If Discord can't be reached, only this channel's auto-pin is shown.
  const failed = mock([["/guilds/g", () => new Response("oops", { status: 500 })]]);
  await autoPin(list("planning"), { DB });
  assert.match(lastEdit(failed).content, /Sam's surprise party/);
  assert.doesNotMatch(lastEdit(failed).content, /restaurant recs/);
});

const lots = (n) =>
  Array.from({ length: n }, (_, i) => ({
    id: String(1000 + i),
    content: `plan ${i}`,
    timestamp: iso(1),
    author: { id: "s", username: "sam" },
  }));
const NOW = { date: "2026-11-16", day: 16, weekday: 1, minutes: 23 * 60 + 2 };

test("more than one run's worth of pins goes out in batches with one report at the end", async () => {
  const db = fakeDb();
  db.table.set("general", { channel_id: "general", guild_id: "g", rule: "plans", hour: 23, minute: 0, report_channel_id: "bot", last_sent: null, max_pins: 50 });
  const calls = mock([
    ai(Array.from({ length: 45 }, (_, i) => i)),
    ["/channels/general/messages/pins/", () => new Response(null, { status: 204 })],
    ["/channels/general/messages", () => lots(45)],
  ]);
  const puts = () => calls.filter((c) => c.method === "PUT").length;
  const reports = () => calls.filter((c) => c.method === "POST" && c.url.endsWith("/channels/bot/messages"));

  await runDueAutoPins({ DB: db }, { now: NOW });
  assert.equal(puts(), PINS_PER_RUN, "first run stays under the request limit");
  assert.equal(reports().length, 0, "no report until every pin is done");
  assert.equal(JSON.parse(db.table.get("general").pending_pins).ids.length, 45 - PINS_PER_RUN);

  await runDueAutoPins({ DB: db }, { now: NOW });
  assert.equal(puts(), 2 * PINS_PER_RUN);
  await runDueAutoPins({ DB: db }, { now: NOW });
  assert.equal(puts(), 45);
  assert.equal(db.table.get("general").pending_pins, null, "queue cleared");
  assert.equal(calls.filter((c) => c.url.includes("anthropic")).length, 1, "the AI only picks once");

  const text = reports().map((r) => r.body.content).join("\n");
  assert.match(text, /^📌 Pinned 45 messages in <#general> today:/);
  assert.equal(text.match(/discord\.com\/channels\/g\/general\//g).length, 45, "every pin linked");
  assert.ok(reports().every((r) => r.body.content.length <= 2000), "split to fit Discord's limit");
  assert.equal(await runDueAutoPins({ DB: db }, { now: NOW }), 0, "nothing left and not due again today");
});

test("a run that dies partway leaves the batch for the next run, and gives up after 3 tries", async () => {
  const db = fakeDb();
  db.table.set("general", {
    channel_id: "general", guild_id: "g", rule: "plans", hour: 23, minute: 0, report_channel_id: "bot", last_sent: "2026-11-16",
    pending_pins: JSON.stringify({ ids: ["1", "2"], pinned: ["0"], tries: 0 }),
  });
  mock([["/messages/pins/", () => { throw new Error("Too many subrequests."); }]]);
  await runDueAutoPins({ DB: db }, { now: NOW });
  assert.deepEqual(JSON.parse(db.table.get("general").pending_pins).ids, ["1", "2"], "kept for a retry");

  const calls = mock([["/messages/pins/", () => new Response(null, { status: 204 })]]);
  await runDueAutoPins({ DB: db }, { now: NOW });
  assert.equal(db.table.get("general").pending_pins, null);
  const report = calls.find((c) => c.method === "POST" && c.url.endsWith("/channels/bot/messages"));
  assert.match(report.body.content, /Pinned 3 messages/, "counts pins from earlier runs too");

  db.table.get("general").pending_pins = JSON.stringify({ ids: ["9"], pinned: [], tries: 3 });
  const gaveUp = mock([]);
  await runDueAutoPins({ DB: db }, { now: NOW });
  assert.equal(db.table.get("general").pending_pins, null, "stops retrying");
  assert.ok(!gaveUp.some((c) => c.method === "PUT"));
});

test("a full channel stops the batches and says so", async () => {
  const db = fakeDb();
  db.table.set("general", {
    channel_id: "general", guild_id: "g", rule: "plans", hour: 23, minute: 0, report_channel_id: "bot", last_sent: "2026-11-16",
    pending_pins: JSON.stringify({ ids: Array.from({ length: 30 }, (_, i) => String(i)), pinned: [], tries: 0 }),
  });
  const calls = mock([["/messages/pins/", () => new Response('{"code":30003}', { status: 400 })]]);
  await runDueAutoPins({ DB: db }, { now: NOW });
  assert.equal(db.table.get("general").pending_pins, null);
  const report = calls.find((c) => c.method === "POST" && c.url.endsWith("/channels/bot/messages"));
  assert.match(report.body.content, /250-pin limit/);
});

test("the preview shows the first few picks and counts the rest", async () => {
  const calls = mock([ai(Array.from({ length: 30 }, (_, i) => i)), ["/channels/general/messages", () => lots(30)]]);
  await autoPin(interaction("now", [{ name: "channel", value: "general" }, { name: "rule", value: "plans" }, { name: "max", value: 30 }]), { DB: fakeDb() });
  const text = lastEdit(calls).content;
  assert.match(text, /I'd pin 30/);
  assert.match(text, /…and 22 more\.$/);
  assert.ok(text.length <= 2000);
});

test("changing settings with /auto-pin setup clears queued pins from the old rule", async () => {
  const db = fakeDb();
  db.table.set("general", {
    channel_id: "general", guild_id: "g", rule: "restaurant recs", hour: 23, minute: 0, report_channel_id: "bot", last_sent: null, max_pins: 50,
  });
  const firstCalls = mock([
    ai(Array.from({ length: 45 }, (_, i) => i)),
    ["/channels/general/messages/pins/", () => new Response(null, { status: 204 })],
    ["/channels/general/messages", () => lots(45)],
  ]);
  await runDueAutoPins({ DB: db }, { now: NOW });
  assert.equal(firstCalls.filter((c) => c.method === "PUT").length, PINS_PER_RUN);
  assert.equal(JSON.parse(db.table.get("general").pending_pins).ids.length, 45 - PINS_PER_RUN);

  mock([]);
  await autoPin(
    interaction("setup", [
      { name: "channel", value: "general" },
      { name: "rule", value: "confirmed plans" },
      { name: "time", value: "11pm" },
      { name: "max", value: 5 },
    ]),
    { DB: db, TIMEZONE: "America/New_York" },
  );
  assert.equal(db.table.get("general").pending_pins, null, "old queue cleared on setup update");
  assert.equal(db.table.get("general").rule, "confirmed plans");
  assert.equal(db.table.get("general").max_pins, 5);

  const afterCalls = mock([["/channels/general/messages/pins/", () => new Response(null, { status: 204 })]]);
  db.table.get("general").last_sent = "2026-11-16";
  assert.equal(await runDueAutoPins({ DB: db }, { now: NOW }), 0);
  assert.equal(afterCalls.filter((c) => c.method === "PUT").length, 0, "no leftover pins from old settings");
});

test("editing only the report channel keeps queued pins and sends the report to the new channel", async () => {
  const db = fakeDb();
  db.table.set("general", {
    channel_id: "general", guild_id: "g", rule: "restaurant recs", hour: 23, minute: 0, report_channel_id: "old-report", last_sent: null, max_pins: 30,
  });
  mock([
    ai(Array.from({ length: 25 }, (_, i) => i)),
    ["/channels/general/messages/pins/", () => new Response(null, { status: 204 })],
    ["/channels/general/messages", () => lots(25)],
  ]);
  await runDueAutoPins({ DB: db }, { now: NOW });
  assert.equal(JSON.parse(db.table.get("general").pending_pins).ids.length, 25 - PINS_PER_RUN);

  mock([]);
  await autoPin(
    interaction("setup", [
      { name: "channel", value: "general" },
      { name: "rule", value: "restaurant recs" },
      { name: "time", value: "11pm" },
      { name: "report", value: "new-report" },
      { name: "max", value: 30 },
    ]),
    { DB: db, TIMEZONE: "America/New_York" },
  );
  assert.equal(JSON.parse(db.table.get("general").pending_pins).ids.length, 25 - PINS_PER_RUN, "queue preserved");

  db.table.get("general").last_sent = "2026-11-16";
  const finishCalls = mock([["/channels/general/messages/pins/", () => new Response(null, { status: 204 })]]);
  await runDueAutoPins({ DB: db }, { now: NOW });
  assert.equal(db.table.get("general").pending_pins, null);
  assert.equal(finishCalls.filter((c) => c.method === "PUT").length, 25 - PINS_PER_RUN);
  assert.ok(finishCalls.some((c) => c.method === "POST" && c.url.endsWith("/channels/new-report/messages")), "report goes to new channel");
  assert.ok(!finishCalls.some((c) => c.method === "POST" && c.url.endsWith("/channels/old-report/messages")), "old report channel not used");
});

test("rescheduling later the same day mid-batch does not trigger a second run that day", async () => {
  const db = fakeDb();
  const earlyNow = { date: "2026-11-16", day: 16, weekday: 1, minutes: 20 * 60 + 2 };
  db.table.set("general", {
    channel_id: "general", guild_id: "g", rule: "restaurant recs", hour: 20, minute: 0, report_channel_id: "bot", last_sent: null, max_pins: 30,
  });
  mock([
    ai(Array.from({ length: 25 }, (_, i) => i)),
    ["/channels/general/messages/pins/", () => new Response(null, { status: 204 })],
    ["/channels/general/messages", () => lots(25)],
  ]);
  await runDueAutoPins({ DB: db }, { now: earlyNow });
  assert.equal(db.table.get("general").last_sent, "2026-11-16");
  assert.equal(JSON.parse(db.table.get("general").pending_pins).ids.length, 25 - PINS_PER_RUN);

  // Move time later the same day (11:55pm) while keeping the same rule and max.
  mock([]);
  await autoPin(
    interaction("setup", [
      { name: "channel", value: "general" },
      { name: "rule", value: "restaurant recs" },
      { name: "time", value: "11:55pm" },
      { name: "report", value: "bot" },
      { name: "max", value: 30 },
    ]),
    { DB: db, TIMEZONE: "America/New_York" },
  );
  assert.equal(db.table.get("general").last_sent, "2026-11-16", "today's run stays claimed");

  // Finish the remaining batch, then verify the new 11:55pm time does not start a second run today.
  const finishCalls = mock([
    ai(Array.from({ length: 25 }, (_, i) => i)),
    ["/channels/general/messages/pins/", () => new Response(null, { status: 204 })],
    ["/channels/general/messages", () => lots(25)],
  ]);
  await runDueAutoPins({ DB: db }, { now: earlyNow });
  assert.equal(db.table.get("general").pending_pins, null);
  assert.equal(finishCalls.filter((c) => c.method === "PUT").length, 25 - PINS_PER_RUN);

  const laterToday = { date: "2026-11-16", day: 16, weekday: 1, minutes: 23 * 60 + 55 };
  assert.equal(await runDueAutoPins({ DB: db }, { now: laterToday }), 0, "no second run on the same day");
  assert.equal(finishCalls.filter((c) => c.url.includes("anthropic")).length, 0);
});

test("queued batches do not crowd out other late-night channels past the midnight grace period", async () => {
  const db = fakeDb();
  const channels = ["c1", "c2", "c3", "c4", "c5", "c6"];
  for (const ch of channels) {
    db.table.set(ch, {
      channel_id: ch, guild_id: "g", rule: "plans", hour: 23, minute: 55, report_channel_id: "bot", last_sent: null, max_pins: 50,
    });
  }
  const calls = mock([
    ai(Array.from({ length: 45 }, (_, i) => i)),
    ["/messages/pins/", () => new Response(null, { status: 204 })],
    ["/messages", () => lots(45)],
  ]);

  // Step 5 minutes at a time from 11:55pm through 1:25am (19 ticks: 6 initial scans + 12 follow-up batches + 1 idle).
  const tickAt = (step) => {
    const total = 23 * 60 + 55 + step * 5;
    const nextDay = total >= 1440;
    return { date: nextDay ? "2026-11-17" : "2026-11-16", day: nextDay ? 17 : 16, weekday: nextDay ? 2 : 1, minutes: total % 1440 };
  };

  for (let step = 0; step < 6; step++) {
    assert.equal(await runDueAutoPins({ DB: db }, { now: tickAt(step) }), 1);
  }
  for (const ch of channels) {
    assert.equal(db.table.get(ch).last_sent, "2026-11-16", `${ch} started before the grace period expired`);
  }

  for (let step = 6; step < 18; step++) {
    assert.equal(await runDueAutoPins({ DB: db }, { now: tickAt(step) }), 1);
  }
  assert.equal(await runDueAutoPins({ DB: db }, { now: tickAt(18) }), 0, "all batches finished");

  for (const ch of channels) {
    assert.equal(db.table.get(ch).pending_pins, null, `${ch} queue cleared`);
    const chPins = calls.filter((c) => c.method === "PUT" && c.url.includes(`/channels/${ch}/messages/pins/`)).length;
    assert.equal(chPins, 45, `${ch} pinned all 45 matches`);
  }
});
