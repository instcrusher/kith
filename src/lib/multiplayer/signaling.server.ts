import { createHash } from "node:crypto";
import { z } from "zod";
import { dbSource, getSql, type Sql } from "@/lib/db";
import type { PeerRow, RtcPollResponse, SignalRow } from "./p2p";

const ID = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const ROOM_CODE = z.string().regex(/^KITH-[A-HJ-NP-Z2-9]{8}$/);
const SECRET_TOKEN = z.string().regex(/^[a-f0-9]{64}$/);
const signalSchema = z.object({
  op: z.literal("signal"),
  room: ROOM_CODE,
  from: ID,
  to: ID,
  sessionToken: SECRET_TOKEN,
  kind: z.enum(["offer", "answer", "ice"]),
  payload: z.unknown().refine(
    (value) => value !== undefined && JSON.stringify(value).length <= 32_768,
    { message: "payload must be JSON and no larger than 32 KiB" },
  ),
});
const createRoomSchema = z.object({
  op: z.literal("create_room"),
  room: ROOM_CODE,
  peer: ID,
  roomIdentityId: SECRET_TOKEN,
  sessionToken: SECRET_TOKEN,
  ownerToken: SECRET_TOKEN,
});
const joinRoomSchema = z.object({
  op: z.literal("join_room"),
  room: ROOM_CODE,
  peer: ID,
  roomIdentityId: SECRET_TOKEN,
  sessionToken: SECRET_TOKEN,
  ownerToken: SECRET_TOKEN.optional(),
});
const leaveSchema = z.object({
  op: z.literal("leave"),
  room: ROOM_CODE,
  peer: ID,
  sessionToken: SECRET_TOKEN,
});
const moderateSchema = z.object({
  op: z.literal("moderate"),
  room: ROOM_CODE,
  peer: ID,
  target: ID,
  sessionToken: SECRET_TOKEN,
  ownerToken: SECRET_TOKEN,
  action: z.enum(["kick", "ban"]),
});
const postSchema = z.discriminatedUnion("op", [
  signalSchema,
  createRoomSchema,
  joinRoomSchema,
  leaveSchema,
  moderateSchema,
]);

const PEER_TTL_SECONDS = 30;
const SIGNAL_TTL_SECONDS = 60;
const KICK_TTL_SECONDS = 30;
const ROOM_TTL_SECONDS = 30 * 24 * 60 * 60;
const ROOM_LIMIT = 50;
const PRUNE_INTERVAL_MS = 30_000;

const globalRef = globalThis as typeof globalThis & {
  __rtcSchemaPromise__?: Promise<void>;
  __rtcPrunePromise__?: Promise<void>;
  __rtcLastPruneAt__?: number;
};

