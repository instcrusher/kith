import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import test from "node:test";
import { createServer } from "vite";

const hex = (size = 32) => randomBytes(size).toString("hex");
const peerId = () => `v-${hex(16)}`;
const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const roomCode = () => `KITH-${Array.from(randomBytes(8), (byte) => alphabet[byte % alphabet.length]).join("")}`;

test("queued SDP/ICE is scoped to exact sender and recipient sessions after peer-ID reuse", async () => {
  const originalEnvironment = {
    databaseUrl: process.env.DATABASE_URL,
    vercel: process.env.VERCEL,
    vercelEnv: process.env.VERCEL_ENV,
  };
  delete process.env.DATABASE_URL;
  delete process.env.VERCEL;
  delete process.env.VERCEL_ENV;

  let vite;
  let sql;
  const rooms = [];
  try {
    const root = process.cwd();
    vite = await createServer({
      root,
      configFile: `${root}/vite.config.ts`,
      mode: "development",
      appType: "custom",
      server: { middlewareMode: true, hmr: false },
    });
    const { handleSignaling } = await vite.ssrLoadModule("/src/lib/multiplayer/signaling.server.ts");
    const database = await vite.ssrLoadModule("/src/lib/db.ts");
    sql = await database.getSql();

    async function call(method, url, body, headers = {}) {
      const response = await handleSignaling(new Request(url, {
        method,
        headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }));
      return { status: response.status, payload: await response.json() };
    }
    const post = (body) => call("POST", "http://localhost/api/rtc", body);
    async function create(room) {
      const session = { room, peer: peerId(), identityId: hex(), sessionToken: hex(), ownerToken: hex() };
      const result = await post({ op: "create_room", room, peer: session.peer, roomIdentityId: session.identityId, sessionToken: session.sessionToken, ownerToken: session.ownerToken });
      assert.equal(result.status, 200, JSON.stringify(result.payload));
      rooms.push(room);
      return session;
    }
    async function join(room, identityId, forcedPeer = peerId()) {
      const session = { room, peer: forcedPeer, identityId, sessionToken: hex() };
      const result = await post({ op: "join_room", room, peer: session.peer, roomIdentityId: identityId, sessionToken: session.sessionToken });
      assert.equal(result.status, 200, `rejoin failed: ${JSON.stringify(result.payload)}`);
      return session;
    }
    async function poll(session) {
      const query = new URLSearchParams({ room: session.room, peer: session.peer, since: "0" });
      return call("GET", `http://localhost/api/rtc?${query}`, undefined, {
        "x-kith-room-identity": session.identityId,
        "x-kith-session-token": session.sessionToken,
      });
    }
    const signal = (from, to, sdp) => post({
      op: "signal",
      room: from.room,
      from: from.peer,
      to: to.peer,
      sessionToken: from.sessionToken,
      kind: "offer",
      payload: { type: "offer", sdp },
    });
    async function removePeerRow(session) {
      const sessionHash = createHash("sha256").update(session.sessionToken, "utf8").digest("hex");
      await sql.query("DELETE FROM webrtc_peers WHERE room = $1 AND peer_id = $2 AND session_token_hash = $3", [session.room, session.peer, sessionHash]);
    }

    // Sender session changes while its queued signal remains addressed to a live peer.
    const senderRoom = roomCode();
    await create(senderRoom);
    const oldSender = await join(senderRoom, hex());
    const liveReceiver = await join(senderRoom, hex());
    assert.equal((await signal(oldSender, liveReceiver, "from-old-session")).status, 200);
    assert.equal((await poll(liveReceiver)).payload.signals.length, 1);
    await removePeerRow(oldSender);
    const newSender = await join(senderRoom, hex(), oldSender.peer);
    const receiverAfterSenderReuse = await poll(liveReceiver);
    assert.equal(receiverAfterSenderReuse.status, 200);
    assert.equal(receiverAfterSenderReuse.payload.signals.length, 0, "a queued signal from the previous sender session must be discarded");
    assert.equal((await signal(newSender, liveReceiver, "from-new-session")).status, 200);
    assert.deepEqual((await poll(liveReceiver)).payload.signals.map((item) => item.payload.sdp), ["from-new-session"]);

    // Recipient session changes while an old signal is still queued for its peer ID.
    const recipientRoom = roomCode();
    await create(recipientRoom);
    const liveSender = await join(recipientRoom, hex());
    const oldRecipient = await join(recipientRoom, hex());
    assert.equal((await signal(liveSender, oldRecipient, "to-old-session")).status, 200);
    await removePeerRow(oldRecipient);
    const newRecipient = await join(recipientRoom, hex(), oldRecipient.peer);
    const recipientAfterReuse = await poll(newRecipient);
    assert.equal(recipientAfterReuse.status, 200);
    assert.equal(recipientAfterReuse.payload.signals.length, 0, "a queued signal for the previous recipient session must be discarded");
  } finally {
    if (sql) {
      for (const room of rooms) {
        await sql.query("DELETE FROM webrtc_signals WHERE room = $1", [room]);
        await sql.query("DELETE FROM webrtc_peers WHERE room = $1", [room]);
        await sql.query("DELETE FROM webrtc_bans WHERE room = $1", [room]);
        await sql.query("DELETE FROM webrtc_kicks WHERE room = $1", [room]);
        await sql.query("DELETE FROM webrtc_rooms WHERE room = $1", [room]);
      }
    }
    await vite?.close();
    if (originalEnvironment.databaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalEnvironment.databaseUrl;
    if (originalEnvironment.vercel === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = originalEnvironment.vercel;
    if (originalEnvironment.vercelEnv === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = originalEnvironment.vercelEnv;
  }
});
