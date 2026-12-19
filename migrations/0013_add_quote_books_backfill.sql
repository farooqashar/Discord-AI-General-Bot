-- How far back the Quote Book's history import has got (oldest message read,
-- or "done"), and when it was last attempted so one broken channel can't stall
-- other servers. The bot also adds these columns on first use, so applying
-- this is optional.
ALTER TABLE quote_books ADD COLUMN backfill_before TEXT;
ALTER TABLE quote_books ADD COLUMN backfill_attempted_at INTEGER;
