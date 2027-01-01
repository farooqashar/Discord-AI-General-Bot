CREATE TABLE IF NOT EXISTS yearly_wrapped_reads (
  channel_id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL,
  year INTEGER,
  created_by TEXT,
  since INTEGER NOT NULL,
  until INTEGER NOT NULL,
  state TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  claimed_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
