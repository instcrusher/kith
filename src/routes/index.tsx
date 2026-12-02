import { useEffect, useRef, useState, type FormEvent } from "react";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { Ban, Camera, CameraOff, Check, ChevronDown, CircleUserRound, Copy, Hash, Headphones, Link2, LoaderCircle, Mic, MicOff, MonitorUp, PhoneOff, Plus, Radio, Send, Settings2, ShieldCheck, Sparkles, Users, UserRoundX, Volume2, X } from "lucide-react";
import { changeDeviceUsername, getNextUsernameChangeAt, loadOrCreateDeviceProfile, type DeviceProfile } from "@/lib/device-profile";
import { MAX_CHAT_MESSAGE_LENGTH, useVoiceRoom, type VoiceRoomChatMessage } from "@/lib/multiplayer/use-voice-room";

export const Route = createFileRoute("/")({
  validateSearch: (search: Record<string, unknown>) => ({ room: typeof search.room === "string" ? search.room.slice(0, 80) : undefined }),
  component: Home,
});

function Home() {
  const search = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const [profile, setProfile] = useState<DeviceProfile | null>(null);
  const [profileOpen, setProfileOpen] = useState(false);
  const [usernameDraft, setUsernameDraft] = useState("");
  const [profileMessage, setProfileMessage] = useState<string | null>(null);
  const [roomDraft, setRoomDraft] = useState(search.room ?? "");
  const [shareMessage, setShareMessage] = useState<string | null>(null);
  const lastActiveRoom = useRef<string | null>(null);
  const voice = useVoiceRoom(profile);

  useEffect(() => {
    const localProfile = loadOrCreateDeviceProfile();
    setProfile(localProfile);
    setUsernameDraft(localProfile.displayName);
  }, []);
  useEffect(() => { if (search.room) setRoomDraft(search.room); }, [search.room]);
  useEffect(() => {
    if (voice.roomCode) {
      lastActiveRoom.current = voice.roomCode;
      void navigate({ search: (previous) => ({ ...previous, room: voice.roomCode ?? undefined }), replace: true });
    } else if (lastActiveRoom.current) {
      lastActiveRoom.current = null;
      void navigate({ search: (previous) => ({ ...previous, room: undefined }), replace: true });
    }
  }, [voice.roomCode, navigate]);

  if (!profile) return <main className="loading-shell" aria-label="Loading Kith Talk"><div className="loading-mark"><Radio /></div><div className="loading-line" /><div className="loading-card" /></main>;

  const nextUsernameChangeAt = getNextUsernameChangeAt(profile);
  const usernameLocked = nextUsernameChangeAt !== null && Date.now() < nextUsernameChangeAt;
  const isInRoom = voice.status !== "idle";
  const participantCount = 1 + voice.peers.length;

  function onUsernameSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setProfileMessage(null);
    const result = changeDeviceUsername(profile!, usernameDraft);
    if (!result.ok) {
      if (result.reason === "cooldown" && result.nextAllowedAt) setProfileMessage(`You can change your username again on ${formatDateTime(result.nextAllowedAt)}.`);
      else if (result.reason === "unchanged") setProfileMessage("That is already your username.");
      else if (result.reason === "too-long") setProfileMessage("Choose a username with 24 characters or fewer.");
      else setProfileMessage("Enter a username before saving.");
      return;
    }
    setProfile(result.profile);
    setUsernameDraft(result.profile.displayName);
    setProfileMessage("Username updated. You can change it again in seven days.");
  }
  async function copyText(value: string): Promise<boolean> {
    try { await navigator.clipboard.writeText(value); return true; } catch { return false; }
  }
  async function copyDeviceCode() {
    setProfileMessage((await copyText(profile!.id)) ? "Device code copied." : "Copy is unavailable here; select the code and copy it.");
  }
  async function copyInvite() {
    if (!voice.roomCode || typeof window === "undefined") return;
    const url = new URL("/", window.location.origin);
    url.searchParams.set("room", voice.roomCode);
    const copied = await copyText(url.toString());
    setShareMessage(copied ? "Invite link copied." : "Copy is unavailable. Share the room code instead.");
    window.setTimeout(() => setShareMessage(null), 3500);
  }
  function onJoinSubmit(event: FormEvent<HTMLFormElement>) { event.preventDefault(); setShareMessage(null); void voice.joinRoom(roomDraft); }
  function onStartRoom() { setShareMessage(null); void voice.createRoom(); }
  async function onModerateParticipant(peerId: string, name: string, action: "kick" | "ban") {
    const message = action === "ban"
      ? `Ban ${name} from this room on this browser profile? The ban lasts until the room expires after 30 days without activity. They can still use another browser or clear site data.`
      : `Kick ${name} from this room? Their browser profile will be disconnected and can rejoin after 30 seconds.`;
    if (typeof window === "undefined" || !window.confirm(message)) return;
    await voice.moderateParticipant(peerId, action);
  }
  function toggleProfile() {
    setProfileOpen((open) => !open);
    setUsernameDraft(profile!.displayName);
    setProfileMessage(null);
  }

  return (
    <main className="kith-app">
      <nav className="server-rail" aria-label="Servers">
        <a className="rail-logo" href="/" aria-label="Kith Talk home"><Radio size={22} /></a><span className="rail-divider" />
        <a className="server-icon server-icon-active" href="/" aria-label="Kith Talk server"><span>K</span></a>
        <button className="server-icon server-add" type="button" onClick={onStartRoom} aria-label="Create a voice room" title="Create a voice room"><Plus size={23} /></button>
        <div className="rail-bottom"><span className="rail-status-dot" title="Kith Talk is ready" /></div>
      </nav>

      <aside className="channel-sidebar" aria-label="Kith Talk channels">
        <div className="sidebar-top"><div className="server-title"><span className="server-title-mark"><Radio size={17} /></span><span>Kith Talk</span><ChevronDown size={15} /></div><p className="sidebar-subtitle">YOUR LITTLE CORNER OF THE INTERNET</p></div>
        <div className="sidebar-content">
          <p className="sidebar-label">TEXT CHANNELS <span /></p>
          <a className={!isInRoom ? "channel-link channel-link-active" : "channel-link"} href="/" aria-current={!isInRoom ? "page" : undefined}><Hash size={18} /><span>welcome</span>{!isInRoom && <span className="channel-unread" />}</a>
          <a className={isInRoom ? "channel-link channel-link-active" : "channel-link"} href={isInRoom ? "#voice-room" : "#create-room"} onClick={(event) => { if (!isInRoom) { event.preventDefault(); document.getElementById("create-room")?.scrollIntoView({ behavior: "smooth" }); } }} aria-current={isInRoom ? "page" : undefined}><Hash size={18} /><span>voice-lounge</span>{isInRoom && <span className="channel-live-dot" title="Room active" />}</a>
          <div className="sidebar-group-heading"><p className="sidebar-label">VOICE CHANNELS</p></div>
          <button type="button" className={`voice-channel ${isInRoom ? "voice-channel-active" : ""}`} onClick={isInRoom ? () => document.getElementById("voice-room")?.scrollIntoView({ behavior: "smooth" }) : onStartRoom}><Volume2 size={18} /><span>Hangout room</span>{isInRoom ? <span className="voice-count">{participantCount}</span> : <Plus size={16} className="voice-add" />}</button>
          {isInRoom ? <div className="voice-occupants"><div className="mini-avatar">{voice.selfDisplayName.charAt(0).toUpperCase()}</div><span>{voice.selfDisplayName}</span><span className="voice-mic-indicator"><Mic size={13} /></span>{voice.peers.map((peer) => <div key={peer.id} className="voice-occupant-row"><div className="mini-avatar mini-avatar-peer">{(peer.displayName || "G").charAt(0).toUpperCase()}</div><span className="truncate">{peer.displayName || "Guest"}</span><span className="voice-mic-indicator"><Mic size={13} /></span></div>)}</div> : <p className="sidebar-hint">Hop in and catch up with your people.</p>}
          <div className="sidebar-note"><Sparkles size={16} /><p>Made for the moments between the big moments.</p></div>
        </div>
        <div className="user-panel"><button type="button" className="user-profile-button" onClick={toggleProfile} aria-expanded={profileOpen} aria-controls="profile-panel"><Avatar name={profile.displayName} size="small" /><span className="user-details"><span className="user-name">{profile.displayName}</span><span className="user-status">online · this device</span></span><Settings2 size={18} className="user-settings-icon" /></button></div>
      </aside>

      <section className="stage-shell">
        <header className="channel-header">
          <div className="mobile-brand"><span className="server-title-mark"><Radio size={16} /></span><span>Kith Talk</span></div>
          <div className="channel-heading"><span className="channel-heading-icon">{isInRoom ? <Volume2 size={18} /> : <Hash size={19} />}</span><div className="channel-heading-copy"><h1>{isInRoom ? "Hangout room" : "welcome"}</h1><p>{isInRoom ? voice.roomCode : "Your space to talk, share and catch up."}</p></div></div>
          <div className="header-actions">{isInRoom && <span className={`connection-pill ${voice.status === "in-room" ? "connection-pill-live" : ""}`}><span />{voice.status === "in-room" ? "Voice connected" : "Connecting"}</span>}{isInRoom && <button type="button" className="icon-button header-invite" onClick={() => void copyInvite()} aria-label="Copy room invite" title="Copy room invite">{shareMessage === "Invite link copied." ? <Check size={18} /> : <Link2 size={18} />}</button>}<button type="button" className="icon-button header-profile" onClick={toggleProfile} aria-label="Open profile settings" aria-expanded={profileOpen}><CircleUserRound size={19} /></button></div>
        </header>
        {profileOpen && <ProfilePanel profile={profile} usernameDraft={usernameDraft} setUsernameDraft={setUsernameDraft} usernameLocked={usernameLocked} nextUsernameChangeAt={nextUsernameChangeAt} profileMessage={profileMessage} onClose={() => setProfileOpen(false)} onSubmit={onUsernameSubmit} onCopyDeviceCode={() => void copyDeviceCode()} />}

        {isInRoom ? (
          <section id="voice-room" className="room-layout" aria-label="Voice room">
            <div className="call-column">
              <div className="call-column-heading"><div><span className="eyebrow">VOICE CHANNEL</span><h2>You're in good company.</h2><p>{voice.status === "connecting" ? "Finding your people…" : voice.peers.length ? `${participantCount} people are here together` : "Your room is open. Invite someone in."}</p></div><div className="participant-total"><Users size={17} /><span>{participantCount}</span><span className="participant-total-label">online</span></div></div>
              {voice.error && <p className="inline-alert" role="alert">{voice.error}</p>}
              {voice.mediaError && <p className="inline-alert media-alert" role="alert">{voice.mediaError}</p>}
              {voice.moderationMessage && <p className="inline-notice" role="status" aria-live="polite"><ShieldCheck size={16} />{voice.moderationMessage}</p>}
              {shareMessage && <p className="sr-only" role="status" aria-live="polite">{shareMessage}</p>}
              {participantCount > 8 && <p className="inline-notice">Large room: peer-to-peer voice works best with eight or fewer people.</p>}
              <div className="participant-grid">
                <ParticipantCard name={voice.selfDisplayName} isSelf muted={voice.isMuted} isRoomOwner={voice.isRoomOwner} stream={voice.localVideoStream} videoMode={voice.videoMode} />
                {voice.peers.map((peer) => <ParticipantCard key={peer.id} name={peer.displayName || "Guest"} connectionState={peer.connectionState} stream={peer.stream} canModerate={voice.isRoomOwner} onKick={() => void onModerateParticipant(peer.id, peer.displayName || "Participant", "kick")} onBan={() => void onModerateParticipant(peer.id, peer.displayName || "Participant", "ban")} />)}
                {voice.peers.length === 0 && <button type="button" className="invite-empty-card" onClick={() => void copyInvite()}><span className="invite-empty-icon"><Plus size={20} /></span><span className="invite-empty-title">Invite your people</span><span className="invite-empty-copy">Share the room link and they can join without signing in.</span><span className="invite-empty-action">Copy invite link <Link2 size={14} /></span></button>}
              </div>
              <div className="call-controls" aria-label="Call controls">
                <button type="button" className={`call-control ${voice.isMuted ? "call-control-danger" : ""}`} aria-pressed={voice.isMuted} aria-label={voice.isMuted ? "Unmute microphone" : "Mute microphone"} onClick={() => voice.setMuted(!voice.isMuted)}><span className="call-control-icon">{voice.isMuted ? <MicOff size={19} /> : <Mic size={19} />}</span><span>{voice.isMuted ? "Unmute" : "Mute"}</span></button>
                <button type="button" className={`call-control ${voice.videoMode === "camera" ? "call-control-selected" : ""}`} disabled={voice.status !== "in-room"} aria-pressed={voice.videoMode === "camera"} aria-label={voice.videoMode === "camera" ? "Turn camera off" : "Turn camera on"} onClick={() => void (voice.videoMode === "camera" ? voice.stopVideo() : voice.startCamera())}><span className="call-control-icon">{voice.videoMode === "camera" ? <Camera size={19} /> : <CameraOff size={19} />}</span><span>{voice.videoMode === "camera" ? "Camera on" : "Camera"}</span></button>
                <button type="button" className={`call-control ${voice.videoMode === "screen" ? "call-control-selected" : ""}`} disabled={voice.status !== "in-room"} aria-pressed={voice.videoMode === "screen"} aria-label={voice.videoMode === "screen" ? "Stop sharing screen" : "Share screen"} onClick={() => void (voice.videoMode === "screen" ? voice.stopVideo() : voice.startScreenShare())}><span className="call-control-icon">{voice.videoMode === "screen" ? <Check size={19} /> : <MonitorUp size={19} />}</span><span>{voice.videoMode === "screen" ? "Sharing" : "Share screen"}</span></button>
                <button type="button" className="leave-control" onClick={voice.leaveRoom} aria-label="Leave voice room"><PhoneOff size={19} /><span>Leave</span></button>
              </div>
              <p className="privacy-caption">Your voice, video and messages are sent directly to people in this room. Nothing is recorded.</p>
            </div>
            <RoomChatPanel messages={voice.chatMessages} canSend={voice.canSendChat} hasPeers={voice.peers.length > 0} onSend={voice.sendChatMessage} />
          </section>
        ) : (
          <section className="welcome-layout" aria-label="Welcome to Kith Talk">
            <div className="welcome-copy"><div className="welcome-chip"><span className="welcome-chip-dot" /><span>A softer corner of the internet</span></div><h2>Good talks.<br /><span>Good people.</span></h2><p className="welcome-lede">Make a room, invite your favorite humans, and settle in. Voice, video and chat—all together, no account needed.</p><div className="welcome-perks"><span><Volume2 size={16} /> Voice & video</span><span><Users size={16} /> Invite-only rooms</span><span><ShieldCheck size={16} /> Nothing saved</span></div><div className="welcome-orb orb-one" /><div className="welcome-orb orb-two" /></div>
            <div className="room-start-card" id="create-room"><div className="room-start-top"><span className="room-start-icon"><Headphones size={21} /></span><span className="room-start-badge"><span /> READY WHEN YOU ARE</span></div><h3>Start a little hangout</h3><p>One click opens your room. Share the invite and your people can drop in.</p><button type="button" onClick={onStartRoom} disabled={voice.status !== "idle"} className="create-room-button">{voice.status === "requesting-microphone" || voice.status === "connecting" ? <LoaderCircle size={18} className="animate-spin" /> : <Plus size={19} />}{voice.status === "requesting-microphone" ? "Allow your microphone…" : voice.status === "connecting" ? "Opening your room…" : "Create a voice room"}</button><div className="join-divider"><span />or join with an invite<span /></div><form onSubmit={onJoinSubmit} className="join-form"><label className="sr-only" htmlFor="room-code">Room code or invite link</label><input id="room-code" name="room-code" type="text" autoCapitalize="characters" autoComplete="off" spellCheck={false} maxLength={160} placeholder="KITH-XXXXXXXX or invite link" value={roomDraft} onChange={(event) => setRoomDraft(event.target.value)} /><button type="submit" disabled={voice.status !== "idle" || !roomDraft.trim()}>Join room <span>→</span></button></form>{voice.error && <p className="inline-alert" role="alert">{voice.error}</p>}<details className="privacy-details"><summary><ShieldCheck size={15} /> Room access & privacy</summary><p>Anyone with the invite can join. Rooms support up to 50 people, but peer-to-peer voice works best with eight or fewer. The room creator can kick or ban; voice and chat are not stored. Other participants may learn one another’s network address.</p></details></div>
            <div className="welcome-footer"><span>MADE FOR THE PEOPLE YOU MISS</span><span>Kith Talk · your profile stays on this device</span></div>
          </section>
        )}
      </section>
    </main>
  );
}

