/**
 * Full-mesh WebRTC rooms: one RTCPeerConnection per remote peer, signaled
 * through /api/rtc (see signaling.server.ts), game data flowing directly
 * browser-to-browser afterwards. Client-authoritative by construction — see
 * the multiplayer-p2p skill for when NOT to use this.
 *
 * Negotiation follows the "perfect negotiation" pattern: on a glare (both
 * sides offering at once) the polite peer — the lexicographically smaller id —
 * rolls back and accepts, so pairs converge without wedging.
 */

import { createRoomSessionToken } from "./room-identity";

export type SignalKind = "offer" | "answer" | "ice";

/**
 * Wire contract between this client and the signaling relay the app provides
 * at /api/rtc (see the multiplayer-p2p skill for a reference implementation).
 * The client only needs these shapes — the relay's storage is the app's choice.
 */
export interface PeerRow {
  id: string;
  name: string;
}
export interface SignalRow {
  id: number;
  from: string;
  kind: SignalKind;
  payload: unknown;
}
export interface RtcPollResponse {
  peers: PeerRow[];
  signals: SignalRow[];
}

export interface PeerInfo {
  id: string;
  name: string;
  connectionState: RTCPeerConnectionState;
  /** Selected local ICE candidate type: host | srflx | prflx | relay. */
  candidateType: string | null;
  /** Data-channel ping RTT (ms), measured every 2s once connected. */
  rttMs: number | null;
}

export interface P2PRoomOptions {
  room: string;
  selfId: string;
  /** Private browser-local room identity; the relay stores only a room-scoped hash. */
  roomIdentityId: string;
  name?: string;
  createRoom?: boolean;
  ownerToken?: string;
  /** Defaults to VITE_STUN_URLS (comma-separated) or Google public STUN. */
  iceServers?: RTCIceServer[];
  onPeersChanged?: (peers: PeerInfo[]) => void;
  /** Fires for both the unreliable "state" and reliable "reliable" channels. */
  onMessage?: (from: string, data: unknown, channel: "state" | "reliable") => void;
  /** Fires once, on the first successful signaling poll (registration). */
  onConnected?: () => void;
  /** Caller-owned microphone stream; audio tracks are added to each peer connection. */
  localStream?: MediaStream;
  /** Optional camera or display track, published on a stable video transceiver. */
  localVideoTrack?: MediaStreamTrack | null;
  /** Reports remote media, or null when that peer leaves. */
  onRemoteStream?: (peerId: string, stream: MediaStream | null) => void;
  /** Fires when a peer's ordered/reliable data channel opens. */
  onReliableChannelOpen?: (peerId: string) => void;
  /** Fires when a peer's ordered/reliable data channel closes. */
  onReliableChannelClosed?: (peerId: string) => void;
  /** Reports signaling failures; identical errors are deduplicated. */
  onSignalingError?: (error: { status: number; code: string; message: string; fatal: boolean }) => void;
  /** Fires after a recoverable signaling error clears on a successful poll. */
  onSignalingRecovered?: () => void;
  /** Server-confirmed owner role, never inferred from a client-side flag. */
  onRoomRoleChanged?: (isOwner: boolean) => void;
}

type SignalingError = { status: number; code: string; message: string; fatal: boolean };

async function readSignalingError(response: Response): Promise<SignalingError> {
  let code = `http_${response.status}`;
  let message = `Signaling request failed (${response.status}).`;
  try {
    const body = (await response.json()) as { error?: unknown; code?: unknown; message?: unknown };
    const nested = body.error && typeof body.error === "object"
      ? (body.error as { code?: unknown; message?: unknown })
      : {};
    if (typeof nested.code === "string") code = nested.code;
    else if (typeof body.error === "string") code = body.error;
    else if (typeof body.code === "string") code = body.code;
    if (typeof nested.message === "string") message = nested.message;
    else if (typeof body.message === "string") message = body.message;
  } catch {
    // Keep the status-based message for non-JSON responses.
  }
  const fatal = code === "room_full" || code === "room_exists" || code === "room_not_found" ||
    code === "room_banned" || code === "room_kicked" || code === "peer_not_active" ||
    code === "invalid_session" ||
    code === "client_update_required" || code === "database_not_configured" ||
    code === "invalid_request" || code === "invalid_query";
  return { status: response.status, code, message, fatal };
}

