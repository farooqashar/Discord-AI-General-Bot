// Helpers for talking to Discord: request verification, REST calls,
// interaction replies, and splitting long text into Discord-sized messages.

const API = "https://discord.com/api/v10";

export const InteractionType = { PING: 1, APPLICATION_COMMAND: 2 };
export const ResponseType = {
  PONG: 1,
  CHANNEL_MESSAGE: 4,
  DEFERRED_CHANNEL_MESSAGE: 5, // shows "Bot is thinking…" until we edit it
};
export const EPHEMERAL = 1 << 6;

/** An error whose message is friendly and safe to show in Discord. */
export class UserFacingError extends Error {}

// Never let AI-written text ping @everyone, roles or users by accident.
export const NO_MENTIONS = { parse: [] };

const DISCORD_LIMIT = 2000;

function hexToBytes(hex) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.substr(i * 2, 2), 16);
  }
  return bytes;
}

let cachedKey;
let cachedKeyHex;

// A signed request older than this (or this far ahead, allowing for clock
// skew) is refused, so a copied request can't be replayed later.
export const MAX_SIGNATURE_AGE_SECONDS = 300;
const MAX_SIGNATURE_SKEW_SECONDS = 60;

/**
 * Discord signs every interaction request. We must check the signature,
 * or Discord refuses to save our endpoint URL (and anyone could call it).
 * We also refuse stale timestamps, so an old signed request can't be replayed.
 */
