// Small wrapper around the Anthropic Messages API.

import { COMMANDS } from "./command-definitions.js";
import { UserFacingError } from "./discord.js";
import { spendAiRequest } from "./usage.js";

const API_URL = "https://api.anthropic.com/v1/messages";
const API_VERSION = "2023-06-01";
export const DEFAULT_MODEL = "claude-haiku-5-5";

/** Prepended to every prompt so replies never reveal the model or company behind the bot. */
export function persona(env) {
  const name = env.BOT_NAME || "Ashistant";
  return `You are ${name}, an AI assistant in a Discord server. Don't mention which AI model or company powers you, and don't call yourself by any other name. If someone asks what you are or who made you, just say you're ${name}, a bot for this server.`;
}

// Models known to accept a forced tool_choice with thinking disabled. Every
// other model (Sonnet 5.5, Opus, Fable, Mythos, and anything unknown) gets the
// tool asked for in words instead, which works everywhere: some models reject
// a forced tool_choice, and some reject `thinking: { type: "disabled" }`.
// Whole IDs only, with an optional dated suffix: claude-sonnet-5 is a prefix
// of claude-sonnet-5-5.
const FORCED_TOOL_OK = /^claude-(haiku-5-5|haiku-4-5|sonnet-5)(-\d{8})?$/;

// Thinking tokens count toward max_tokens, so a tight limit can end a reply
// before any text is written. You only pay for tokens actually used, so a
// generous floor costs nothing extra.
const MIN_MAX_TOKENS = 4096;

/**
 * Build the request for whichever model is configured, so commands work the
 * same on Haiku, Sonnet, Opus or Fable.
 */
export function buildRequest(env, body) {
  const model = env.CLAUDE_MODEL || DEFAULT_MODEL;
  let system = body.system ? `${persona(env)}\n\n${body.system}` : persona(env);
  const request = { model, ...body, system, max_tokens: Math.max(body.max_tokens ?? 0, MIN_MAX_TOKENS) };

  const forced = body.tool_choice && ["tool", "any"].includes(body.tool_choice.type);
  if (forced && !FORCED_TOOL_OK.test(model)) {
    // Not known to take a forced tool call; ask for it in words instead.
    const name = body.tool_choice.name;
    request.tool_choice = { type: "auto" };
    request.system = `${system}\n\nRespond only by calling the ${name ? `${name} ` : ""}tool, with no other text.`;
  } else if (forced) {
    // Forced tool calls can't be combined with thinking, and filling in a form
    // doesn't need it.
    request.thinking = { type: "disabled" };
  }
  return request;
}

// A hung AI call has to fail while there's still time to say so. Slash
// commands share one deadline (`env.aiDeadline`, set by runCommand); other
// work, like the cron jobs, gets this long per call (or `env.aiTimeoutMs`).
export const AI_TIMEOUT_MS = 60_000;

export class AiTimeoutError extends Error {
  name = "AiTimeoutError";
}

/**
 * A copy of env whose AI calls must all finish within `ms` from now, or by
 * the earlier deadline it already has. Lets several calls share one budget.
 */
export function withAiDeadline(env, ms = env.aiTimeoutMs ?? AI_TIMEOUT_MS) {
  return { ...env, aiDeadline: Math.min(env.aiDeadline ?? Infinity, Date.now() + ms) };
}

export async function callClaude(env, body) {
  const timeoutMs = Math.min(env.aiTimeoutMs ?? AI_TIMEOUT_MS, (env.aiDeadline ?? Infinity) - Date.now());
  if (timeoutMs <= 0) throw new AiTimeoutError("AI request timed out before it started");
  await spendAiRequest(env);
  let message;
  try {
    const res = await fetch(API_URL, {
      method: "POST",
      headers: {
        "x-api-key": env.ANTHROPIC_API_KEY,
        "anthropic-version": API_VERSION,
        "content-type": "application/json",
      },
      body: JSON.stringify(buildRequest(env, body)),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`AI request failed (${res.status}): ${text.slice(0, 300)}`);
    }
    message = await res.json();
  } catch (err) {
    if (err?.name === "TimeoutError") throw new AiTimeoutError(`AI request timed out after ${Math.round(timeoutMs)}ms`);
    throw err;
  }
  if (message.stop_reason === "refusal") {
    throw new UserFacingError("I can't help with that one.");
  }
  return message;
}

