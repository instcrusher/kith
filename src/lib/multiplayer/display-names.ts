export interface RoomNameEntry {
  id: string;
  name: string;
}

function nameKey(value: string): string {
  return value.normalize("NFKC").toLowerCase();
}

function normalizedName(value: string): string {
  return value.trim().replace(/\s+/g, " ") || "Guest";
}

/**
 * Assign stable, room-only display labels. Ordering by peer ID makes every
 * participant resolve duplicates the same way, regardless of roster order.
 */
export function assignRoomDisplayNames(entries: RoomNameEntry[]): Map<string, string> {
  const uniqueEntries = new Map<string, RoomNameEntry>();
  for (const entry of entries) {
    if (entry.id) uniqueEntries.set(entry.id, { id: entry.id, name: normalizedName(entry.name) });
  }

  const participants = [...uniqueEntries.values()].sort((left, right) =>
    left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
  );
  const reserved = new Set(participants.map((participant) => nameKey(participant.name)));
  const claimed = new Set<string>();
  const displayNames = new Map<string, string>();

  for (const participant of participants) {
    const baseName = participant.name;
    let displayName = baseName;
    if (claimed.has(nameKey(displayName))) {
      let suffix = 1;
      do {
        displayName = `${baseName}${suffix}`;
        suffix += 1;
      } while (claimed.has(nameKey(displayName)) || reserved.has(nameKey(displayName)));
    }

    claimed.add(nameKey(displayName));
    displayNames.set(participant.id, displayName);
  }

  return displayNames;
}
