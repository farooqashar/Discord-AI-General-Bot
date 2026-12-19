-- How far back the Quote Book's history import has got (oldest message read,
-- or "done"), so it imports a channel's whole history over several runs.
-- The bot also adds this column on first use, so applying this is optional.
ALTER TABLE quote_books ADD COLUMN backfill_before TEXT;
