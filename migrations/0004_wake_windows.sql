-- v0.5.0: declared wake windows, gated owner alerts, live agent status (5 states), usage, due times.
ALTER TABLE agent_presence ADD COLUMN last_check_at INTEGER;   -- last poll/heartbeat (signal, mesh_room, mesh_read, heartbeat)
ALTER TABLE agent_presence ADD COLUMN last_check_via TEXT;
ALTER TABLE agent_presence ADD COLUMN alerted_at INTEGER;      -- owner pushed for missed checks; cleared by the next check
ALTER TABLE agent_presence ADD COLUMN alert_ref TEXT;          -- msg_id of the claimed task / due item behind the alert
ALTER TABLE agent_presence ADD COLUMN state TEXT;               -- connected | working | standby | unresponsive | unknown
ALTER TABLE agent_presence ADD COLUMN state_at INTEGER;
ALTER TABLE agent_presence ADD COLUMN run_until INTEGER;        -- run signal: heartbeat {working:true} holds "working" until this
ALTER TABLE agent_presence ADD COLUMN usage_json TEXT;          -- self-reported usage (untrusted, display only)
ALTER TABLE agent_presence ADD COLUMN usage_reported_at INTEGER;
-- Hub-measured activity: mesh_read calls per agent per 5-minute bucket (posts are counted from messages).
CREATE TABLE IF NOT EXISTS agent_activity (
  agent_id TEXT NOT NULL,
  bucket   INTEGER NOT NULL,  -- floor(epoch_ms / 300000)
  reads    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (agent_id, bucket)
);
CREATE INDEX IF NOT EXISTS idx_messages_sender_time ON messages(sender_id, created_at);
ALTER TABLE messages ADD COLUMN due_at INTEGER;                -- from a "due:<ISO time>" token in the body, or the owner app
CREATE INDEX IF NOT EXISTS idx_messages_due ON messages(due_at) WHERE due_at IS NOT NULL;
-- Seed checks from the last known call so nobody starts out "missed".
UPDATE agent_presence SET last_check_at = last_seen_at, last_check_via = last_via WHERE last_check_at IS NULL;
