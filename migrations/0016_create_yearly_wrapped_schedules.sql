CREATE TABLE IF NOT EXISTS yearly_wrapped_schedules (
  channel_id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL,
  year INTEGER,
  send_at INTEGER NOT NULL,
  created_by TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
