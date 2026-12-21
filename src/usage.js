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

// One CREATE per database, even when many AI requests start at once.
const ensured = new WeakMap();

function ensureTable(db) {
  if (!ensured.has(db)) {
    // Forget a failed check so the next request tries again.
    ensured.set(db, createTable(db).catch((err) => {
      ensured.delete(db);
      throw err;
    }));
  }
  return ensured.get(db);
}

async function createTable(db) {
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
}

function limitOf(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

const today = () => new Date().toISOString().slice(0, 10);

export const totalDailyLimit = (env) => limitOf(env.AI_DAILY_LIMIT_TOTAL, DEFAULT_LIMITS.total);

/** Who an AI request counts against, narrowest first. */
export function usageScopes(env) {
  const scopes = [];
  const { userId, guildId, extra } = env.aiUsage ?? {};
  if (userId) {
    const limit = limitOf(env.AI_DAILY_LIMIT_PER_USER, DEFAULT_LIMITS.user);
    scopes.push({ scope: `user:${userId}`, limit, message: `You've reached today's limit of ${limit} AI requests. It resets at midnight UTC.` });
  }
  if (guildId) {
    const limit = limitOf(env.AI_DAILY_LIMIT_PER_SERVER, DEFAULT_LIMITS.server);
    scopes.push({ scope: `guild:${guildId}`, limit, message: `This server has reached today's limit of ${limit} AI requests. It resets at midnight UTC.` });
  }
  if (extra) scopes.push(...extra);
  const limit = totalDailyLimit(env);
  scopes.push({ scope: "total", limit, message: "I've used up today's AI budget. Try again tomorrow." });
  return scopes;
}

/**
 * Count one AI request, or throw AiLimitError if any cap is already reached.
 * All counts go up together in one statement, and only while every one is
 * under its cap, so parallel requests can't overshoot and a refused request
 * uses up nothing.
 */
export async function spendAiRequest(env) {
  // Every deployment has the D1 binding (wrangler.toml); only unit tests run without one.
  if (!env.DB) return;
  await ensureTable(env.DB);
  const day = today();
  const scopes = usageScopes(env);
  const { meta } = await env.DB.prepare(
    `WITH caps(scope, cap) AS (VALUES ${scopes.map(() => "(?, ?)").join(", ")})
     INSERT INTO ai_usage (day, scope, count)
     SELECT ?, scope, 1 FROM caps
     WHERE NOT EXISTS (
       SELECT 1 FROM ai_usage u JOIN caps c ON u.scope = c.scope WHERE u.day = ? AND u.count >= c.cap
     )
     ON CONFLICT(day, scope) DO UPDATE SET count = count + 1`,
  )
    .bind(...scopes.flatMap(({ scope, limit }) => [scope, limit]), day, day)
    .run();
  if (meta?.changes) return;
  const { results } = await env.DB.prepare(
    `SELECT scope, count FROM ai_usage WHERE day = ? AND scope IN (${scopes.map(() => "?").join(", ")})`,
  )
    .bind(day, ...scopes.map(({ scope }) => scope))
    .all();
  const counts = new Map(results.map((r) => [r.scope, r.count]));
  const full = scopes.find(({ scope, limit }) => (counts.get(scope) ?? 0) >= limit) ?? scopes[scopes.length - 1];
  throw new AiLimitError(full.message);
}

/**
 * Check whether any daily AI cap is already reached without spending a request.
 * Throws AiLimitError if a cap is full.
 */
export async function checkAiLimit(env) {
  if (!env.DB) return;
  await ensureTable(env.DB);
  const day = today();
  const scopes = usageScopes(env);
  const { results } = await env.DB.prepare(
    `SELECT scope, count FROM ai_usage WHERE day = ? AND scope IN (${scopes.map(() => "?").join(", ")})`,
  )
    .bind(day, ...scopes.map(({ scope }) => scope))
    .all();
  const counts = new Map(results.map((r) => [r.scope, r.count]));
  const full = scopes.find(({ scope, limit }) => (counts.get(scope) ?? 0) >= limit);
  if (full) throw new AiLimitError(full.message);
}

/**
 * Claim today's one-time over-cap notice for `key` (e.g. "user:<id>").
 * Returns true the first time today and false on later calls until midnight UTC.
 */
export async function claimLimitNotice(env, key) {
  if (!env.DB) return true;
  await ensureTable(env.DB);
  const { meta } = await env.DB.prepare(
    "INSERT OR IGNORE INTO ai_usage (day, scope, count) VALUES (?, ?, 1)",
  )
    .bind(today(), `notice:${key}`)
    .run();
  return Boolean(meta?.changes);
}

/** Release today's over-cap notice claim if sending the reply failed. */
export async function releaseLimitNotice(env, key) {
  if (!env.DB) return;
  await ensureTable(env.DB);
  await env.DB.prepare("DELETE FROM ai_usage WHERE day = ? AND scope = ?")
    .bind(today(), `notice:${key}`)
    .run();
}

/** Is the bot allowed to work here? Set ALLOWED_GUILD_IDS to limit it to your own servers. */
export function guildAllowed(env, guildId) {
  const allowed = String(env.ALLOWED_GUILD_IDS ?? "").split(",").map((id) => id.trim()).filter(Boolean);
  return !allowed.length || allowed.includes(guildId);
}

/** Drop counts older than a week. Runs from the 5-minute cron. */
export async function pruneAiUsage(env) {
  if (!env.DB) return;
  await ensureTable(env.DB);
  const cutoff = new Date(Date.now() - KEEP_DAYS * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  await env.DB.prepare("DELETE FROM ai_usage WHERE day < ?").bind(cutoff).run();
}
