const STORAGE_KEY = "kith.room-identity.v1";
const ID_PATTERN = /^[a-f0-9]{64}$/;

let memoryIdentityId: string | null = null;

function createIdentityId(): string {
  if (typeof crypto === "undefined" || typeof crypto.getRandomValues !== "function") {
    throw new Error("Secure randomness is unavailable in this browser.");
  }
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** A fresh session secret sent only to the signaling server, never to peers. */
export function createRoomSessionToken(): string {
  return createIdentityId();
}

/** A random, device-local identity used for room bans; it is never shown to peers. */
export function loadRoomIdentityId(): string {
  if (memoryIdentityId) return memoryIdentityId;

  if (typeof window !== "undefined") {
    try {
      const stored = window.localStorage.getItem(STORAGE_KEY);
      if (stored && ID_PATTERN.test(stored)) {
        memoryIdentityId = stored;
        return stored;
      }
    } catch {
      // Use the session-only identity below when local storage is unavailable.
    }
  }

  memoryIdentityId = createIdentityId();
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(STORAGE_KEY, memoryIdentityId);
    } catch {
      // The identity remains stable for this page session.
    }
  }
  return memoryIdentityId;
}
