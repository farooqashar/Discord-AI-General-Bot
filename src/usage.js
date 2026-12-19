// Daily caps on AI requests, so nobody can run up the Anthropic bill.
//
// Every request to Anthropic counts once against the total for the day, and,
// when a person caused it (a slash command or an @mention), against that
// person and that server too. Counts reset at midnight UTC. Change the caps
// with AI_DAILY_LIMIT_PER_USER, AI_DAILY_LIMIT_PER_SERVER and
// AI_DAILY_LIMIT_TOTAL in wrangler.toml.

import { UserFacingError } from "./discord.js";

export const DEFAULT_LIMITS = { user: 50, server: 300, total: 1500 };
const KEEP_DAYS = 7;

export class AiLimitError extends UserFacingError {
  name = "AiLimitError";
}

const ensured = new WeakSet();

async function ensureTable(db) {
  if (ensured.has(db)) return;
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS ai_usage (
         day TEXT NOT NULL,
         scope TEXT NOT NULL,
         count INTEGER NOT NULL,
         PRIMARY KEY (day, scope)
       )`,
    )
    .run();
  ensured.add(db);
}

function limitOf(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

const today = () => new Date().toISOString().slice(0, 10);

/** Who an AI request counts against, narrowest first. */
export function usageScopes(env) {
  const scopes = [];
  const { userId, guildId } = env.aiUsage ?? {};
  if (userId) {
    const limit = limitOf(env.AI_DAILY_LIMIT_PER_USER, DEFAULT_LIMITS.user);
    scopes.push({ scope: `user:${userId}`, limit, message: `You've reached today's limit of ${limit} AI requests. It resets at midnight UTC.` });
  }
  if (guildId) {
    const limit = limitOf(env.AI_DAILY_LIMIT_PER_SERVER, DEFAULT_LIMITS.server);
    scopes.push({ scope: `guild:${guildId}`, limit, message: `This server has reached today's limit of ${limit} AI requests. It resets at midnight UTC.` });
  }
  const limit = limitOf(env.AI_DAILY_LIMIT_TOTAL, DEFAULT_LIMITS.total);
  scopes.push({ scope: "total", limit, message: "I've used up today's AI budget. Try again tomorrow." });
  return scopes;
}

/**
 * Count one AI request, or throw AiLimitError if any cap is already reached.
 * Each count only goes up while it is under its cap, in one statement, so
 * parallel requests can't overshoot, and a refused request doesn't use up
 * the wider caps.
 */
export async function spendAiRequest(env) {
  // Every deployment has the D1 binding (wrangler.toml); only unit tests run without one.
  if (!env.DB) return;
  await ensureTable(env.DB);
  const day = today();
  for (const { scope, limit, message } of usageScopes(env)) {
    const { meta } = await env.DB.prepare(
      `INSERT INTO ai_usage (day, scope, count) VALUES (?, ?, 1)
       ON CONFLICT(day, scope) DO UPDATE SET count = count + 1 WHERE count < ?`,
    )
      .bind(day, scope, limit)
      .run();
    if (!meta?.changes) throw new AiLimitError(message);
  }
}

/** Drop counts older than a week. Runs from the 5-minute cron. */
export async function pruneAiUsage(env) {
  if (!env.DB) return;
  await ensureTable(env.DB);
  const cutoff = new Date(Date.now() - KEEP_DAYS * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  await env.DB.prepare("DELETE FROM ai_usage WHERE day < ?").bind(cutoff).run();
}
