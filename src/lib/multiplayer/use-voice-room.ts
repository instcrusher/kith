import { useCallback, useEffect, useRef, useState } from "react";
import { P2PRoom, type PeerInfo, type P2PRoomOptions } from "@/lib/multiplayer/p2p";
import { assignRoomDisplayNames } from "@/lib/multiplayer/display-names";
import { createRoomOwnerToken, loadRoomOwnerToken, saveRoomOwnerToken } from "@/lib/multiplayer/room-owner";
import { loadRoomIdentityId } from "@/lib/multiplayer/room-identity";
import type { DeviceProfile } from "@/lib/device-profile";

export type VoiceRoomStatus = "idle" | "requesting-microphone" | "connecting" | "in-room";
export type VideoMode = "off" | "camera" | "screen";

export interface VoiceRoomPeer {
  id: string;
  displayName: string;
  connectionState: RTCPeerConnectionState;
  candidateType: string | null;
  rttMs: number | null;
  stream: MediaStream | null;
}

export interface VoiceRoomChatMessage {
  id: string;
  senderId: string;
  senderName: string;
  fromSelf: boolean;
  text: string;
  sentAt: number;
}

export interface UseVoiceRoomResult {
  status: VoiceRoomStatus;
  roomCode: string | null;
  peers: VoiceRoomPeer[];
  selfDisplayName: string;
  chatMessages: VoiceRoomChatMessage[];
  canSendChat: boolean;
  isMuted: boolean;
  videoMode: VideoMode;
  localVideoStream: MediaStream | null;
  isRoomOwner: boolean;
  moderationMessage: string | null;
  error: string | null;
  mediaError: string | null;
  createRoom(): Promise<void>;
  joinRoom(rawCode: string): Promise<void>;
  leaveRoom(): void;
  setMuted(muted: boolean): void;
  startCamera(): Promise<void>;
  startScreenShare(): Promise<void>;
  stopVideo(): Promise<void>;
  sendChatMessage(text: string): boolean;
  moderateParticipant(peerId: string, action: "kick" | "ban"): Promise<boolean>;
}

type SignalingError = { status: number; code: string; message: string; fatal: boolean };
type VoiceRoomP2POptions = P2PRoomOptions & {
  localStream?: MediaStream;
  onRemoteStream?: (peerId: string, stream: MediaStream | null) => void;
  onReliableChannelOpen?: (peerId: string) => void;
  onSignalingError?: (error: SignalingError) => void;
};

const ROOM_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const ROOM_PATTERN = /^KITH-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/;
const PROFILE_MESSAGE_TYPE = "profile";
const CHAT_MESSAGE_TYPE = "chat";
export const MAX_CHAT_MESSAGE_LENGTH = 500;
const MAX_CHAT_HISTORY = 100;
const CHAT_MESSAGE_ID_PATTERN = /^[a-f0-9]{32}$/i;

function randomBytes(length: number): Uint8Array {
  if (typeof crypto === "undefined" || !crypto.getRandomValues) {
    throw new Error("Secure randomness is unavailable in this browser.");
  }
  return crypto.getRandomValues(new Uint8Array(length));
}

function generateRoomCode(): string {
  const bytes = randomBytes(8);
  return `KITH-${Array.from(bytes, (byte) => ROOM_ALPHABET[byte % ROOM_ALPHABET.length]).join("")}`;
}

