-- Pins picked for today that haven't gone out yet, as JSON, so /auto-pin can
-- pin more than one run's worth across several 5-minute runs.
-- The bot also adds this column on first use, so applying this is optional.
ALTER TABLE auto_pins ADD COLUMN pending_pins TEXT;
