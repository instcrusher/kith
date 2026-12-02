const DEVICE_PROFILE_KEY = "kith.device-profile.v1";

export const USERNAME_CHANGE_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;

export type DeviceProfile = {
  id: string;
  displayName: string;
  usernameChangedAt: number | null;
};

export type UsernameChangeResult =
  | { ok: true; profile: DeviceProfile }
  | {
      ok: false;
      reason: "empty" | "too-long" | "unchanged" | "cooldown";
      nextAllowedAt?: number;
    };

let memoryProfile: DeviceProfile | null = null;

function createUniqueId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }

  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  }

  return `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function isDeviceProfile(value: unknown): value is DeviceProfile {
  if (typeof value !== "object" || value === null) return false;
  const profile = value as Partial<DeviceProfile>;
  return (
    typeof profile.id === "string" &&
    profile.id.length > 0 &&
    typeof profile.displayName === "string" &&
    (profile.usernameChangedAt === null ||
      (typeof profile.usernameChangedAt === "number" && Number.isFinite(profile.usernameChangedAt)))
  );
}

function makeProfile(): DeviceProfile {
  const id = createUniqueId();
  return {
    id,
    displayName: `Guest-${id.replace(/[^a-zA-Z0-9]/g, "").slice(-6).toUpperCase()}`,
    usernameChangedAt: null,
  };
}

function storeProfile(profile: DeviceProfile): void {
  memoryProfile = profile;
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(DEVICE_PROFILE_KEY, JSON.stringify(profile));
  } catch {
    // Keep the profile usable for this browser session when storage is unavailable.
  }
}

export function loadOrCreateDeviceProfile(): DeviceProfile {
  if (typeof window !== "undefined") {
    try {
      const raw = window.localStorage.getItem(DEVICE_PROFILE_KEY);
      if (raw) {
        const parsed: unknown = JSON.parse(raw);
        if (isDeviceProfile(parsed)) {
          memoryProfile = parsed;
          return parsed;
        }
      }
    } catch {
      // Fall through to the in-memory or new profile.
    }
  }

  if (memoryProfile) return memoryProfile;
  const profile = makeProfile();
  storeProfile(profile);
  return profile;
}

export function getNextUsernameChangeAt(profile: DeviceProfile): number | null {
  return profile.usernameChangedAt === null
    ? null
    : profile.usernameChangedAt + USERNAME_CHANGE_INTERVAL_MS;
}

export function changeDeviceUsername(
  profile: DeviceProfile,
  requestedName: string,
  now = Date.now(),
): UsernameChangeResult {
  const displayName = requestedName.trim().replace(/\s+/g, " ");
  if (!displayName) return { ok: false, reason: "empty" };
  if (displayName.length > 24) return { ok: false, reason: "too-long" };
  if (displayName === profile.displayName) return { ok: false, reason: "unchanged" };

  const nextAllowedAt = getNextUsernameChangeAt(profile);
  if (nextAllowedAt !== null && now < nextAllowedAt) {
    return { ok: false, reason: "cooldown", nextAllowedAt };
  }

  const updated: DeviceProfile = {
    ...profile,
    displayName,
    usernameChangedAt: now,
  };
  storeProfile(updated);
  return { ok: true, profile: updated };
}
