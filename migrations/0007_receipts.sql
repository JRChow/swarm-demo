-- Phase 1 receipts. Additive only. Apply once, before the worker that reads these columns.
-- Comes after 0004_wake_windows, 0005_claims_feed and 0006_backfill_claimed_at.
--
-- deliveries.status CHECK stays PENDING, NOTIFIED, READ, ACKED, EXPIRED. SQLite cannot
-- widen a CHECK without rebuilding the table, so this migration does not. Receipt state
-- is derived from the new columns (see deliveryView): replied_at, read_at / READ / ACKED,
-- delivered_at, else EXPIRED or sent. NOTIFIED remains the internal "doorbell rang" state.
--
-- For Jingran's deploy session: the previous worker never names these columns. Adding
-- them with no NOT NULL (attempts defaults to 0) leaves every existing INSERT and UPDATE valid.

ALTER TABLE deliveries ADD COLUMN delivered_at INTEGER;
ALTER TABLE deliveries ADD COLUMN read_at INTEGER;
ALTER TABLE deliveries ADD COLUMN replied_at INTEGER;
ALTER TABLE deliveries ADD COLUMN attempts INTEGER DEFAULT 0;
ALTER TABLE deliveries ADD COLUMN last_attempt_at INTEGER;