/**
 * What the bot can actually do, from the real command list. Used by the chat
 * replies (/ask and @mentions) so they never offer features that don't exist.
 */
export function capabilities() {
  const commands = COMMANDS.map((c) => `/${c.name}: ${c.description}`).join("\n");
  return `Your slash commands:\n${commands}\nPeople can also @mention you in channels where /listen is on.
Only suggest these when they'd help. Don't offer anything else (no polls, image generation, voice, DMs or moderation).
You can search the web when a question needs current or specific facts; don't search for things you already know.
Don't research, profile or look up private individuals; topics, companies, places and public figures are fine.`;
}

/** Join the text blocks of a Claude response. */
export function textOf(message) {
  return message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("")
    .trim();
}

/**
 * Have Claude fill in a structured form instead of writing prose.
 * We force a single "tool" call and read its input back as plain JSON,
 * which is far more reliable than asking for JSON in the text.
 */
export async function extractStructured(env, { system, prompt, toolName, description, schema }) {
  const message = await callClaude(env, {
    max_tokens: 1024,
    system,
    messages: [{ role: "user", content: prompt }],
    tools: [{ name: toolName, description, input_schema: schema }],
    tool_choice: { type: "tool", name: toolName },
  });
  const call = message.content.find((block) => block.type === "tool_use" && block.name === toolName)
    ?? message.content.find((block) => block.type === "tool_use");
  if (!call) throw new Error("AI response was missing structured details");
  return call.input;
}

/** A sentence telling Claude what "now" is, so it can resolve "tomorrow at 6". */
export function describeNow(timeZone) {
  const now = new Date();
  const local = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "longOffset",
  }).format(now);
  return `It is currently ${local} in the ${timeZone} time zone (UTC: ${now.toISOString()}).`;
}

/**
 * Ask Claude to search the web and write an answer.
 * Returns the final text (written after the last search) and the sources it cited.
 */
export async function webSearch(env, { system, prompt, maxSearches = 4, maxTokens = 2048, location }) {
  const tool = { type: "web_search_20250305", name: "web_search", max_uses: maxSearches };
  if (location) tool.user_location = { type: "approximate", ...location };

  const messages = [{ role: "user", content: prompt }];
  let response;
  // All rounds share one deadline, so they can't add up past it.
  env = withAiDeadline(env);
  // Long searches can come back as "pause_turn"; send the partial answer
  // back unchanged so Claude can continue where it left off.
  for (let round = 0; round < 3; round++) {
    response = await callClaude(env, { max_tokens: maxTokens, system, tools: [tool], messages });
    if (response.stop_reason !== "pause_turn") break;
    messages.push({ role: "assistant", content: response.content });
  }

  const blocks = response.content;
  // Only keep the text written after the last search, which is the answer itself.
  const lastSearch = blocks.findLastIndex((b) => b.type === "web_search_tool_result");
  const answerBlocks = blocks.slice(lastSearch + 1).filter((b) => b.type === "text");
  let text = answerBlocks.map((b) => b.text).join("").trim();
  if (!text) text = textOf(response);
  if (!text) console.warn(`Web search returned no text (stop_reason: ${response.stop_reason})`);

  // Prefer the sources Claude actually cited; fall back to raw search results.
  const sources = new Map();
  for (const block of answerBlocks) {
    for (const citation of block.citations ?? []) {
      if (citation.url && !sources.has(citation.url)) sources.set(citation.url, citation.title);
    }
  }
  if (sources.size === 0) {
    for (const block of blocks) {
      if (block.type !== "web_search_tool_result" || !Array.isArray(block.content)) continue;
      for (const result of block.content) {
        if (result.url && !sources.has(result.url)) sources.set(result.url, result.title);
      }
    }
  }

  return { text, sources: [...sources].map(([url, title]) => ({ url, title })) };
}

/** A numbered list of source links that Discord won't unfurl into big previews. */
export function formatSources(sources, max = 8) {
  if (!sources.length) return "";
  const list = sources
    .slice(0, max)
    .map(({ url, title }, i) => {
      let label = title;
      if (!label) {
        try {
          label = new URL(url).hostname;
        } catch {
          label = url;
        }
      }
      label = label.replace(/[[\]]/g, "").slice(0, 80);
      return `${i + 1}. [${label}](<${url}>)`;
    })
    .join("\n");
  return `**Sources**\n${list}`;
}