function Avatar({ name, size = "large" }: { name: string; size?: "small" | "large" }) {
  return <span className={`avatar avatar-${size}`} aria-hidden="true">{name.trim().charAt(0).toUpperCase() || "?"}</span>;
}

function ProfilePanel({ profile, usernameDraft, setUsernameDraft, usernameLocked, nextUsernameChangeAt, profileMessage, onClose, onSubmit, onCopyDeviceCode }: {
  profile: DeviceProfile; usernameDraft: string; setUsernameDraft: (value: string) => void; usernameLocked: boolean; nextUsernameChangeAt: number | null; profileMessage: string | null; onClose: () => void; onSubmit: (event: FormEvent<HTMLFormElement>) => void; onCopyDeviceCode: () => void;
}) {
  return <section className="profile-panel" id="profile-panel" aria-label="Device profile settings"><div className="profile-panel-head"><div className="profile-panel-title"><Avatar name={profile.displayName} size="small" /><div><span className="eyebrow">YOUR PROFILE</span><h2>{profile.displayName}</h2></div></div><button type="button" className="icon-button" aria-label="Close profile settings" onClick={onClose}><X size={17} /></button></div><p className="profile-explainer">No sign-in needed. This profile belongs to this browser only.</p><form onSubmit={onSubmit} className="profile-form"><label htmlFor="username">Display name</label><input id="username" name="username" type="text" autoComplete="nickname" maxLength={24} value={usernameDraft} onChange={(event) => setUsernameDraft(event.target.value)} /><p>You can change your name once every seven days. Names are limited to 24 characters.</p>{nextUsernameChangeAt && <span className="profile-change-date">Next change {formatDateTime(nextUsernameChangeAt)}.</span>}<button type="submit" disabled={usernameLocked || !usernameDraft.trim().replace(/\s+/g, " ") || usernameDraft.trim().replace(/\s+/g, " ") === profile.displayName}>Save name</button></form><div className="device-code-block"><span className="eyebrow">DEVICE CODE</span><code>{profile.id}</code><button type="button" onClick={onCopyDeviceCode}><Copy size={14} /> Copy code</button></div>{profileMessage && <p className="profile-message" role="status" aria-live="polite">{profileMessage}</p>}</section>;
}