interface PeerSlot {
  pc: RTCPeerConnection;
  state?: RTCDataChannel;
  reliable?: RTCDataChannel;
  makingOffer: boolean;
  ignoreOffer: boolean;
  /** ICE candidates that arrived before the remote description (buffered). */
  pendingCandidates: RTCIceCandidateInit[];
  /** Last time this pair made observable progress toward connected. */
  lastProgressAt: number;
  /** Watchdog recreations (dialer) / stall windows (receiver) so far. */
  recoveryAttempts: number;
  /** Stable sender used to swap camera and display tracks without renegotiating. */
  videoSender?: RTCRtpSender;
  /** Combined incoming audio/video stream for this peer. */
  remoteStream?: MediaStream;
  /** Gave up after MAX_RECOVERY_ATTEMPTS — excluded from fast-poll pressure. */
  terminal?: boolean;
  /** One-shot: pc was already recreated to absorb a failing remote offer. */
  recreatedForOffer?: boolean;
  info: PeerInfo;
  pingSentAt?: number;
}

const FAST_POLL_MS = 400;
const IDLE_POLL_MS = 2000;
const PING_INTERVAL_MS = 2000;
const STALL_MS = 10_000;
const MAX_RECOVERY_ATTEMPTS = 3;
const SIGNAL_RETRY_DELAYS_MS = [250, 750];

export function defaultIceServers(): RTCIceServer[] {
  const urls = (import.meta.env.VITE_STUN_URLS as string | undefined)
    ?.split(",")
    .map((u) => u.trim())
    .filter(Boolean);
  // Two independent providers: ICE queries all of them in parallel during
  // gathering, so either one being unreachable costs nothing.
  return [
    {
      urls: urls?.length ? urls : ["stun:stun.l.google.com:19302", "stun:stun.cloudflare.com:3478"],
    },
  ];
}

export class P2PRoom {
  private readonly opts: P2PRoomOptions;
  private readonly sessionToken: string;
  private localVideoTrack: MediaStreamTrack | null;
  private readonly peers = new Map<string, PeerSlot>();
  /** Per-remote-peer signal delivery chains (order-preserving). */
  private readonly signalQueues = new Map<string, Promise<void>>();
  private cursor = 0;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private closed = false;
  private isRoomOwner = false;
  private everPolled = false;
  private lastPeersFingerprint = "";
  private lastSignalingError = "";

  constructor(opts: P2PRoomOptions) {
    this.opts = opts;
    this.sessionToken = createRoomSessionToken();
    this.localVideoTrack = opts.localVideoTrack ?? null;
  }

  /** Swap the outgoing camera/display track on every active peer connection. */
  async setLocalVideoTrack(track: MediaStreamTrack | null): Promise<void> {
    this.localVideoTrack = track;
    await Promise.all([...this.peers.values()].map(async (slot) => {
      if (slot.videoSender) await slot.videoSender.replaceTrack(track).catch(() => {});
    }));
  }

  /** Register through the server, then begin the roster and signal poll loop. */
  async join(): Promise<void> {
    await this.register();
    if (this.closed) return;
    try {
      await this.pollOnce();
    } catch {
      // First poll can fail transiently; the scheduled loop below retries.
    }
    if (this.closed) return;
    this.schedulePoll(this.anyPairConnecting() ? FAST_POLL_MS : IDLE_POLL_MS);
    this.pingTimer = setInterval(() => {
      this.pingAll();
      this.watchdog();
    }, PING_INTERVAL_MS);
  }

