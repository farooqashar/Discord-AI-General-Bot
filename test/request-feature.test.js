import assert from "node:assert/strict";
import { test } from "node:test";
import { requestFeature } from "../src/commands/request-feature.js";
import { EPHEMERAL, UserFacingError } from "../src/discord.js";
import { replyFlags } from "../src/index.js";

const env = { BOT_OWNER_DISCORD_ID: "123", GITHUB_TOKEN: "fake-github-token" };
const issueUrl = "https://github.com/farooqashar/Discord-AI-General-Bot/issues/42";
const interaction = (request = "Add a poll command.", { userId = "123", title } = {}) => ({
  application_id: "app",
  token: "interaction-token",
  guild_id: "guild",
  channel_id: "channel",
  member: { user: { id: userId, username: "ashar" } },
  data: {
    name: "request-feature",
    options: [
      { name: "request", type: 3, value: request },
      ...(title == null ? [] : [{ name: "title", type: 3, value: title }]),
    ],
  },
});

function mockFetch(t, github = ({ title }) => Response.json({ number: 42, html_url: issueUrl, title }, { status: 201 })) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url: String(url), method: init.method, headers: init.headers, body, redirect: init.redirect });
    if (new URL(url).hostname === "api.github.com") return github(body);
    return Response.json({});
  });
  return calls;
}

test("missing or empty owner configuration fails closed", async (t) => {
  const calls = mockFetch(t);
  for (const ownerIds of [undefined, " , "]) {
    await assert.rejects(requestFeature(interaction(), { ...env, BOT_OWNER_DISCORD_ID: ownerIds }), /BOT_OWNER_DISCORD_ID is not configured/);
  }
  assert.deepEqual(calls, []);
});

test("a server admin cannot file a request unless their Discord ID is configured", async (t) => {
  const calls = mockFetch(t);
  const i = interaction("Add a poll command.", { userId: "234" });
  i.member.permissions = "8";
  await assert.rejects(requestFeature(i, env), /Only the bot owner can file feature requests/);
  assert.deepEqual(calls, []);
});

test("owner requests without a GitHub token are rejected before making a network call", async (t) => {
  const calls = mockFetch(t);
  await assert.rejects(requestFeature(interaction(), { BOT_OWNER_DISCORD_ID: "123" }), /GITHUB_TOKEN is not configured/);
  assert.deepEqual(calls, []);
});

test("invalid repositories and blank feature requests do not reach GitHub", async (t) => {
  const calls = mockFetch(t);
  for (const repo of ["https://github.com/o/r", "o/r?other", "o/..", "o/r/extra"]) {
    await assert.rejects(requestFeature(interaction(), { ...env, GITHUB_REPO: repo }), /GITHUB_REPO must use the owner\/repo format/);
  }
  await assert.rejects(requestFeature(interaction(" \n "), env), /Describe the feature or change/);
  assert.deepEqual(calls, []);
});

test("a configured owner sends the issue to the configured repo and gets a private confirmation", async (t) => {
  const calls = mockFetch(t);
  await requestFeature(interaction("  Add a poll command.\nIt should support threads.  ", { title: "  Add polls  " }), {
    ...env,
    BOT_OWNER_DISCORD_ID: "456, 123 ,",
    GITHUB_REPO: "example-org/example.bot",
  });
  const [github, discord] = calls;
  assert.equal(calls.length, 2);
  assert.equal(github.url, "https://api.github.com/repos/example-org/example.bot/issues");
  assert.equal(github.method, "POST");
  assert.equal(github.redirect, "manual");
  assert.deepEqual(github.headers, {
    Authorization: "Bearer fake-github-token",
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    "User-Agent": "discord-ai-general-bot",
    "X-GitHub-Api-Version": "2022-11-28",
  });
  assert.deepEqual(github.body, {
    title: "Add polls",
    body: "Add a poll command.\nIt should support threads.\n\n---\nRequested by ashar on Discord\nServer ID: guild\nChannel ID: channel",
  });
  assert.equal(discord.url, "https://discord.com/api/v10/webhooks/app/interaction-token/messages/@original");
  assert.equal(discord.method, "PATCH");
  assert.deepEqual(discord.body, {
    content: `✅ Filed [#42](<${issueUrl}>): **Add polls**`,
    allowed_mentions: { parse: [] },
  });
});

test("without a title, the first sentence or line is used and shortened to 80 characters", async (t) => {
  const calls = mockFetch(t);
  await requestFeature(interaction(" \n\nAdd polls. Include an expiry time.\nDetails below."), env);
  await requestFeature(interaction(`${"x".repeat(100)}\nDetails below.`, { title: " " }), env);
  const posts = calls.filter((c) => c.method === "POST");
  assert.equal(posts[0].url, "https://api.github.com/repos/farooqashar/Discord-AI-General-Bot/issues");
  assert.deepEqual(posts.map((c) => c.body.title), ["Add polls.", `${"x".repeat(79)}…`]);
});

test("a GitHub API rejection shows only the status and does not edit the response directly", async (t) => {
  const calls = mockFetch(t, () => new Response("private response detail", { status: 403 }));
  await assert.rejects(requestFeature(interaction(), env),
    (err) => err instanceof UserFacingError && err.message === "GitHub returned HTTP 403 when filing the feature request.");
  assert.equal(calls.length, 1);
});

test("a network error does not expose request credentials or retry the issue creation", async (t) => {
  const calls = mockFetch(t, () => { throw new Error("private transport detail"); });
  await assert.rejects(requestFeature(interaction(), env),
    (err) => err instanceof UserFacingError && err.message === "Couldn't reach GitHub to confirm the request. Check the issue list before trying again.");
  assert.equal(calls.length, 1);
});

test("a GitHub redirect is rejected without making a second request", async (t) => {
  const calls = mockFetch(t, () => Response.redirect("https://example.com/issues", 302));
  await assert.rejects(requestFeature(interaction(), env), /GitHub returned HTTP 302/);
  assert.equal(calls.length, 1);
});

test("request-feature always defers ephemerally in server channels", async () => {
  for (const userId of ["123", "234"]) {
    assert.equal(await replyFlags(interaction("Add a poll command.", { userId }), env), EPHEMERAL);
  }
});
