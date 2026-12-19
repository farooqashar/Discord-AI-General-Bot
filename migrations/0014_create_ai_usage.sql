-- Daily AI request counts per user, per server and in total (src/usage.js).
-- The bot also creates this table on first use, so applying this is optional.
CREATE TABLE IF NOT EXISTS ai_usage (
  day TEXT NOT NULL, -- UTC date (YYYY-MM-DD)
  scope TEXT NOT NULL, -- "user:<id>", "guild:<id>" or "total"
  count INTEGER NOT NULL,
  PRIMARY KEY (day, scope)
);
