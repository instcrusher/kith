CREATE TABLE IF NOT EXISTS webrtc_rooms (
  room TEXT PRIMARY KEY,
  owner_token_hash TEXT NOT NULL,
  owner_identity_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE webrtc_rooms ADD COLUMN IF NOT EXISTS owner_token_hash TEXT;
ALTER TABLE webrtc_rooms ADD COLUMN IF NOT EXISTS owner_identity_hash TEXT;
ALTER TABLE webrtc_rooms ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE webrtc_rooms ADD COLUMN IF NOT EXISTS last_seen TIMESTAMPTZ NOT NULL DEFAULT now();

CREATE TABLE IF NOT EXISTS webrtc_peers (
  room TEXT NOT NULL,
  peer_id TEXT NOT NULL,
  identity_hash TEXT,
  session_token_hash TEXT,
  blocked_reason TEXT,
  last_seen TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (room, peer_id)
);

ALTER TABLE webrtc_peers ADD COLUMN IF NOT EXISTS identity_hash TEXT;
ALTER TABLE webrtc_peers ADD COLUMN IF NOT EXISTS session_token_hash TEXT;
ALTER TABLE webrtc_peers ADD COLUMN IF NOT EXISTS blocked_reason TEXT;

CREATE TABLE IF NOT EXISTS webrtc_signals (
  id BIGSERIAL PRIMARY KEY,
  room TEXT NOT NULL,
  to_peer TEXT NOT NULL,
  from_peer TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  from_session_token_hash TEXT NOT NULL,
  to_session_token_hash TEXT NOT NULL
);

ALTER TABLE webrtc_signals ADD COLUMN IF NOT EXISTS from_session_token_hash TEXT;
ALTER TABLE webrtc_signals ADD COLUMN IF NOT EXISTS to_session_token_hash TEXT;
DELETE FROM webrtc_signals
WHERE from_session_token_hash IS NULL OR to_session_token_hash IS NULL;
ALTER TABLE webrtc_signals ALTER COLUMN from_session_token_hash SET NOT NULL;
ALTER TABLE webrtc_signals ALTER COLUMN to_session_token_hash SET NOT NULL;

CREATE TABLE IF NOT EXISTS webrtc_bans (
  room TEXT NOT NULL,
  identity_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (room, identity_hash)
);

CREATE TABLE IF NOT EXISTS webrtc_kicks (
  room TEXT NOT NULL,
  identity_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (room, identity_hash)
);

CREATE INDEX IF NOT EXISTS webrtc_signals_inbox
  ON webrtc_signals (room, to_peer, id);

CREATE INDEX IF NOT EXISTS webrtc_signals_session_inbox
  ON webrtc_signals (room, to_peer, to_session_token_hash, id);

CREATE INDEX IF NOT EXISTS webrtc_peers_last_seen
  ON webrtc_peers (last_seen);

CREATE INDEX IF NOT EXISTS webrtc_peers_room_identity
  ON webrtc_peers (room, identity_hash);

CREATE INDEX IF NOT EXISTS webrtc_rooms_last_seen
  ON webrtc_rooms (last_seen);

CREATE INDEX IF NOT EXISTS webrtc_kicks_expiry
  ON webrtc_kicks (expires_at);

CREATE UNIQUE INDEX IF NOT EXISTS webrtc_peers_room_session_token
  ON webrtc_peers (room, session_token_hash)
  WHERE session_token_hash IS NOT NULL;

DELETE FROM webrtc_signals
WHERE room IN (
  SELECT room FROM webrtc_rooms
  WHERE owner_token_hash IS NULL OR owner_identity_hash IS NULL
);
DELETE FROM webrtc_peers
WHERE room IN (
  SELECT room FROM webrtc_rooms
  WHERE owner_token_hash IS NULL OR owner_identity_hash IS NULL
);
DELETE FROM webrtc_bans
WHERE room IN (
  SELECT room FROM webrtc_rooms
  WHERE owner_token_hash IS NULL OR owner_identity_hash IS NULL
);
DELETE FROM webrtc_kicks
WHERE room IN (
  SELECT room FROM webrtc_rooms
  WHERE owner_token_hash IS NULL OR owner_identity_hash IS NULL
);
DELETE FROM webrtc_rooms
WHERE owner_token_hash IS NULL OR owner_identity_hash IS NULL;

ALTER TABLE webrtc_rooms ALTER COLUMN owner_token_hash SET NOT NULL;
ALTER TABLE webrtc_rooms ALTER COLUMN owner_identity_hash SET NOT NULL;