function ParticipantCard({ name, isSelf = false, muted = false, isRoomOwner = false, connectionState, stream, videoMode = "off", canModerate = false, onKick, onBan }: {
  name: string; isSelf?: boolean; muted?: boolean; isRoomOwner?: boolean; connectionState?: RTCPeerConnectionState; stream?: MediaStream | null; videoMode?: string; canModerate?: boolean; onKick?: () => void; onBan?: () => void;
}) {
  const connected = isSelf || connectionState === "connected";
  const stateLabel = isSelf ? (isRoomOwner ? "Host" : muted ? "Mic muted" : "You") : connected ? "Connected" : connectionState === "failed" ? "Connection failed" : "Connecting";
  const hasVideo = useHasLiveVideo(stream);
  const modeLabel = isSelf ? (videoMode === "screen" ? "You're sharing your screen" : "Your camera is on") : "Video is on";
  const initial = name.trim().charAt(0).toUpperCase() || "?";
  return <article className={`participant-card ${isSelf ? "participant-card-self" : ""} ${hasVideo ? "participant-card-video" : ""}`}>
    {stream && !isSelf && <AudioSink stream={stream} />}
    <div className={`participant-visual ${hasVideo ? "participant-visual-live" : ""}`}>{stream && <VideoSurface stream={stream} />}{!hasVideo && <div className={`participant-avatar ${connected ? "participant-avatar-connected" : ""}`}>{initial}</div>}<span className={`participant-state ${connected ? "" : "participant-state-waiting"}`}><span />{stateLabel}</span>{hasVideo && <span className="video-live-label">{modeLabel}</span>}{isSelf && muted && <span className="muted-indicator" title="Microphone muted"><MicOff size={14} /></span>}</div>
    <div className="participant-meta"><div className="participant-name-block"><h3>{name}</h3><p>{isSelf ? "This device" : connectionState === "failed" ? "Try rejoining the room" : "In the room"}</p></div>{canModerate && !isSelf ? <div className="moderation-actions"><button type="button" aria-label={`Kick ${name}`} title="Kick participant" onClick={onKick}><UserRoundX size={15} /></button><button type="button" aria-label={`Ban ${name}`} title="Ban participant" onClick={onBan}><Ban size={15} /></button></div> : isSelf && !muted ? <Mic size={16} className="participant-mic" aria-label="Microphone on" /> : null}</div>
  </article>;
}

