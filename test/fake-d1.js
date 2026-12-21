import { DatabaseSync } from "node:sqlite";

/** Lets a test's hand-written fake D1 ignore the daily AI usage counters (src/usage.js), so every AI request is allowed. */
export function allowAiUsage(db) {
  const prepare = db.prepare;
  db.prepare = (sql) => {
    if (!sql.includes("ai_usage")) return prepare.call(db, sql);
    const stmt = { run: async () => ({ meta: { changes: 1 } }), all: async () => ({ results: [] }), first: async () => null };
    return { ...stmt, bind: () => stmt };
  };
  return db;
}

/** A real in-memory SQLite database behind D1's prepare/bind/run/all/first API. */
export function sqliteD1() {
  const sqlite = new DatabaseSync(":memory:");
  const stmt = (sql, args = []) => ({
    run: async () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) } }),
    all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
    first: async () => sqlite.prepare(sql).get(...args) ?? null,
  });
  return {
    sqlite,
    prepare: (sql) => ({ ...stmt(sql), bind: (...args) => stmt(sql, args) }),
    batch: async (stmts) => {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
  };
}
