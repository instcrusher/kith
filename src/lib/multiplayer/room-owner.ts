const STORAGE_KEY = "kith.room-owner-tokens.v1";
const ROOM_CODE_PATTERN = /^KITH-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/;
const OWNER_TOKEN_PATTERN = /^[a-f0-9]{64}$/;
const MAX_STORED_OWNER_ROOMS = 100;

const memoryTokens = new Map<string, string>();

export function isValidRoomOwnerToken(value: unknown): value is string {
  return typeof value === "string" && OWNER_TOKEN_PATTERN.test(value);
}

export function createRoomOwnerToken(): string {
  if (typeof crypto === "undefined" || typeof crypto.getRandomValues !== "function") {
    throw new Error("Secure randomness is unavailable in this browser.");
  }
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function readTokens(): Map<string, string> {
  const tokens = new Map(memoryTokens);
  if (typeof window === "undefined") return tokens;

  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return tokens;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return tokens;
    for (const [roomCode, token] of Object.entries(parsed)) {
      if (ROOM_CODE_PATTERN.test(roomCode) && isValidRoomOwnerToken(token)) {
        tokens.set(roomCode, token);
      }
    }
  } catch {
    // Keep any in-memory owner keys usable for this browser session.
  }
  return tokens;
}

function writeTokens(tokens: Map<string, string>): void {
  const bounded = [...tokens.entries()].slice(-MAX_STORED_OWNER_ROOMS);
  memoryTokens.clear();
  for (const [roomCode, token] of bounded) memoryTokens.set(roomCode, token);

  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(bounded)));
  } catch {
    // The in-memory copy still works until this browser session ends.
  }
}

export function loadRoomOwnerToken(roomCode: string): string | null {
  if (!ROOM_CODE_PATTERN.test(roomCode)) return null;
  const token = readTokens().get(roomCode);
  return isValidRoomOwnerToken(token) ? token : null;
}

export function saveRoomOwnerToken(roomCode: string, token: string): void {
  if (!ROOM_CODE_PATTERN.test(roomCode) || !isValidRoomOwnerToken(token)) return;
  const tokens = readTokens();
  tokens.delete(roomCode);
  tokens.set(roomCode, token);
  writeTokens(tokens);
}