function useHasLiveVideo(stream?: MediaStream | null) {
  const [hasVideo, setHasVideo] = useState(false);
  useEffect(() => {
    const tracks = stream?.getVideoTracks() ?? [];
    const update = () => setHasVideo(tracks.some((track) => track.readyState === "live" && !track.muted));
    update();
    for (const track of tracks) { track.addEventListener("unmute", update); track.addEventListener("mute", update); track.addEventListener("ended", update); }
    return () => { for (const track of tracks) { track.removeEventListener("unmute", update); track.removeEventListener("mute", update); track.removeEventListener("ended", update); } };
  }, [stream]);
  return hasVideo;
}

function VideoSurface({ stream }: { stream: MediaStream }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.srcObject = stream;
    void video.play().catch(() => {});
    return () => { video.srcObject = null; };
  }, [stream]);
  return <video ref={videoRef} autoPlay playsInline muted className="participant-video" aria-label="Participant video" />;
}

function AudioSink({ stream }: { stream: MediaStream }) {
  const audioRef = useRef<HTMLAudioElement>(null);
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.srcObject = stream;
    void audio.play().catch(() => {});
    return () => { audio.srcObject = null; };
  }, [stream]);
  return <audio ref={audioRef} autoPlay playsInline className="sr-only" aria-hidden="true" />;
}