function generateSessionId(): string {
  return `v-${Array.from(randomBytes(16), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

function generateChatMessageId(): string {
  return Array.from(randomBytes(16), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function normalizeRoomCode(input: string): string {
  let candidate = input.trim();
  if (candidate.includes("?")) {
    try {
      const url = new URL(candidate, typeof window !== "undefined" ? window.location.href : "https://kith.invalid");
      candidate = url.searchParams.get("room") ?? "";
    } catch {
      candidate = "";
    }
  }
  candidate = candidate.trim().toUpperCase();
  if (!ROOM_PATTERN.test(candidate)) throw new Error("Enter a valid room code (KITH- plus 8 letters or numbers). ");
  return candidate;
}

function cleanDisplayName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim().replace(/\s+/g, " ");
  const hasControlCharacter = Array.from(name).some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint < 0x20 || (codePoint >= 0x7f && codePoint <= 0x9f);
  });
  if (!name || name.length > 24 || hasControlCharacter) return null;
  return name;
}

function cleanChatText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = Array.from(value, (character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint < 0x20 || (codePoint >= 0x7f && codePoint <= 0x9f) ? " " : character;
  }).join("").trim();
  if (!text || text.length > MAX_CHAT_MESSAGE_LENGTH) return null;
  return text;
}

function roomDisplayNames(
  selfId: string | null,
  selfName: string,
  peers: PeerInfo[],
  names: Map<string, string>,
): Map<string, string> {
  const entries = peers.map((peer) => ({
    id: peer.id,
    name: names.get(peer.id) ?? cleanDisplayName(peer.name) ?? "Guest",
  }));
  if (selfId) entries.push({ id: selfId, name: selfName });
  return assignRoomDisplayNames(entries);
}

function signalingMessage(err: SignalingError): string {
  const text = `${err.code} ${err.message}`.toLowerCase();
  if (err.code === "room_not_found") return "This room invite is invalid or has expired. Ask the creator for a new invite.";
  if (err.code === "room_banned") return "This browser profile is banned from this room.";
  if (err.code === "room_kicked") return "The room owner removed this browser profile. You can try rejoining in 30 seconds.";
  if (err.code === "not_room_owner") return "Only the room creator can moderate participants.";
  if (err.code === "participant_not_active") return "That participant is no longer in the room.";
  if (err.status === 503 || /database|vercel.*db|missing.*db|not configured/.test(text)) {
    return "Room signaling is unavailable because the Vercel database is not configured.";
  }
  if (err.code === "room_full" || /full|capacity|limit/.test(text)) return "This room is full. Try creating another room.";
  if (err.status === 0 || err.status >= 500 || /network|fetch|timeout|temporar/.test(text)) {
    return "A temporary signaling or network error occurred. Check your connection and try again.";
  }
  return err.message || "The room could not connect. Please try again.";
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.name === "NotAllowedError") return "Microphone access was denied. Allow microphone access and try again.";
  if (error instanceof Error && (error.name === "NotFoundError" || error.name === "DevicesNotFoundError")) return "No microphone was found. Connect a microphone and try again.";
  if (error instanceof Error && /getUserMedia|media devices|microphone api/i.test(error.message)) return "Microphone access is not supported in this browser. Use a modern browser over HTTPS.";
  return error instanceof Error ? error.message : "Unable to join the voice room. Please try again.";
}

function videoErrorMessage(error: unknown, mode: "camera" | "screen"): string {
  if (error instanceof Error && error.name === "NotAllowedError") {
    return mode === "camera" ? "Camera access was denied. Allow camera access in your browser settings and try again." : "Screen sharing was cancelled or blocked by your browser.";
  }
  if (error instanceof Error && (error.name === "NotFoundError" || error.name === "DevicesNotFoundError")) {
    return "No camera was found. Connect a camera and try again.";
  }
  if (error instanceof Error && error.name === "NotReadableError") {
    return mode === "camera" ? "Your camera is busy in another app. Close that app and try again." : "Your display could not be shared. Try selecting a different window or screen.";
  }
  if (typeof window !== "undefined" && !window.isSecureContext) {
    return "Camera and screen sharing require a secure HTTPS connection.";
  }
  return mode === "camera" ? "Unable to start your camera. Check browser permissions and try again." : "Unable to share your screen. Check browser permissions and try again.";
}

export function useVoiceRoom(profile: DeviceProfile | null): UseVoiceRoomResult {
  const [status, setStatus] = useState<VoiceRoomStatus>("idle");
  const [roomCode, setRoomCode] = useState<string | null>(null);
  const [peers, setPeers] = useState<VoiceRoomPeer[]>([]);
  const [selfDisplayName, setSelfDisplayName] = useState(() => cleanDisplayName(profile?.displayName) ?? "Guest");
  const [chatMessages, setChatMessages] = useState<VoiceRoomChatMessage[]>([]);
  const [chatPeerIds, setChatPeerIds] = useState<Set<string>>(() => new Set());
  const [isMuted, setIsMutedState] = useState(false);
  const [videoMode, setVideoMode] = useState<VideoMode>("off");
  const [localVideoStream, setLocalVideoStream] = useState<MediaStream | null>(null);
  const [isRoomOwner, setIsRoomOwner] = useState(false);
  const [moderationMessage, setModerationMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const roomRef = useRef<P2PRoom | null>(null);
  const mutedRef = useRef(false);
  const streamRef = useRef<MediaStream | null>(null);
  const videoStreamRef = useRef<MediaStream | null>(null);
  const peerInfoRef = useRef<PeerInfo[]>([]);
  const namesRef = useRef(new Map<string, string>());
  const streamsRef = useRef(new Map<string, MediaStream>());
  const selfIdRef = useRef<string | null>(null);
  const selfDisplayNameRef = useRef(selfDisplayName);
  const seenChatMessageIdsRef = useRef(new Set<string>());
  const seenChatMessageOrderRef = useRef<string[]>([]);
  const chatPeerIdsRef = useRef(new Set<string>());
  const generationRef = useRef(0);
  const videoGenerationRef = useRef(0);
  const profileRef = useRef(profile);
  profileRef.current = profile;

  const appendChatMessage = useCallback((message: VoiceRoomChatMessage) => {
    if (seenChatMessageIdsRef.current.has(message.id)) return;
    seenChatMessageIdsRef.current.add(message.id);
    seenChatMessageOrderRef.current.push(message.id);
    if (seenChatMessageOrderRef.current.length > MAX_CHAT_HISTORY * 2) {
      const oldest = seenChatMessageOrderRef.current.shift();
      if (oldest) seenChatMessageIdsRef.current.delete(oldest);
    }
    setChatMessages((current) => [...current, message].slice(-MAX_CHAT_HISTORY));
  }, []);

  const publishPeers = useCallback(() => {
    const rawSelfName = cleanDisplayName(profileRef.current?.displayName) ?? "Guest";
    const displayNames = roomDisplayNames(selfIdRef.current, rawSelfName, peerInfoRef.current, namesRef.current);
    const localName = (selfIdRef.current && displayNames.get(selfIdRef.current)) || rawSelfName;
    selfDisplayNameRef.current = localName;
    setSelfDisplayName(localName);
    setPeers(peerInfoRef.current.map((peer) => ({
      id: peer.id,
      displayName: displayNames.get(peer.id) ?? "Guest",
      connectionState: peer.connectionState,
      candidateType: peer.candidateType,
      rttMs: peer.rttMs,
      stream: streamsRef.current.get(peer.id) ?? null,
    })));
  }, []);

  const leaveRoom = useCallback(() => {
    generationRef.current += 1;
    videoGenerationRef.current += 1;
    const room = roomRef.current;
    roomRef.current = null;
    room?.close();
    for (const track of streamRef.current?.getTracks() ?? []) track.stop();
    streamRef.current = null;
    for (const track of videoStreamRef.current?.getTracks() ?? []) track.stop();
    videoStreamRef.current = null;
    selfIdRef.current = null;
    peerInfoRef.current = [];
    namesRef.current.clear();
    streamsRef.current.clear();
    chatPeerIdsRef.current = new Set();
    setChatPeerIds(chatPeerIdsRef.current);
    seenChatMessageIdsRef.current.clear();
    seenChatMessageOrderRef.current = [];
    setChatMessages([]);
    const rawSelfName = cleanDisplayName(profileRef.current?.displayName) ?? "Guest";
    selfDisplayNameRef.current = rawSelfName;
    setSelfDisplayName(rawSelfName);
    setPeers([]);
    setRoomCode(null);
    setStatus("idle");
    setIsRoomOwner(false);
    setModerationMessage(null);
    mutedRef.current = false;
    setIsMutedState(false);
    setError(null);
    setMediaError(null);
    setVideoMode("off");
    setLocalVideoStream(null);
  }, []);

  const startRoom = useCallback(async (
    rawCode: string,
    roomOptions: { createRoom?: boolean; ownerToken?: string } = {},
  ) => {
    // A repeated call replaces the old session before acquiring new resources.
    leaveRoom();
    const generation = generationRef.current;
    setError(null);
    let code: string;
    try {
      code = normalizeRoomCode(rawCode);
    } catch (cause) {
      setError(errorMessage(cause));
      return;
    }
    const currentProfile = profileRef.current;
    if (!currentProfile) {
      setError("Your device profile is still loading. Try again in a moment.");
      return;
    }
    const ownerToken = roomOptions.createRoom
      ? roomOptions.ownerToken
      : loadRoomOwnerToken(code) ?? undefined;
    if (roomOptions.createRoom && !ownerToken) {
      setError("A secure room-owner key could not be created in this browser.");
      return;
    }
    setRoomCode(code);
    setStatus("requesting-microphone");
    try {
      if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
        throw new Error("getUserMedia is unavailable");
      }
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (generation !== generationRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      streamRef.current = stream;
      for (const track of stream.getAudioTracks()) track.enabled = !mutedRef.current;
      const selfId = generateSessionId();
      selfIdRef.current = selfId;
      publishPeers();
      const options: VoiceRoomP2POptions = {
        room: code,
        selfId,
        roomIdentityId: loadRoomIdentityId(),
        createRoom: roomOptions.createRoom,
        ownerToken,
        name: "",
        localStream: stream,
        onPeersChanged: (next) => {
          peerInfoRef.current = next;
          const alive = new Set(next.map((peer) => peer.id));
          for (const id of namesRef.current.keys()) if (!alive.has(id)) namesRef.current.delete(id);
          for (const id of streamsRef.current.keys()) if (!alive.has(id)) streamsRef.current.delete(id);
          const readyPeers = new Set([...chatPeerIdsRef.current].filter((id) => alive.has(id)));
          if (readyPeers.size !== chatPeerIdsRef.current.size) {
            chatPeerIdsRef.current = readyPeers;
            setChatPeerIds(readyPeers);
          }
          publishPeers();
        },
        onConnected: () => {
          if (generation === generationRef.current) setStatus("in-room");
        },
        onRoomRoleChanged: (owner) => {
          if (generation !== generationRef.current) return;
          setIsRoomOwner(owner);
          if (owner && ownerToken) saveRoomOwnerToken(code, ownerToken);
        },
        onRemoteStream: (peerId, remoteStream) => {
          if (generation !== generationRef.current) return;
          if (remoteStream) streamsRef.current.set(peerId, remoteStream);
          else streamsRef.current.delete(peerId);
          publishPeers();
        },
        onReliableChannelOpen: (peerId) => {
          if (generation !== generationRef.current) return;
          const readyPeers = new Set(chatPeerIdsRef.current);
          readyPeers.add(peerId);
          chatPeerIdsRef.current = readyPeers;
          setChatPeerIds(readyPeers);
          const displayName = cleanDisplayName(profileRef.current?.displayName) ?? "Guest";
          roomRef.current?.send({ type: PROFILE_MESSAGE_TYPE, displayName }, peerId);
        },
        onReliableChannelClosed: (peerId) => {
          if (generation !== generationRef.current || !chatPeerIdsRef.current.has(peerId)) return;
          const readyPeers = new Set(chatPeerIdsRef.current);
          readyPeers.delete(peerId);
          chatPeerIdsRef.current = readyPeers;
          setChatPeerIds(readyPeers);
        },
        onMessage: (from, data, channel) => {
          if (generation !== generationRef.current || channel !== "reliable") return;
          if (typeof data !== "object" || data === null) return;
          const message = data as {
            type?: unknown;
            displayName?: unknown;
            messageId?: unknown;
            text?: unknown;
            sentAt?: unknown;
          };
          if (message.type === PROFILE_MESSAGE_TYPE) {
            const displayName = cleanDisplayName(message.displayName);
            if (!displayName) return;
            namesRef.current.set(from, displayName);
            publishPeers();
            return;
          }
          if (message.type !== CHAT_MESSAGE_TYPE) return;
          if (typeof message.messageId !== "string" || !CHAT_MESSAGE_ID_PATTERN.test(message.messageId)) return;
          const text = cleanChatText(message.text);
          if (!text) return;
          const senderNames = roomDisplayNames(
            selfIdRef.current,
            cleanDisplayName(profileRef.current?.displayName) ?? "Guest",
            peerInfoRef.current,
            namesRef.current,
          );
          const sentAt = typeof message.sentAt === "number" && Number.isFinite(message.sentAt)
            ? Math.min(Math.max(message.sentAt, 0), Date.now())
            : Date.now();
          appendChatMessage({
            id: `${from}:${message.messageId}`,
            senderId: from,
            senderName: senderNames.get(from) ?? "Guest",
            fromSelf: false,
            text,
            sentAt,
          });
        },
        onSignalingError: (signalError) => {
          if (generation !== generationRef.current) return;
          const message = signalingMessage(signalError);
          if (signalError.fatal) {
            leaveRoom();
            setError(message);
          } else {
            setError(message);
          }
        },
        onSignalingRecovered: () => {
          if (generation === generationRef.current) setError(null);
        },
      };
      const room = new P2PRoom(options);
      roomRef.current = room;
      setStatus("connecting");
      await room.join();
      if (generation !== generationRef.current) room.close();
    } catch (cause) {
      if (generation !== generationRef.current) return;
      videoGenerationRef.current += 1;
      for (const track of streamRef.current?.getTracks() ?? []) track.stop();
      streamRef.current = null;
      for (const track of videoStreamRef.current?.getTracks() ?? []) track.stop();
      videoStreamRef.current = null;
      setVideoMode("off");
      setLocalVideoStream(null);
      roomRef.current?.close();
      roomRef.current = null;
      selfIdRef.current = null;
      peerInfoRef.current = [];
      namesRef.current.clear();
      streamsRef.current.clear();
      setPeers([]);
      setStatus("idle");
      setRoomCode(null);
      setIsRoomOwner(false);
      setError(errorMessage(cause));
    }
  }, [appendChatMessage, leaveRoom, publishPeers]);

  const joinRoom = useCallback((rawCode: string) => startRoom(rawCode), [startRoom]);

  const createRoom = useCallback(async () => {
    try {
      const ownerToken = createRoomOwnerToken();
      await startRoom(generateRoomCode(), { createRoom: true, ownerToken });
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }, [startRoom]);

  const moderateParticipant = useCallback(async (
    peerId: string,
    action: "kick" | "ban",
  ): Promise<boolean> => {
    const room = roomRef.current;
    if (!room || !isRoomOwner) {
      setModerationMessage("Only the room creator can moderate participants.");
      return false;
    }
    const result = await room.moderateParticipant(peerId, action);
    setModerationMessage(result.message);
    return result.ok;
  }, [isRoomOwner]);

  const setMuted = useCallback((muted: boolean) => {
    mutedRef.current = muted;
    for (const track of streamRef.current?.getAudioTracks() ?? []) track.enabled = !muted;
    setIsMutedState(muted);
  }, []);

  const stopVideo = useCallback(async () => {
    videoGenerationRef.current += 1;
    const previous = videoStreamRef.current;
    videoStreamRef.current = null;
    await roomRef.current?.setLocalVideoTrack(null).catch(() => {});
    for (const track of previous?.getTracks() ?? []) track.stop();
    setLocalVideoStream(null);
    setVideoMode("off");
    setMediaError(null);
  }, []);

  const startCamera = useCallback(async () => {
    if (status !== "in-room" || !roomRef.current) return;
    const generation = ++videoGenerationRef.current;
    setMediaError(null);
    let nextStream: MediaStream | null = null;
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error("camera-not-supported");
      nextStream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30, max: 30 } },
        audio: false,
      });
      const track = nextStream.getVideoTracks()[0];
      if (!track) throw new Error("camera-not-found");
      if (generation !== videoGenerationRef.current || !roomRef.current) {
        nextStream.getTracks().forEach((mediaTrack) => mediaTrack.stop());
        return;
      }
      const previous = videoStreamRef.current;
      await roomRef.current.setLocalVideoTrack(track);
      if (generation !== videoGenerationRef.current || !roomRef.current) {
        nextStream.getTracks().forEach((mediaTrack) => mediaTrack.stop());
        return;
      }
      videoStreamRef.current = nextStream;
      setLocalVideoStream(nextStream);
      setVideoMode("camera");
      track.addEventListener("ended", () => {
        if (generation === videoGenerationRef.current && videoStreamRef.current === nextStream) void stopVideo();
      }, { once: true });
      for (const mediaTrack of previous?.getTracks() ?? []) mediaTrack.stop();
    } catch (cause) {
      nextStream?.getTracks().forEach((track) => track.stop());
      if (generation === videoGenerationRef.current) setMediaError(videoErrorMessage(cause, "camera"));
    }
  }, [status, stopVideo]);

  const startScreenShare = useCallback(async () => {
    if (status !== "in-room" || !roomRef.current) return;
    const generation = ++videoGenerationRef.current;
    setMediaError(null);
    let nextStream: MediaStream | null = null;
    try {
      if (!navigator.mediaDevices?.getDisplayMedia) throw new Error("screen-share-not-supported");
      nextStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      const track = nextStream.getVideoTracks()[0];
      if (!track) throw new Error("screen-share-no-track");
      if (generation !== videoGenerationRef.current || !roomRef.current) {
        nextStream.getTracks().forEach((mediaTrack) => mediaTrack.stop());
        return;
      }
      const previous = videoStreamRef.current;
      await roomRef.current.setLocalVideoTrack(track);
      if (generation !== videoGenerationRef.current || !roomRef.current) {
        nextStream.getTracks().forEach((mediaTrack) => mediaTrack.stop());
        return;
      }
      videoStreamRef.current = nextStream;
      setLocalVideoStream(nextStream);
      setVideoMode("screen");
      track.addEventListener("ended", () => {
        if (generation === videoGenerationRef.current && videoStreamRef.current === nextStream) void stopVideo();
      }, { once: true });
      for (const mediaTrack of previous?.getTracks() ?? []) mediaTrack.stop();
    } catch (cause) {
      nextStream?.getTracks().forEach((track) => track.stop());
      if (generation === videoGenerationRef.current) setMediaError(videoErrorMessage(cause, "screen"));
    }
  }, [status, stopVideo]);

  const sendChatMessage = useCallback((rawText: string): boolean => {
    const text = cleanChatText(rawText);
    const room = roomRef.current;
    const senderId = selfIdRef.current;
    if (!text || !room || !senderId) return false;

    const messageId = generateChatMessageId();
    const sentAt = Date.now();
    const sentCount = room.send({ type: CHAT_MESSAGE_TYPE, messageId, text, sentAt });
    if (sentCount < 1) return false;

    appendChatMessage({
      id: `${senderId}:${messageId}`,
      senderId,
      senderName: selfDisplayNameRef.current,
      fromSelf: true,
      text,
      sentAt,
    });
    return true;
  }, [appendChatMessage]);

  useEffect(() => {
    if (status !== "in-room") return;
    const displayName = cleanDisplayName(profile?.displayName) ?? "Guest";
    roomRef.current?.send({ type: PROFILE_MESSAGE_TYPE, displayName });
    publishPeers();
  }, [profile?.displayName, status, publishPeers]);

  useEffect(() => () => {
    generationRef.current += 1;
    videoGenerationRef.current += 1;
    roomRef.current?.close();
    roomRef.current = null;
    for (const track of streamRef.current?.getTracks() ?? []) track.stop();
    streamRef.current = null;
    for (const track of videoStreamRef.current?.getTracks() ?? []) track.stop();
    videoStreamRef.current = null;
    selfIdRef.current = null;
    peerInfoRef.current = [];
    namesRef.current.clear();
    streamsRef.current.clear();
    chatPeerIdsRef.current.clear();
  }, []);

  return {
    status,
    roomCode,
    peers,
    selfDisplayName,
    chatMessages,
    canSendChat: chatPeerIds.size > 0,
    isMuted,
    videoMode,
    localVideoStream,
    isRoomOwner,
    moderationMessage,
    error,
    mediaError,
    createRoom,
    joinRoom,
    leaveRoom,
    setMuted,
    startCamera,
    startScreenShare,
    stopVideo,
    sendChatMessage,
    moderateParticipant,
  };
}
