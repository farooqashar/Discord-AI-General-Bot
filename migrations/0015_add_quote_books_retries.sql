-- Retry counters for Quote Book sync and history import, so batches whose AI
-- check always fails are skipped after 3 tries instead of burning daily budget.
-- The bot also adds these columns on first use, so applying this is optional.
ALTER TABLE quote_books ADD COLUMN backfill_tries INTEGER NOT NULL DEFAULT 0;
ALTER TABLE quote_books ADD COLUMN sync_tries INTEGER NOT NULL DEFAULT 0;