function RoomChatPanel({ messages, canSend, hasPeers, onSend }: { messages: VoiceRoomChatMessage[]; canSend: boolean; hasPeers: boolean; onSend: (text: string) => boolean }) {
  const [draft, setDraft] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const logRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const log = logRef.current;
    if (!log) return;
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    log.scrollTo({ top: log.scrollHeight, behavior: reduceMotion ? "auto" : "smooth" });
  }, [messages.length]);
  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft.trim()) return;
    if (onSend(draft)) { setDraft(""); setNotice(null); } else setNotice("Chat is reconnecting. Try again in a moment.");
  }
  const connectingText = hasPeers ? "Connecting chat…" : "Waiting for someone to join";
  return (
    <aside className="chat-panel" aria-label="Room chat">
      <header className="chat-header">
        <div className="chat-header-icon"><Hash size={17} /></div>
        <div className="chat-header-copy">
          <h2>room-chat</h2>
          <p>{canSend ? "Say something nice" : connectingText}</p>
        </div>
        <span className="chat-not-saved" title="Messages are not saved">LIVE</span>
      </header>
      <div ref={logRef} role="log" aria-live="polite" aria-relevant="additions text" aria-label="Chat messages" className="chat-log">
        {messages.length === 0 ? (
          <div className="chat-empty">
            <div className="chat-empty-icon"><Hash size={20} /></div>
            <h3>Welcome to the conversation</h3>
            <p>{canSend ? "This is the start of your room chat. Say hi!" : hasPeers ? "The room chat is connecting. One moment…" : "The chat opens as soon as another person joins."}</p>
          </div>
        ) : messages.map((message) => <ChatMessage key={message.id} message={message} />)}
      </div>
      <form onSubmit={onSubmit} className="chat-compose">
        <label className="sr-only" htmlFor="room-chat-message">Message</label>
        <input id="room-chat-message" name="room-chat-message" type="text" autoComplete="off" maxLength={MAX_CHAT_MESSAGE_LENGTH} disabled={!canSend} value={draft} onChange={(event) => { setDraft(event.target.value); setNotice(null); }} placeholder={canSend ? "Message the room…" : connectingText} />
        <button type="submit" aria-label="Send message" disabled={!canSend || !draft.trim()}><Send size={17} /></button>
      </form>
      <div className="chat-footnote" role={notice ? "status" : undefined}>{notice ?? "Messages are temporary and visible to everyone here."}</div>
    </aside>
  );
}

function ChatMessage({ message }: { message: VoiceRoomChatMessage }) {
  return <article className={`chat-message ${message.fromSelf ? "chat-message-self" : ""}`}><Avatar name={message.senderName} size="small" /><div className="chat-message-content"><header><span>{message.senderName}</span><time dateTime={new Date(message.sentAt).toISOString()}>{formatChatTime(message.sentAt)}</time></header><p>{message.text}</p></div></article>;
}

function formatDateTime(value: string | number): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Recently" : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}
function formatChatTime(value: number): string { return new Date(value).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }); }