  private async register(): Promise<void> {
    const op = this.opts.createRoom ? "create_room" : "join_room";
    let response: Response;
    try {
      response = await fetch("/api/rtc", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          op,
          room: this.opts.room,
          peer: this.opts.selfId,
          roomIdentityId: this.opts.roomIdentityId,
          sessionToken: this.sessionToken,
          ...(this.opts.ownerToken ? { ownerToken: this.opts.ownerToken } : {}),
        }),
      });
    } catch (error) {
      const signalingError = {
        status: 0,
        code: "network_error",
        message: error instanceof Error ? error.message : "Unable to reach the room server.",
        fatal: false,
      };
      this.reportSignalingError(signalingError);
      throw new Error(signalingError.message);
    }

    if (!response.ok) {
      const signalingError = await readSignalingError(response);
      this.reportSignalingError(signalingError);
      if (signalingError.fatal) this.close();
      throw new Error(signalingError.message);
    }

    const result = (await response.json()) as { owner?: unknown };
    this.isRoomOwner = result.owner === true;
    this.opts.onRoomRoleChanged?.(this.isRoomOwner);
  }

  async moderateParticipant(
    targetPeerId: string,
    action: "kick" | "ban",
  ): Promise<{ ok: boolean; message: string }> {
    if (!this.isRoomOwner || !this.opts.ownerToken || this.closed) {
      return { ok: false, message: "Only the room creator can moderate participants." };
    }
    try {
      const response = await fetch("/api/rtc", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          op: "moderate",
          room: this.opts.room,
          peer: this.opts.selfId,
          target: targetPeerId,
          sessionToken: this.sessionToken,
          ownerToken: this.opts.ownerToken,
          action,
        }),
      });
      if (response.ok) {
        return {
          ok: true,
          message: action === "kick"
            ? "Participant kicked. Their browser profile can rejoin after 30 seconds."
            : "Participant banned from this room on this browser profile until the room expires after 30 days without activity.",
        };
      }
      const signalingError = await readSignalingError(response);
      this.reportSignalingError(signalingError);
      return { ok: false, message: signalingError.message };
    } catch {
      return { ok: false, message: "Unable to reach the room server. Try again." };
    }
  }

  close(): void {
    this.closed = true;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    for (const [peerId, slot] of this.peers) {
      slot.pc.close();
      this.opts.onRemoteStream?.(peerId, null);
    }
    this.peers.clear();
    // Leaving the roster is the teardown broadcast: everyone's next poll
    // drops this peer and closes their side of the pair.
    void fetch("/api/rtc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        op: "leave",
        room: this.opts.room,
        peer: this.opts.selfId,
        sessionToken: this.sessionToken,
      }),
      keepalive: true,
    }).catch(() => {});
  }

  /** Send on the unreliable game-state channel (drops stale packets). */
  broadcast(data: unknown): void {
    const wire = JSON.stringify({ t: "d", d: data });
    for (const slot of this.peers.values()) {
      if (slot.state?.readyState === "open") slot.state.send(wire);
    }
  }

  /** Send reliably (ordered) to one peer, or to all when peerId is omitted. */
  send(data: unknown, peerId?: string): number {
    const wire = JSON.stringify({ t: "d", d: data });
    const targets = peerId ? [this.peers.get(peerId)] : [...this.peers.values()];
    let sent = 0;
    for (const slot of targets) {
      if (slot?.reliable?.readyState !== "open") continue;
      try {
        slot.reliable.send(wire);
        sent += 1;
      } catch {
        // A peer may close its channel after the readyState check.
      }
    }
    return sent;
  }

  peerList(): PeerInfo[] {
    return [...this.peers.values()].map((s) => ({ ...s.info }));
  }

  // ── signaling loop ─────────────────────────────────────────────────────────

  private schedulePoll(delay: number): void {
    if (this.closed) return;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(() => void this.poll(), delay);
  }

  private anyPairConnecting(): boolean {
    for (const s of this.peers.values()) {
      // Terminal pairs (NAT-blocked after all recovery attempts) must not pin
      // the session at the 400ms fast-poll rate.
      if (s.terminal) continue;
      if (s.info.connectionState !== "connected") return true;
    }
    return false;
  }

  private async pollOnce(): Promise<void> {
    const params = new URLSearchParams({
      room: this.opts.room,
      peer: this.opts.selfId,
      since: String(this.cursor),
    });
    let res: Response;
    try {
      res = await fetch(`/api/rtc?${params}`, {
        headers: {
          "x-kith-room-identity": this.opts.roomIdentityId,
          "x-kith-session-token": this.sessionToken,
        },
      });
    } catch (err) {
      if (!this.closed) {
        this.reportSignalingError({ status: 0, code: "network_error", message: err instanceof Error ? err.message : "Unable to reach the signaling server; retrying.", fatal: false });
      }
      throw err;
    }
    if (this.closed) return;
    if (!res.ok) {
      const signalingError = await readSignalingError(res);
      this.reportSignalingError(signalingError);
      if (signalingError.fatal) this.close();
      throw new Error(signalingError.message);
    }
    const body = (await res.json()) as RtcPollResponse;
    if (this.closed) return;
    if (this.lastSignalingError) {
      this.lastSignalingError = "";
      this.opts.onSignalingRecovered?.();
    }
    if (!this.everPolled) {
      this.everPolled = true;
      this.opts.onConnected?.();
    }
    this.reconcileRoster(body.peers);
    const roster = new Set(body.peers.map((p) => p.id));
    for (const sig of body.signals) {
      this.cursor = Math.max(this.cursor, sig.id);
      await this.onSignal(sig.from, sig.kind, sig.payload, roster);
      if (this.closed) return;
    }
  }

  private async poll(): Promise<void> {
    if (this.closed) return;
    try {
      await this.pollOnce();
    } catch (err) {
      // Transient poll failures are expected (tab sleep, deploy roll); retry.
      if (!this.closed && err instanceof TypeError) {
        this.reportSignalingError({ status: 0, code: "network_error", message: "Unable to reach the signaling server; retrying.", fatal: false });
      }
    }
    this.schedulePoll(this.anyPairConnecting() ? FAST_POLL_MS : IDLE_POLL_MS);
  }

  private reconcileRoster(peers: { id: string; name: string }[]): void {
    const alive = new Set(peers.map((p) => p.id));
    for (const p of peers) {
      if (p.id === this.opts.selfId) continue;
      const existing = this.peers.get(p.id);
      if (existing) {
        existing.info.name = p.name;
      } else {
        // Exactly one side dials each pair; the other waits for the offer.
        this.connectTo(p.id, p.name, this.opts.selfId > p.id);
      }
    }
    for (const [id, slot] of this.peers) {
      if (!alive.has(id)) {
        this.disposePeer(id, slot);
        this.peers.delete(id);
      }
    }
    this.emitPeers();
  }

  // ── per-pair connection ────────────────────────────────────────────────────

  private connectTo(peerId: string, name: string, initiator: boolean): PeerSlot | null {
    if (this.closed) return null;
    const pc = new RTCPeerConnection({
      iceServers: this.opts.iceServers ?? defaultIceServers(),
    });
    const slot: PeerSlot = {
      pc,
      makingOffer: false,
      ignoreOffer: false,
      pendingCandidates: [],
      lastProgressAt: Date.now(),
      recoveryAttempts: 0,
      info: {
        id: peerId,
        name,
        connectionState: pc.connectionState,
        candidateType: null,
        rttMs: null,
      },
    };
    this.peers.set(peerId, slot);
    for (const track of this.opts.localStream?.getAudioTracks() ?? []) {
      pc.addTrack(track, this.opts.localStream!);
    }
    const videoTransceiver = pc.addTransceiver("video", { direction: "sendrecv" });
    slot.videoSender = videoTransceiver.sender;
    if (this.localVideoTrack) {
      void slot.videoSender.replaceTrack(this.localVideoTrack).catch(() => {});
    }
    pc.ontrack = (event) => {
      const stream = slot.remoteStream ?? event.streams[0] ?? new MediaStream();
      slot.remoteStream = stream;
      for (const source of event.streams) {
        for (const track of source.getTracks()) {
          if (!stream.getTracks().some((existing) => existing.id === track.id)) stream.addTrack(track);
        }
      }
      if (!stream.getTracks().some((existing) => existing.id === event.track.id)) stream.addTrack(event.track);
      event.track.addEventListener("ended", () => {
        if (this.peers.get(peerId) !== slot) return;
        stream.removeTrack(event.track);
        this.opts.onRemoteStream?.(peerId, stream.getTracks().length ? stream : null);
      });
      this.opts.onRemoteStream?.(peerId, stream);
    };

    pc.onicecandidate = (e) => {
      if (e.candidate) void this.sendSignal(peerId, "ice", e.candidate.toJSON());
    };
    pc.onconnectionstatechange = () => {
      slot.info.connectionState = pc.connectionState;
      if (pc.connectionState === "connecting" || pc.connectionState === "connected") {
        slot.lastProgressAt = Date.now();
      }
      if (pc.connectionState === "connected") {
        slot.recoveryAttempts = 0;
        slot.terminal = false;
        void this.readCandidateType(slot);
      }
      this.emitPeers();
      if (pc.connectionState === "failed") {
        // Refires negotiationneeded → a fresh offer through signaling, so a
        // lost offer or dead path cannot wedge the pair (glare-safe).
        pc.restartIce();
      }
      if (pc.connectionState === "failed" || pc.connectionState === "disconnected") {
        this.schedulePoll(FAST_POLL_MS);
      }
    };
    pc.onnegotiationneeded = async () => {
      try {
        slot.makingOffer = true;
        await pc.setLocalDescription();
        await this.sendSignal(peerId, "offer", pc.localDescription!.toJSON());
      } catch {
        // A failed offer is retried on the next negotiationneeded.
      } finally {
        slot.makingOffer = false;
      }
    };
    pc.ondatachannel = (e) => this.attachChannel(slot, e.channel);

    if (initiator) {
      // Creating the channels triggers negotiationneeded → the offer.
      this.attachChannel(
        slot,
        pc.createDataChannel("state", { ordered: false, maxRetransmits: 0 }),
      );
      this.attachChannel(slot, pc.createDataChannel("reliable", { ordered: true }));
    }
    return slot;
  }

  private attachChannel(slot: PeerSlot, channel: RTCDataChannel): void {
    if (channel.label === "state") slot.state = channel;
    else slot.reliable = channel;
    channel.onclose = () => {
      if (channel.label === "reliable" && slot.reliable === channel) {
        this.opts.onReliableChannelClosed?.(slot.info.id);
      }
    };
    channel.onopen = () => {
      slot.lastProgressAt = Date.now();
      if (channel.label === "reliable") this.opts.onReliableChannelOpen?.(slot.info.id);
    };
    channel.onmessage = (e) => {
      let msg: { t: string; d?: unknown };
      try {
        msg = JSON.parse(e.data as string) as { t: string; d?: unknown };
      } catch {
        return;
      }
      if (msg.t === "ping") {
        if (slot.state?.readyState === "open") {
          slot.state.send(JSON.stringify({ t: "pong" }));
        }
      } else if (msg.t === "pong") {
        if (slot.pingSentAt) {
          slot.info.rttMs = Math.round(performance.now() - slot.pingSentAt);
          slot.pingSentAt = undefined;
          this.emitPeers();
        }
      } else {
        this.opts.onMessage?.(
          slot.info.id,
          msg.d,
          channel.label === "state" ? "state" : "reliable",
        );
      }
    };
  }

  /** Apply buffered ICE candidates once a remote description is in place. */
  private async flushPendingCandidates(slot: PeerSlot): Promise<void> {
    while (slot.pendingCandidates.length > 0) {
      const candidate = slot.pendingCandidates.shift()!;
      try {
        await slot.pc.addIceCandidate(candidate);
      } catch (err) {
        if (!slot.ignoreOffer) console.warn("[p2p] addIceCandidate failed:", err);
      }
      if (this.closed) return;
    }
  }

  private async onSignal(
    from: string,
    kind: SignalKind,
    payload: unknown,
    roster: Set<string>,
  ): Promise<void> {
    if (this.closed) return;
    let slot = this.peers.get(from);
    if (!slot) {
      // New peers dial us in the same poll that adds them to the roster.
      // Signals outlive membership, so drop senders the roster doesn't vouch for.
      if (!roster.has(from)) return;
      const created = this.connectTo(from, "", false);
      if (!created) return;
      slot = created;
    }
    const polite = this.opts.selfId < from;

    try {
      if (kind === "offer" || kind === "answer") {
        const description = payload as RTCSessionDescriptionInit;
        const collision =
          kind === "offer" && (slot.makingOffer || slot.pc.signalingState !== "stable");
        slot.ignoreOffer = !polite && collision;
        if (slot.ignoreOffer) return;
        try {
          await slot.pc.setRemoteDescription(description); // implicit rollback when polite
        } catch (err) {
          // A pc resumed from suspend can be unable to take any new remote
          // offer (stale DTLS fingerprint). Rebuild the pair once and apply
          // the same offer to the fresh pc before giving up.
          if (kind !== "offer" || slot.recreatedForOffer) throw err;
          const attempts = slot.recoveryAttempts;
          const name = slot.info.name;
          slot.pc.close();
          this.opts.onRemoteStream?.(from, null);
          this.peers.delete(from);
          const fresh = this.connectTo(from, name, false);
          if (!fresh) return;
          fresh.recoveryAttempts = attempts;
          fresh.recreatedForOffer = true;
          slot = fresh;
          await slot.pc.setRemoteDescription(description);
        }
        if (this.closed) return;
        await this.flushPendingCandidates(slot);
        if (this.closed) return;
        if (kind === "offer") {
          await slot.pc.setLocalDescription();
          if (this.closed) return;
          await this.sendSignal(from, "answer", slot.pc.localDescription!.toJSON());
        }
      } else if (kind === "ice") {
        const candidate = payload as RTCIceCandidateInit;
        if (!slot.pc.remoteDescription) {
          // Candidate raced ahead of its SDP — hold it until the description
          // lands (flushed after every successful setRemoteDescription).
          slot.pendingCandidates.push(candidate);
          return;
        }
        try {
          await slot.pc.addIceCandidate(candidate);
        } catch (err) {
          // The enclosing catch would swallow a rethrow; log the real signal.
          if (!slot.ignoreOffer) console.warn("[p2p] addIceCandidate failed:", err);
        }
      }
    } catch {
      // Negotiation errors resolve on the next offer cycle; state is visible
      // to the app via connectionState.
    }
  }

  /**
   * Signals are serialized per remote peer (a candidate must never overtake
   * its SDP into the DB) and retried on failure with short backoff.
   */
  private sendSignal(to: string, kind: SignalKind, payload: unknown): Promise<void> {
    const prev = this.signalQueues.get(to) ?? Promise.resolve();
    const next = prev.then(() => this.postSignal(to, kind, payload));
    this.signalQueues.set(
      to,
      next.catch(() => {}),
    );
    return next;
  }

  private async postSignal(to: string, kind: SignalKind, payload: unknown): Promise<void> {
    let lastError = { status: 0, code: "network_error", message: "Unable to deliver voice setup data.", fatal: false };
    for (let attempt = 0; ; attempt++) {
      if (this.closed) return;
      try {
        const res = await fetch("/api/rtc", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            op: "signal",
            room: this.opts.room,
            from: this.opts.selfId,
            sessionToken: this.sessionToken,
            to,
            kind,
            payload,
          }),
        });
        if (res.ok) return;
        lastError = await readSignalingError(res);
        if (lastError.fatal) {
          this.reportSignalingError(lastError);
          this.close();
          return;
        }
        throw new Error(lastError.message);
      } catch (err) {
        if (this.closed) return;
        if (attempt >= SIGNAL_RETRY_DELAYS_MS.length) {
          this.reportSignalingError(lastError);
          console.warn(`[p2p] signal ${kind} to ${to} failed after retries`, err);
          return;
        }
        await new Promise((r) => setTimeout(r, SIGNAL_RETRY_DELAYS_MS[attempt]));
      }
    }
  }

  private reportSignalingError(error: { status: number; code: string; message: string; fatal: boolean }): void {
    const key = `${error.status}:${error.code}:${error.message}:${error.fatal}`;
    if (key === this.lastSignalingError) return;
    this.lastSignalingError = key;
    this.opts.onSignalingError?.(error);
  }

  private disposePeer(peerId: string, slot: PeerSlot): void {
    slot.pc.close();
    this.opts.onRemoteStream?.(peerId, null);
  }

  // ── diagnostics + recovery ─────────────────────────────────────────────────

  private pingAll(): void {
    const wire = JSON.stringify({ t: "ping" });
    for (const slot of this.peers.values()) {
      if (slot.state?.readyState !== "open") continue;
      const stale =
        slot.pingSentAt !== undefined && performance.now() - slot.pingSentAt > 2 * PING_INTERVAL_MS;
      if (slot.pingSentAt === undefined || stale) {
        // A lost pong must not freeze rttMs forever: expire and re-ping.
        slot.pingSentAt = performance.now();
        slot.state.send(wire);
      }
    }
  }

  /**
   * Stuck-pair recovery, piggybacked on the ping interval. A pair that has
   * made no progress for STALL_MS gets rebuilt by the dialer with a FRESH
   * RTCPeerConnection (new DTLS identity — fixes the suspend/resume
   * fingerprint wedge). After MAX_RECOVERY_ATTEMPTS the pair is terminal:
   * visible to the app as its last connectionState, ignored by fast-poll.
   */
  private watchdog(): void {
    if (this.closed) return;
    const now = Date.now();
    for (const [peerId, slot] of this.peers) {
      // pc.close() and some suspend/resume wedges never fire
      // connectionstatechange — read the LIVE state so a silently-dead pc
      // still trips the stall timer instead of hiding behind a cached
      // "connected". Only live progress states refresh the stall clock.
      const live = slot.pc.connectionState;
      if (live !== slot.info.connectionState) {
        slot.info.connectionState = live;
        if (live === "connecting" || live === "connected") slot.lastProgressAt = now;
        this.emitPeers();
      }
      if (slot.terminal || live === "connected") continue;
      if (now - slot.lastProgressAt <= STALL_MS) continue;
      if (slot.recoveryAttempts >= MAX_RECOVERY_ATTEMPTS) {
        slot.terminal = true;
        this.emitPeers();
        continue;
      }
      slot.recoveryAttempts += 1;
      slot.lastProgressAt = now; // re-arm the stall window
      if (this.opts.selfId > peerId) {
        // We are the dialer: rebuild the pair from scratch.
        const { name } = slot.info;
        const attempts = slot.recoveryAttempts;
        this.disposePeer(peerId, slot);
        this.peers.delete(peerId);
        const fresh = this.connectTo(peerId, name, true);
        if (fresh) fresh.recoveryAttempts = attempts;
        this.schedulePoll(FAST_POLL_MS);
      }
      // Receiver side: count the stall window and wait for the dialer's
      // fresh offer (onSignal absorbs it, recreating our pc if needed).
    }
  }

  private async readCandidateType(slot: PeerSlot): Promise<void> {
    // relay = TURN (none configured by default); srflx/host = direct path.
    try {
      const stats = await slot.pc.getStats();
      let selected: RTCIceCandidatePairStats | undefined;
      stats.forEach((s) => {
        if (s.type === "candidate-pair" && (s as RTCIceCandidatePairStats).nominated) {
          selected = s as RTCIceCandidatePairStats;
        }
      });
      const localId = selected?.localCandidateId;
      if (localId) {
        const local = stats.get(localId) as { candidateType?: string } | undefined;
        slot.info.candidateType = local?.candidateType ?? null;
        this.emitPeers();
      }
    } catch {
      // getStats is best-effort diagnostics only.
    }
  }

  private emitPeers(): void {
    // Only notify when something observable actually changed — React state
    // setters otherwise re-render consumers on every poll/ping.
    const list = this.peerList();
    const fingerprint = JSON.stringify(
      list.map((p) => [p.id, p.name, p.connectionState, p.candidateType, p.rttMs]),
    );
    if (fingerprint === this.lastPeersFingerprint) return;
    this.lastPeersFingerprint = fingerprint;
    this.opts.onPeersChanged?.(list);
  }
}
