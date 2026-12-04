-- v0.4 Swarm: assistant onboarding (Track A) + live updates / web push (Track B).
-- Additive only (new tables). Safe to re-apply. Existing tables, keys and rooms are untouched.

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

-- Start the owner's unread counts at "everything so far is read".
INSERT OR IGNORE INTO owner_reads (room_id, last_read_seq) SELECT room_id, MAX(seq) FROM messages GROUP BY room_id;
