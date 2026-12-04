-- v0.2.1: task closing. Apply ONCE to databases created from the v0.2.0 schema.
-- (Fresh databases already get these columns from schema.sql.)
ALTER TABLE messages ADD COLUMN task_status TEXT CHECK (task_status IS NULL OR task_status IN ('done','conflict'));
ALTER TABLE messages ADD COLUMN closed_at INTEGER;