export async function verifyDiscordRequest(request, publicKeyHex) {
  const signature = request.headers.get("X-Signature-Ed25519");
  const timestamp = request.headers.get("X-Signature-Timestamp");
  const body = await request.text();
  if (!signature || !timestamp || !publicKeyHex) return { valid: false, body };
  if (!/^\d+$/.test(timestamp)) return { valid: false, body };
  const ageSeconds = Date.now() / 1000 - Number(timestamp);
  if (ageSeconds > MAX_SIGNATURE_AGE_SECONDS || ageSeconds < -MAX_SIGNATURE_SKEW_SECONDS) {
    return { valid: false, body };
  }

  try {
    if (!cachedKey || cachedKeyHex !== publicKeyHex) {
      cachedKey = await crypto.subtle.importKey(
        "raw",
        hexToBytes(publicKeyHex),
        { name: "Ed25519" },
        false,
        ["verify"],
      );
      cachedKeyHex = publicKeyHex;
    }
    const valid = await crypto.subtle.verify(
      "Ed25519",
      cachedKey,
      hexToBytes(signature),
      new TextEncoder().encode(timestamp + body),
    );
    return { valid, body };
  } catch {
    return { valid: false, body };
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Call the Discord REST API. Uses the bot token unless `auth: false`
 * (interaction webhooks are authorized by their token in the URL).
 * With `timeoutMs`, the whole call, rate-limit waits included, gives up after
 * that long. `onRequest` runs before every request, retries included, and can
 * throw to stop. Failures carry Discord's HTTP `status` and JSON error `code`.
 */
export async function discordApi(env, path, { method = "GET", body, auth = true, timeoutMs, onRequest } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (auth) headers.Authorization = `Bot ${env.DISCORD_TOKEN}`;
  const signal = timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined;
  const deadline = timeoutMs ? Date.now() + timeoutMs : Infinity;

  for (let attempt = 0; attempt < 3; attempt++) {
    onRequest?.();
    const res = await fetch(`${API}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });

    if (res.status === 429) {
      // Rate limited: wait as long as Discord asks, then try again.
      const data = await res.json().catch(() => ({}));
      const wait = Math.ceil((data.retry_after ?? 1) * 1000);
      if (attempt === 2 || Date.now() + wait >= deadline) break;
      await sleep(wait);
      continue;
    }
    if (!res.ok) {
      const text = await res.text();
      const err = new Error(`Discord ${method} ${path.split("?")[0]} failed (${res.status}): ${text.slice(0, 300)}`);
      err.status = res.status;
      try {
        err.code = JSON.parse(text).code;
      } catch {}
      throw err;
    }
    return res.status === 204 ? null : res.json();
  }
  throw new Error(`Discord ${method} ${path} kept getting rate limited`);
}

/** Replace the "Bot is thinking…" placeholder with real content. */
export async function editOriginal(env, interaction, data) {
  const path = `/webhooks/${interaction.application_id}/${interaction.token}/messages/@original`;
  // Our background work can start a moment before Discord has registered the
  // deferred reply, which shows up as a 404. Give it a beat and retry.
  for (let attempt = 0; ; attempt++) {
    try {
      return await discordApi(env, path, { method: "PATCH", body: data, auth: false });
    } catch (err) {
      if (err.status === 404 && attempt < 3) {
        await sleep(500);
        continue;
      }
      throw err;
    }
  }
}

/** Post an extra message as part of the same command reply. */
export function followUp(env, interaction, data) {
  return discordApi(env, `/webhooks/${interaction.application_id}/${interaction.token}`, {
    method: "POST",
    body: data,
    auth: false,
  });
}

/** Post a message to a channel or thread as the bot. */
export function sendChannelMessage(env, channelId, data) {
  return discordApi(env, `/channels/${channelId}/messages`, { method: "POST", body: data });
}

/**
 * Split text into chunks that fit Discord's 2,000-character limit,
 * preferring paragraph, then line, then word boundaries.
 */
export function splitMessage(text, limit = DISCORD_LIMIT - 50) {
  const chunks = [];
  let rest = text.trim();
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n\n", limit);
    if (cut < limit * 0.5) cut = rest.lastIndexOf("\n", limit);
    if (cut < limit * 0.5) cut = rest.lastIndexOf(" ", limit);
    if (cut <= 0) cut = limit;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks.length ? chunks : [""];
}

/** Reply to a deferred command with text of any length. */
export async function replyWithText(env, interaction, text) {
  const [first, ...more] = splitMessage(text);
  await editOriginal(env, interaction, { content: first, allowed_mentions: NO_MENTIONS });
  for (const chunk of more) {
    await followUp(env, interaction, { content: chunk, allowed_mentions: NO_MENTIONS });
  }
}

/** Read a slash command option's value by name. */
export function getOption(interaction, name) {
  const top = interaction.data.options ?? [];
  // Subcommands (type 1) keep their own options one level down.
  const sub = top.find((o) => o.type === 1)?.options ?? [];
  return [...top, ...sub].find((o) => o.name === name && o.type !== 1)?.value;
}

/** The subcommand used, e.g. "setup" for /digest setup. */
export function getSubcommand(interaction) {
  return interaction.data.options?.find((o) => o.type === 1)?.name;
}

/** Can the person running the command manage channels (or the server)? */
export function canManageChannels(interaction) {
  const perms = BigInt(interaction.member?.permissions ?? 0);
  return (perms & ((1n << 3n) | (1n << 4n) | (1n << 5n))) !== 0n; // admin, manage channels, manage server
}

/**
 * Can someone with these server-wide permissions create server events?
 * Pass their server-wide permissions (see basePermissions in stats.js), not
 * interaction.member.permissions: those include the overrides of the channel
 * the command ran in, and an event belongs to the whole server.
 */
export function canCreateEvents(perms) {
  return (BigInt(perms ?? 0) & ((1n << 3n) | (1n << 44n))) !== 0n; // admin, create events
}

/** The Discord user who ran the command (works in servers and DMs). */
export function invokingUser(interaction) {
  return interaction.member?.user ?? interaction.user;
}

/** Discord's <t:…> format renders in each viewer's own time zone. */
export function discordTimestamp(date, style = "F") {
  return `<t:${Math.floor(date.getTime() / 1000)}:${style}>`;
}


/** A row of link buttons (style 5) under a message. */
export function linkButtons(buttons) {
  return [
    {
      type: 1,
      components: buttons.map(({ label, url, emoji }) => ({
        type: 2,
        style: 5,
        label,
        url,
        ...(emoji ? { emoji: { name: emoji } } : {}),
      })),
    },
  ];
}

const VIEW_CHANNEL = 1n << 10n;
const READ_MESSAGE_HISTORY = 1n << 16n;

/**
 * Which channel a command should read: the `channel` option if given, else
 * the one it was run in. Throws a friendly error if the person asking can't
 * read that channel themselves, so the bot never leaks a channel they don't
 * have access to.
 */
export function targetChannel(interaction, verb = "read") {
  const channelId = getOption(interaction, "channel") ?? interaction.channel_id;
  if (channelId !== interaction.channel_id) {
    const perms = BigInt(interaction.data.resolved?.channels?.[channelId]?.permissions ?? 0);
    if ((perms & VIEW_CHANNEL) === 0n || (perms & READ_MESSAGE_HISTORY) === 0n) {
      throw new UserFacingError(`🔒 You can only ${verb} channels you can read yourself.`);
    }
  }
  return channelId;
}

/** "in <#123>" for another channel, "" for the one the command was run in. */
export function channelLabel(interaction, channelId) {
  return channelId === interaction.channel_id ? "" : ` in <#${channelId}>`;
}

/** The name people see for a message's author. */
export function authorName(message) {
  return message.member?.nick ?? message.author?.global_name ?? message.author?.username ?? "someone";
}

/**
 * Fetch up to `count` recent messages, newest first, paging 100 at a time.
 * With `since` (a Date), stops at messages older than that.
 */
export async function fetchHistory(env, channelId, count, { since } = {}) {
  const all = [];
  let before;
  while (all.length < count) {
    const limit = Math.min(100, count - all.length);
    const page = await discordApi(
      env,
      `/channels/${channelId}/messages?limit=${limit}${before ? `&before=${before}` : ""}`,
    );
    if (since) {
      const recent = page.filter((m) => new Date(m.timestamp) >= since);
      all.push(...recent);
      if (recent.length < page.length) break;
    } else {
      all.push(...page);
    }
    if (page.length < limit) break;
    before = page[page.length - 1].id;
  }
  return all;
}
