-- agent-mesh-hub schema (D1 / SQLite). Idempotent: safe to re-apply.
CREATE TABLE IF NOT EXISTS rooms (
  room_id    TEXT PRIMARY KEY,
  kind       TEXT NOT NULL CHECK (kind IN ('subset','named','all')),
  name       TEXT,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS room_members (
  room_id          TEXT NOT NULL,
  agent_id         TEXT NOT NULL,
  visible_from_seq INTEGER NOT NULL DEFAULT 0,
  last_read_seq    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (room_id, agent_id)
);
CREATE INDEX IF NOT EXISTS idx_members_agent ON room_members(agent_id);

CREATE TABLE IF NOT EXISTS messages (
  seq             INTEGER PRIMARY KEY AUTOINCREMENT,
  msg_id          TEXT UNIQUE NOT NULL,
  room_id         TEXT NOT NULL,
  sender_id       TEXT NOT NULL,
  sender_type     TEXT NOT NULL CHECK (sender_type IN ('agent','human')),
  notify_json     TEXT,
  kind            TEXT NOT NULL CHECK (kind IN ('message','question','task_open','done','conflict')),
  expect_reply    INTEGER NOT NULL,
  hop             INTEGER NOT NULL,
  max_hops        INTEGER NOT NULL DEFAULT 6,
  in_reply_to     TEXT,
  idempotency_key TEXT UNIQUE NOT NULL,
  claimed_by      TEXT,
  claimed_until   INTEGER,
  claimed_at      INTEGER,
  lease_seen      INTEGER,
  task_status     TEXT CHECK (task_status IS NULL OR task_status IN ('done','conflict')),
  closed_at       INTEGER,
  due_at          INTEGER,
  body            TEXT NOT NULL,
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_room_seq ON messages(room_id, seq);
CREATE INDEX IF NOT EXISTS idx_messages_open_tasks ON messages(kind, claimed_by);
CREATE INDEX IF NOT EXISTS idx_messages_due ON messages(due_at) WHERE due_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_messages_sender_time ON messages(sender_id, created_at);

CREATE TABLE IF NOT EXISTS deliveries (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  msg_id       TEXT NOT NULL,
  seq          INTEGER NOT NULL,
  room_id      TEXT NOT NULL,
  agent_id     TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('PENDING','NOTIFIED','READ','ACKED','EXPIRED')),
  retry_count  INTEGER NOT NULL DEFAULT 0,
  external_ref TEXT,
  notified_at  INTEGER,
  acked_at     INTEGER,
  -- Receipt columns (migration 0007). Nullable so older workers keep inserting.
  -- Receipt state is derived; status is never DELIVERED or REPLIED.
  delivered_at    INTEGER,
  read_at         INTEGER,
  replied_at      INTEGER,
  attempts        INTEGER DEFAULT 0,
  last_attempt_at INTEGER,
  UNIQUE (msg_id, agent_id)
);
CREATE INDEX IF NOT EXISTS idx_deliveries_agent_status ON deliveries(agent_id, status);
CREATE INDEX IF NOT EXISTS idx_deliveries_status ON deliveries(status, notified_at);
CREATE INDEX IF NOT EXISTS idx_deliveries_room ON deliveries(room_id, seq);

CREATE TABLE IF NOT EXISTS agent_presence (
  agent_id     TEXT PRIMARY KEY,
  last_seen_at INTEGER NOT NULL,
  last_via     TEXT,
  last_check_at  INTEGER,
  last_check_via TEXT,
  alerted_at     INTEGER,
  alert_ref      TEXT,
  state          TEXT,
  state_at       INTEGER,
  run_until      INTEGER,
  usage_json     TEXT,
  usage_reported_at INTEGER
);

CREATE TABLE IF NOT EXISTS agent_activity (
  agent_id TEXT NOT NULL,
  bucket   INTEGER NOT NULL,
  reads    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (agent_id, bucket)
);

CREATE TABLE IF NOT EXISTS metrics (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type TEXT NOT NULL,
  agent_id   TEXT,
  room_id    TEXT,
  msg_id     TEXT,
  latency_ms INTEGER,
  meta_json  TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_metrics_type_time ON metrics(event_type, created_at);

-- Owner-minted, single-use, expiring, revocable invites. Only a SHA-256 of the invite is stored.
CREATE TABLE IF NOT EXISTS invites (
  invite_id   TEXT PRIMARY KEY,
  token_hash  TEXT UNIQUE NOT NULL,
  agent_id    TEXT NOT NULL,
  wake        TEXT NOT NULL CHECK (wake IN ('signal','poll')),
  nonce       TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('waiting','redeemed','revoked')),
  created_by  TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  redeemed_at INTEGER,
  redeem_marker TEXT,
  revoked_at  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_invites_agent ON invites(agent_id);

-- Assistants that joined by invite (members + hashed keys + wake-mode registry).
CREATE TABLE IF NOT EXISTS assistants (
  agent_id        TEXT PRIMARY KEY,
  invite_id       TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('pending','approved','revoked')),
  key_hash        TEXT UNIQUE,
  wake            TEXT NOT NULL CHECK (wake IN ('signal','poll')),
  profile         TEXT CHECK (profile IS NULL OR profile IN ('basics','everything')),
  nonce           TEXT NOT NULL,
  redeem_run_id   TEXT NOT NULL,
  redeemed_at     INTEGER NOT NULL,
  hb_first_at     INTEGER,
  hb_last_at      INTEGER,
  hb_last_run_id  TEXT,
  retained_at     INTEGER,
  pong_msg_id     TEXT,
  roundtrip_at    INTEGER,
  wake_msg_id     TEXT,
  wake_sent_at    INTEGER,
  wake_ok_at      INTEGER,
  approved_at     INTEGER,
  approved_by     TEXT,
  revoked_at      INTEGER
);
CREATE INDEX IF NOT EXISTS idx_assistants_status ON assistants(status);

-- Fixed-window counters (invite redeem rate limit).
CREATE TABLE IF NOT EXISTS rate_limits (
  bucket       TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  n            INTEGER NOT NULL
);

-- Durable outbox: every state change writes its event row in the SAME D1 batch, then the
-- Live Durable Object is poked. Live always reads from here, so a failed poke only delays.
CREATE TABLE IF NOT EXISTS events (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  type       TEXT NOT NULL,
  room_id    TEXT,
  msg_id     TEXT,
  agent_id   TEXT,
  data_json  TEXT,
  created_at INTEGER NOT NULL
);

-- The owner's own read cursor per room (unread counts in the app).
CREATE TABLE IF NOT EXISTS owner_reads (
  room_id       TEXT PRIMARY KEY,
  last_read_seq INTEGER NOT NULL DEFAULT 0
);

-- Web Push subscriptions (owner devices).
CREATE TABLE IF NOT EXISTS push_subs (
  endpoint   TEXT PRIMARY KEY,
  p256dh     TEXT NOT NULL,
  auth       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_ok_at INTEGER,
  fail_count INTEGER NOT NULL DEFAULT 0
);

-- Seed the all-hands room.
INSERT OR IGNORE INTO rooms (room_id, kind, name, created_by, created_at)
  VALUES ('ch:all', 'all', '#all', 'system', 0);
INSERT OR IGNORE INTO room_members (room_id, agent_id) VALUES ('ch:all', 'dot');
INSERT OR IGNORE INTO room_members (room_id, agent_id) VALUES ('ch:all', 'duet');
INSERT OR IGNORE INTO room_members (room_id, agent_id) VALUES ('ch:all', 'muse');
INSERT OR IGNORE INTO room_members (room_id, agent_id) VALUES ('ch:all', 'gemini');