function ensureSchema(sql: Sql): Promise<void> {
  globalRef.__rtcSchemaPromise__ ??= (async () => {
    await sql.query(`CREATE TABLE IF NOT EXISTS webrtc_rooms (
      room TEXT PRIMARY KEY,
      owner_token_hash TEXT NOT NULL,
      owner_identity_hash TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_seen TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
    await sql.query("ALTER TABLE webrtc_rooms ADD COLUMN IF NOT EXISTS owner_token_hash TEXT");
    await sql.query("ALTER TABLE webrtc_rooms ADD COLUMN IF NOT EXISTS owner_identity_hash TEXT");
    await sql.query("ALTER TABLE webrtc_rooms ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now()");
    await sql.query("ALTER TABLE webrtc_rooms ADD COLUMN IF NOT EXISTS last_seen TIMESTAMPTZ NOT NULL DEFAULT now()");
    await sql.query(`CREATE TABLE IF NOT EXISTS webrtc_peers (
      room TEXT NOT NULL,
      peer_id TEXT NOT NULL,
      identity_hash TEXT,
      session_token_hash TEXT,
      blocked_reason TEXT,
      last_seen TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (room, peer_id)
    )`);
    await sql.query("ALTER TABLE webrtc_peers ADD COLUMN IF NOT EXISTS identity_hash TEXT");
    await sql.query("ALTER TABLE webrtc_peers ADD COLUMN IF NOT EXISTS session_token_hash TEXT");
    await sql.query("ALTER TABLE webrtc_peers ADD COLUMN IF NOT EXISTS blocked_reason TEXT");
    await sql.query(`CREATE TABLE IF NOT EXISTS webrtc_signals (
      id BIGSERIAL PRIMARY KEY,
      room TEXT NOT NULL,
      to_peer TEXT NOT NULL,
      from_peer TEXT NOT NULL,
      kind TEXT NOT NULL,
      payload JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      from_session_token_hash TEXT NOT NULL,
      to_session_token_hash TEXT NOT NULL
    )`);
    await sql.query("ALTER TABLE webrtc_signals ADD COLUMN IF NOT EXISTS from_session_token_hash TEXT");
    await sql.query("ALTER TABLE webrtc_signals ADD COLUMN IF NOT EXISTS to_session_token_hash TEXT");
    await sql.query("DELETE FROM webrtc_signals WHERE from_session_token_hash IS NULL OR to_session_token_hash IS NULL");
    await sql.query("ALTER TABLE webrtc_signals ALTER COLUMN from_session_token_hash SET NOT NULL");
    await sql.query("ALTER TABLE webrtc_signals ALTER COLUMN to_session_token_hash SET NOT NULL");
    await sql.query(`CREATE TABLE IF NOT EXISTS webrtc_bans (
      room TEXT NOT NULL,
      identity_hash TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (room, identity_hash)
    )`);
    await sql.query(`CREATE TABLE IF NOT EXISTS webrtc_kicks (
      room TEXT NOT NULL,
      identity_hash TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      expires_at TIMESTAMPTZ NOT NULL,
      PRIMARY KEY (room, identity_hash)
    )`);
    await sql.query("CREATE INDEX IF NOT EXISTS webrtc_signals_inbox ON webrtc_signals (room, to_peer, id)");
    await sql.query("CREATE INDEX IF NOT EXISTS webrtc_signals_session_inbox ON webrtc_signals (room, to_peer, to_session_token_hash, id)");
    await sql.query("CREATE INDEX IF NOT EXISTS webrtc_peers_last_seen ON webrtc_peers (last_seen)");
    await sql.query("CREATE INDEX IF NOT EXISTS webrtc_peers_room_identity ON webrtc_peers (room, identity_hash)");
    await sql.query("CREATE INDEX IF NOT EXISTS webrtc_rooms_last_seen ON webrtc_rooms (last_seen)");
    await sql.query("CREATE INDEX IF NOT EXISTS webrtc_kicks_expiry ON webrtc_kicks (expires_at)");
    await sql.query(`CREATE UNIQUE INDEX IF NOT EXISTS webrtc_peers_room_session_token
      ON webrtc_peers (room, session_token_hash)
      WHERE session_token_hash IS NOT NULL`);
    for (const table of ["webrtc_signals", "webrtc_peers", "webrtc_bans", "webrtc_kicks"]) {
      await sql.query(`DELETE FROM ${table} WHERE room IN (
        SELECT room FROM webrtc_rooms
        WHERE owner_token_hash IS NULL OR owner_identity_hash IS NULL
      )`);
    }
    await sql.query("DELETE FROM webrtc_rooms WHERE owner_token_hash IS NULL OR owner_identity_hash IS NULL");
    await sql.query(`UPDATE webrtc_rooms SET created_at = COALESCE(created_at, now()),
      last_seen = COALESCE(last_seen, now()) WHERE created_at IS NULL OR last_seen IS NULL`);
    await sql.query("ALTER TABLE webrtc_rooms ALTER COLUMN owner_token_hash SET NOT NULL");
    await sql.query("ALTER TABLE webrtc_rooms ALTER COLUMN owner_identity_hash SET NOT NULL");
    await sql.query("ALTER TABLE webrtc_rooms ALTER COLUMN created_at SET NOT NULL");
    await sql.query("ALTER TABLE webrtc_rooms ALTER COLUMN last_seen SET NOT NULL");
  })().catch((error) => {
    globalRef.__rtcSchemaPromise__ = undefined;
    throw error;
  });
  return globalRef.__rtcSchemaPromise__;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function fail(code: string, message: string, status: number): Response {
  return json({ error: code, code, message }, status);
}

function databaseUnavailable(): boolean {
  const isVercel = typeof process !== "undefined" &&
    (process.env.VERCEL === "1" || Boolean(process.env.VERCEL_ENV));
  return isVercel && dbSource === "pglite";
}

function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function hashRoomIdentity(room: string, roomIdentityId: string): string {
  return createHash("sha256").update(`${room}\u0000${roomIdentityId}`, "utf8").digest("hex");
}

async function prune(sql: Sql): Promise<void> {
  const now = Date.now();
  if (globalRef.__rtcLastPruneAt__ && now - globalRef.__rtcLastPruneAt__ < PRUNE_INTERVAL_MS) return;
  globalRef.__rtcPrunePromise__ ??= (async () => {
    await Promise.all([
      sql.query(
        `DELETE FROM webrtc_signals
         WHERE created_at < now() - make_interval(secs => $1)`,
        [SIGNAL_TTL_SECONDS],
      ),
      sql.query(
        `DELETE FROM webrtc_peers
         WHERE last_seen < now() - make_interval(secs => $1)
            OR identity_hash IS NULL
            OR session_token_hash IS NULL`,
        [PEER_TTL_SECONDS],
      ),
      sql.query("DELETE FROM webrtc_kicks WHERE expires_at <= now()"),
    ]);
    await sql.query(
      `WITH stale_rooms AS MATERIALIZED (
         SELECT room FROM webrtc_rooms
         WHERE last_seen < now() - make_interval(secs => $1)
       ), removed_signals AS (
         DELETE FROM webrtc_signals WHERE room IN (SELECT room FROM stale_rooms)
         RETURNING room
       ), removed_peers AS (
         DELETE FROM webrtc_peers WHERE room IN (SELECT room FROM stale_rooms)
         RETURNING room
       ), removed_bans AS (
         DELETE FROM webrtc_bans WHERE room IN (SELECT room FROM stale_rooms)
         RETURNING room
       ), removed_kicks AS (
         DELETE FROM webrtc_kicks WHERE room IN (SELECT room FROM stale_rooms)
         RETURNING room
       )
       DELETE FROM webrtc_rooms WHERE room IN (SELECT room FROM stale_rooms)`,
      [ROOM_TTL_SECONDS],
    );
    globalRef.__rtcLastPruneAt__ = Date.now();
  })().finally(() => {
    globalRef.__rtcPrunePromise__ = undefined;
  });
  await globalRef.__rtcPrunePromise__;
}

async function handleGet(request: Request, url: URL): Promise<Response> {
  const parsed = z.object({
    room: ROOM_CODE,
    peer: ID,
    since: z.coerce.number().int().min(0).default(0),
  }).safeParse({
    room: url.searchParams.get("room"),
    peer: url.searchParams.get("peer"),
    since: url.searchParams.get("since") ?? 0,
  });
  if (!parsed.success) return fail("invalid_query", "Invalid room poll request.", 400);

  const identityId = SECRET_TOKEN.safeParse(request.headers.get("x-kith-room-identity"));
  const sessionToken = SECRET_TOKEN.safeParse(request.headers.get("x-kith-session-token"));
  if (!identityId.success || !sessionToken.success) {
    return fail("client_update_required", "Reload Kith Talk to join this room.", 400);
  }
  const { room, peer, since } = parsed.data;
  const identityHash = hashRoomIdentity(room, identityId.data);
  const sessionTokenHash = hashToken(sessionToken.data);
  const sql = await getSql();
  await ensureSchema(sql);
  await prune(sql);

  const membership = await sql.query<{
    room_exists: boolean;
    identity_hash: string | null;
    blocked_reason: string | null;
    peer_active: boolean;
  }>(
    `WITH room_lock AS MATERIALIZED (
       SELECT pg_advisory_xact_lock(hashtextextended($1, 0))
     ), room_state AS MATERIALIZED (
       SELECT EXISTS (
         SELECT 1 FROM webrtc_rooms
         WHERE room = $1 AND last_seen > now() - make_interval(secs => $5)
       ) AS room_exists
       FROM room_lock
     ), session_state AS MATERIALIZED (
       SELECT identity_hash, blocked_reason
       FROM webrtc_peers, room_lock
       WHERE room = $1 AND peer_id = $2 AND session_token_hash = $4
         AND last_seen > now() - make_interval(secs => $6)
       FOR UPDATE
     ), updated_peer AS (
       UPDATE webrtc_peers AS p SET last_seen = now()
       FROM session_state AS s, room_lock
       WHERE p.room = $1 AND p.peer_id = $2
         AND p.identity_hash = $3 AND p.session_token_hash = $4
         AND p.blocked_reason IS NULL
       RETURNING p.peer_id
     )
     SELECT room_state.room_exists,
       (SELECT identity_hash FROM session_state LIMIT 1) AS identity_hash,
       (SELECT blocked_reason FROM session_state LIMIT 1) AS blocked_reason,
       EXISTS (SELECT 1 FROM updated_peer) AS peer_active
     FROM room_state`,
    [room, peer, identityHash, sessionTokenHash, ROOM_TTL_SECONDS, PEER_TTL_SECONDS],
  );
  const state = membership[0];
  if (!state?.room_exists) return fail("room_not_found", "This room is invalid or has expired.", 404);
  if (!state.identity_hash || state.identity_hash !== identityHash) {
    return fail("invalid_session", "This room session is no longer valid. Rejoin using the invite.", 403);
  }
  if (state.blocked_reason === "ban") {
    return fail("room_banned", "This browser identity is banned from this room.", 403);
  }
  if (state.blocked_reason === "kick") {
    return fail("room_kicked", "The room owner removed this browser identity. Try rejoining in 30 seconds.", 410);
  }
  if (!state.peer_active) {
    return fail("invalid_session", "This room session is no longer active. Rejoin using the invite.", 403);
  }

  await sql.query(
    `UPDATE webrtc_rooms SET last_seen = now()
     WHERE room = $1 AND last_seen < now() - interval '5 minutes'`,
    [room],
  );
  const [rosterRows, signalRows] = await Promise.all([
    sql.query<{ peer_id: string }>(
      `SELECT peer_id FROM webrtc_peers
       WHERE room = $1 AND blocked_reason IS NULL
         AND last_seen > now() - make_interval(secs => $2)
       ORDER BY peer_id LIMIT $3`,
      [room, PEER_TTL_SECONDS, ROOM_LIMIT],
    ),
    sql.query<{
      id: number;
      from_peer: string;
      kind: SignalRow["kind"];
      payload: unknown;
    }>(
      `SELECT s.id, s.from_peer, s.kind, s.payload FROM webrtc_signals AS s
       WHERE s.room = $1 AND s.to_peer = $2 AND s.id > $3
         AND s.to_session_token_hash = $4
         AND EXISTS (
           SELECT 1 FROM webrtc_peers AS recipient
           WHERE recipient.room = s.room AND recipient.peer_id = s.to_peer
             AND recipient.session_token_hash = s.to_session_token_hash
             AND recipient.session_token_hash = $4 AND recipient.blocked_reason IS NULL
             AND recipient.last_seen > now() - make_interval(secs => $5)
         )
         AND EXISTS (
           SELECT 1 FROM webrtc_peers AS sender
           WHERE sender.room = s.room AND sender.peer_id = s.from_peer
             AND sender.session_token_hash = s.from_session_token_hash
             AND sender.blocked_reason IS NULL
             AND sender.last_seen > now() - make_interval(secs => $5)
         )
       ORDER BY s.id LIMIT 200`,
      [room, peer, since, sessionTokenHash, PEER_TTL_SECONDS],
    ),
  ]);
  const response: RtcPollResponse = {
    peers: rosterRows.map((row): PeerRow => ({ id: row.peer_id, name: "" })),
    signals: signalRows.map((row) => ({
      id: row.id,
      from: row.from_peer,
      kind: row.kind,
      payload: row.payload,
    })),
  };
  return json(response);
}

async function createRoom(sql: Sql, msg: z.infer<typeof createRoomSchema>): Promise<Response> {
  const identityHash = hashRoomIdentity(msg.room, msg.roomIdentityId);
  const ownerTokenHash = hashToken(msg.ownerToken);
  const sessionTokenHash = hashToken(msg.sessionToken);
  const created = await sql.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [msg.room]);
    return tx.query<{ room: string; peer_id: string }>(
    `WITH room_lock AS MATERIALIZED (
       SELECT pg_advisory_xact_lock(hashtextextended($1, 0))
     ), new_room AS (
       INSERT INTO webrtc_rooms (room, owner_token_hash, owner_identity_hash, created_at, last_seen)
       SELECT $1, $2, $3, now(), now() FROM room_lock
       ON CONFLICT (room) DO NOTHING
       RETURNING room
     ), new_peer AS (
       INSERT INTO webrtc_peers (room, peer_id, identity_hash, session_token_hash, last_seen)
       SELECT room, $4, $3, $5, now() FROM new_room
       RETURNING room, peer_id
     )
     SELECT new_room.room, new_peer.peer_id
     FROM new_room JOIN new_peer ON new_peer.room = new_room.room`,
    [msg.room, ownerTokenHash, identityHash, msg.peer, sessionTokenHash],
    );
  });
  if (created.length === 0) {
    return fail("room_exists", "That room code is already in use. Create another room.", 409);
  }
  return json({ ok: true, owner: true, limit: ROOM_LIMIT });
}

async function joinRoom(sql: Sql, msg: z.infer<typeof joinRoomSchema>): Promise<Response> {
  const identityHash = hashRoomIdentity(msg.room, msg.roomIdentityId);
  const sessionTokenHash = hashToken(msg.sessionToken);
  const ownerTokenHash = msg.ownerToken ? hashToken(msg.ownerToken) : null;
  const rows = await sql.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [msg.room]);
    const rows = await tx.query<{
      room_exists: boolean;
      banned: boolean;
      kicked: boolean;
      peer_id_in_use: boolean;
      session_token_in_use: boolean;
      active_count: number;
      joined: boolean;
      owner: boolean | null;
    }>(
    `WITH room_lock AS MATERIALIZED (
       SELECT pg_advisory_xact_lock(hashtextextended($1, 0))
     ), room_info AS MATERIALIZED (
       SELECT owner_token_hash, owner_identity_hash
       FROM webrtc_rooms, room_lock
       WHERE room = $1 AND last_seen > now() - make_interval(secs => $4)
     ), state AS MATERIALIZED (
       SELECT
         EXISTS (SELECT 1 FROM room_info) AS room_exists,
         EXISTS (
           SELECT 1 FROM webrtc_bans WHERE room = $1 AND identity_hash = $3
         ) AS banned,
         EXISTS (
           SELECT 1 FROM webrtc_kicks
           WHERE room = $1 AND identity_hash = $3 AND expires_at > now()
         ) AS kicked,
         EXISTS (
           SELECT 1 FROM webrtc_peers
           WHERE room = $1 AND peer_id = $2
             AND last_seen > now() - make_interval(secs => $5)
             AND (session_token_hash <> $8 OR identity_hash <> $3)
         ) AS peer_id_in_use,
         EXISTS (
           SELECT 1 FROM webrtc_peers
           WHERE room = $1 AND session_token_hash = $8 AND peer_id <> $2
         ) AS session_token_in_use,
         (SELECT count(*)::int FROM webrtc_peers, room_lock
          WHERE room = $1 AND blocked_reason IS NULL
            AND last_seen > now() - make_interval(secs => $5)) AS active_count,
         (SELECT owner_token_hash FROM room_info LIMIT 1) AS owner_hash,
         (SELECT owner_identity_hash FROM room_info LIMIT 1) AS owner_identity_hash
     ), inserted_peer AS (
       INSERT INTO webrtc_peers (room, peer_id, identity_hash, session_token_hash, blocked_reason, last_seen)
       SELECT $1, $2, $3, $8, NULL, now()
       FROM state
       WHERE room_exists AND NOT banned AND NOT kicked
         AND NOT peer_id_in_use AND NOT session_token_in_use
         AND (active_count < $6 OR EXISTS (
           SELECT 1 FROM webrtc_peers
           WHERE room = $1 AND peer_id = $2
             AND identity_hash = $3 AND session_token_hash = $8
             AND blocked_reason IS NULL
             AND last_seen > now() - make_interval(secs => $5)
         ))
       ON CONFLICT (room, peer_id)
       DO UPDATE SET identity_hash = EXCLUDED.identity_hash,
         session_token_hash = EXCLUDED.session_token_hash,
         blocked_reason = NULL,
         last_seen = now()
       RETURNING peer_id
     )
     SELECT room_exists, banned, kicked, peer_id_in_use, session_token_in_use, active_count,
       EXISTS (SELECT 1 FROM inserted_peer) AS joined,
       CASE WHEN $7::text IS NOT NULL
         AND owner_hash = $7::text
         AND owner_identity_hash = $3
         THEN TRUE ELSE FALSE END AS owner
     FROM state`,
      [msg.room, msg.peer, identityHash, ROOM_TTL_SECONDS, PEER_TTL_SECONDS, ROOM_LIMIT, ownerTokenHash, sessionTokenHash],
    );
    if (rows[0]?.joined) {
      await tx.query("UPDATE webrtc_rooms SET last_seen = now() WHERE room = $1", [msg.room]);
    }
    return rows;
  });
  const state = rows[0];
  if (!state?.room_exists) return fail("room_not_found", "This invite is invalid or the room has expired.", 404);
  if (state.banned) return fail("room_banned", "This browser identity is banned from this room.", 403);
  if (state.kicked) return fail("room_kicked", "The room owner removed this browser identity. Try rejoining in 30 seconds.", 410);
  if (state.peer_id_in_use || state.session_token_in_use) {
    return fail("session_in_use", "That room session is already active. Start a fresh session.", 409);
  }
  if (!state.joined) return fail("room_full", "This room has reached its 50-person limit.", 409);

  return json({ ok: true, owner: Boolean(state.owner), limit: ROOM_LIMIT });
}

async function leaveSession(sql: Sql, msg: z.infer<typeof leaveSchema>): Promise<Response> {
  const sessionTokenHash = hashToken(msg.sessionToken);
  await sql.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [msg.room]);
    await tx.query(
    `WITH room_lock AS MATERIALIZED (
       SELECT pg_advisory_xact_lock(hashtextextended($1, 0))
     ), actor AS MATERIALIZED (
       SELECT peer_id FROM webrtc_peers, room_lock
       WHERE room = $1 AND peer_id = $2 AND session_token_hash = $3
       FOR UPDATE
     ), removed_signals AS (
       DELETE FROM webrtc_signals
       WHERE room = $1 AND (to_peer = $2 OR from_peer = $2)
         AND EXISTS (SELECT 1 FROM actor)
       RETURNING id
     ), removed_peer AS (
       DELETE FROM webrtc_peers AS p
       USING actor, room_lock
       WHERE p.room = $1 AND p.peer_id = actor.peer_id
         AND p.session_token_hash = $3
       RETURNING p.peer_id
     )
     SELECT EXISTS (SELECT 1 FROM removed_peer) AS left_room`,
    [msg.room, msg.peer, sessionTokenHash],
    );
  });
  return json({ ok: true });
}

async function moderateRoom(sql: Sql, msg: z.infer<typeof moderateSchema>): Promise<Response> {
  const ownerTokenHash = hashToken(msg.ownerToken);
  const sessionTokenHash = hashToken(msg.sessionToken);
  const rows = await sql.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [msg.room]);
    return tx.query<{
    room_exists: boolean;
    actor_active: boolean;
    target_active: boolean;
    authorized: boolean;
    owner_identity_hash: string | null;
    target_identity_hash: string | null;
    removed_sessions: number;
  }>(
    `WITH room_lock AS MATERIALIZED (
       SELECT pg_advisory_xact_lock(hashtextextended($1, 0))
     ), room_info AS MATERIALIZED (
       SELECT owner_token_hash, owner_identity_hash
       FROM webrtc_rooms, room_lock
       WHERE room = $1 AND last_seen > now() - make_interval(secs => $7)
     ), actor AS MATERIALIZED (
       SELECT identity_hash FROM webrtc_peers, room_lock
       WHERE room = $1 AND peer_id = $2 AND session_token_hash = $3
         AND blocked_reason IS NULL
         AND last_seen > now() - make_interval(secs => $7)
       FOR UPDATE
     ), target AS MATERIALIZED (
       SELECT peer_id, identity_hash FROM webrtc_peers, room_lock
       WHERE room = $1 AND peer_id = $5 AND blocked_reason IS NULL
         AND last_seen > now() - make_interval(secs => $7)
       FOR UPDATE
     ), authorized AS MATERIALIZED (
       SELECT target.identity_hash
       FROM room_info, actor, target
       WHERE room_info.owner_token_hash = $4
         AND room_info.owner_identity_hash = actor.identity_hash
         AND target.identity_hash <> room_info.owner_identity_hash
     ), ban_record AS (
       INSERT INTO webrtc_bans (room, identity_hash, created_at)
       SELECT $1, identity_hash, now() FROM authorized WHERE $6 = 'ban'
       ON CONFLICT (room, identity_hash) DO UPDATE SET created_at = now()
       RETURNING identity_hash
     ), kick_record AS (
       INSERT INTO webrtc_kicks (room, identity_hash, created_at, expires_at)
       SELECT $1, identity_hash, now(), now() + make_interval(secs => $8)
       FROM authorized WHERE $6 = 'kick'
       ON CONFLICT (room, identity_hash)
       DO UPDATE SET created_at = now(), expires_at = now() + make_interval(secs => $8)
       RETURNING identity_hash
     ), recorded_action AS MATERIALIZED (
       SELECT identity_hash FROM ban_record
       UNION ALL
       SELECT identity_hash FROM kick_record
     ), blocked_sessions AS (
       UPDATE webrtc_peers AS p SET blocked_reason = $6
       FROM recorded_action AS r, room_lock
       WHERE p.room = $1 AND p.identity_hash = r.identity_hash
         AND p.blocked_reason IS NULL
       RETURNING p.peer_id
     ), removed_signals AS (
       DELETE FROM webrtc_signals
       WHERE room = $1 AND (
         to_peer IN (SELECT peer_id FROM blocked_sessions)
         OR from_peer IN (SELECT peer_id FROM blocked_sessions)
       )
       RETURNING id
     ), touched_room AS (
       UPDATE webrtc_rooms SET last_seen = now()
       WHERE room = $1 AND EXISTS (SELECT 1 FROM recorded_action)
       RETURNING room
     )
     SELECT EXISTS (SELECT 1 FROM room_info) AS room_exists,
       EXISTS (SELECT 1 FROM actor) AS actor_active,
       EXISTS (SELECT 1 FROM target) AS target_active,
       EXISTS (SELECT 1 FROM authorized) AS authorized,
       (SELECT owner_identity_hash FROM room_info LIMIT 1) AS owner_identity_hash,
       (SELECT identity_hash FROM target LIMIT 1) AS target_identity_hash,
       (SELECT count(*)::int FROM blocked_sessions) AS removed_sessions
     FROM (SELECT 1) AS singleton`,
    [msg.room, msg.peer, sessionTokenHash, ownerTokenHash, msg.target, msg.action, PEER_TTL_SECONDS, KICK_TTL_SECONDS],
    );
  });
  const state = rows[0];
  if (!state?.room_exists) return fail("room_not_found", "This room has expired.", 404);
  if (!state.actor_active) return fail("invalid_session", "The owner session is no longer active.", 403);
  if (!state.target_active) return fail("participant_not_active", "That participant is no longer in the room.", 404);
  if (state.target_identity_hash === state.owner_identity_hash) {
    return fail("cannot_moderate_owner", "The room creator cannot be removed from their own room.", 409);
  }
  if (!state.authorized) {
    return fail("not_room_owner", "Only the room creator can moderate participants.", 403);
  }
  return json({ ok: true, action: msg.action, removedSessions: state.removed_sessions });
}

async function sendSignal(sql: Sql, msg: z.infer<typeof signalSchema>): Promise<Response> {
  const sessionTokenHash = hashToken(msg.sessionToken);
  const rows = await sql.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [msg.room]);
    return tx.query<{
    actor_active: boolean;
    target_active: boolean;
    inserted: boolean;
  }>(
      `WITH room_lock AS MATERIALIZED (
       SELECT pg_advisory_xact_lock(hashtextextended($1, 0))
     ), actor AS MATERIALIZED (
       SELECT peer_id, session_token_hash FROM webrtc_peers, room_lock
       WHERE room = $1 AND peer_id = $2 AND session_token_hash = $3
         AND blocked_reason IS NULL
         AND last_seen > now() - make_interval(secs => $5)
       FOR UPDATE
     ), target AS MATERIALIZED (
       SELECT peer_id, session_token_hash FROM webrtc_peers, room_lock
       WHERE room = $1 AND peer_id = $4 AND blocked_reason IS NULL
         AND last_seen > now() - make_interval(secs => $5)
       FOR UPDATE
     ), inserted_signal AS (
       INSERT INTO webrtc_signals (
         room, to_peer, from_peer, kind, payload, from_session_token_hash, to_session_token_hash
       )
       SELECT $1, $4, $2, $6, $7::jsonb, actor.session_token_hash, target.session_token_hash
       FROM actor, target
       RETURNING id
     )
     SELECT EXISTS (SELECT 1 FROM actor) AS actor_active,
       EXISTS (SELECT 1 FROM target) AS target_active,
       EXISTS (SELECT 1 FROM inserted_signal) AS inserted
     FROM (SELECT 1) AS singleton`,
    [msg.room, msg.from, sessionTokenHash, msg.to, PEER_TTL_SECONDS, msg.kind, JSON.stringify(msg.payload)],
    );
  });
  const state = rows[0];
  if (!state?.actor_active) return fail("invalid_session", "This room session is no longer active.", 403);
  if (!state.target_active || !state.inserted) {
    return fail("peer_not_active", "Both peers must be active in this room.", 409);
  }
  return json({ ok: true });
}

async function handlePost(request: Request): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return fail("invalid_json", "Request body must be valid JSON.", 400);
  }
  const parsed = postSchema.safeParse(body);
  if (!parsed.success) return fail("invalid_request", "Invalid signaling request.", 400);

  const sql = await getSql();
  await ensureSchema(sql);
  const msg = parsed.data;
  await prune(sql);

  if (msg.op === "create_room") return createRoom(sql, msg);
  if (msg.op === "join_room") return joinRoom(sql, msg);
  if (msg.op === "moderate") return moderateRoom(sql, msg);
  if (msg.op === "leave") return leaveSession(sql, msg);
  return sendSignal(sql, msg);
}

export async function handleSignaling(request: Request): Promise<Response> {
  if (databaseUnavailable()) {
    return fail("database_not_configured", "The signaling database is not configured for this deployment.", 503);
  }
  try {
    if (request.method === "GET") return await handleGet(request, new URL(request.url));
    if (request.method === "POST") return await handlePost(request);
    return fail("method_not_allowed", "Only GET and POST are supported.", 405);
  } catch (error) {
    console.error("[rtc] signaling error:", error);
    return fail("signaling_failed", "Room signaling could not complete.", 500);
  }
}
