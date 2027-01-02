/**
 * D158 1-user-1-room: each user gets ONE assigned room from today's lineup.
 * The pick is deterministic (hash of tg_id + Yangon day) so it is stable all
 * day without coordination, rotates tomorrow, and avoids yesterday's room
 * when the lineup has an alternative. The stored row (room_assignments)
 * remembers the pick + the one allowed skip; this module is the pure logic.
 */

export const MAX_SKIPS_PER_DAY = 1;

/** Small stable string hash (FNV-1a). Not security — only spread. */
export function hashPick(seed: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Pick today's assigned room from the lineup (position order).
 * Returns null for an empty lineup (caller falls back to the rooms list).
 */
export function pickAssignedRoom(
  lineupIds: string[],
  tgId: number,
  day: string,
  yesterdayProfileId: string | null,
): string | null {
  if (lineupIds.length === 0) return null;
  const pool =
    lineupIds.length > 1 && yesterdayProfileId
      ? lineupIds.filter((id) => id !== yesterdayProfileId)
      : lineupIds;
  const idx = hashPick(`${tgId}:${day}`) % pool.length;
  return pool[idx] ?? null;
}

/** Next room after a skip: the following lineup room, wrapping. Null if none. */
export function nextRoomAfterSkip(lineupIds: string[], currentId: string): string | null {
  if (lineupIds.length < 2) return null;
  const i = lineupIds.indexOf(currentId);
  if (i < 0) return lineupIds[0] ?? null;
  return lineupIds[(i + 1) % lineupIds.length] ?? null;
}

export interface AssignmentRow {
  day: string;
  profile_id: string;
  skips_used: number;
}

export interface AssignedRoom {
  profileId: string;
  skipsLeft: number;
  /** True when the caller should persist this pick (new or repaired). */
  persist: boolean;
}

/**
 * Resolve today's assignment from stored rows. A stored pick that left
 * today's lineup (offline / admin override) is repaired to the next online
 * lineup room without burning the user's skip.
 */
export function resolveAssignment(input: {
  lineupIds: string[];
  tgId: number;
  day: string;
  rows: AssignmentRow[];
}): AssignedRoom | null {
  const { lineupIds, tgId, day, rows } = input;
  if (lineupIds.length === 0) return null;
  const today = rows.find((r) => r.day === day) ?? null;
  const yesterday = rows.find((r) => r.day !== day) ?? null;
  if (today && lineupIds.includes(today.profile_id)) {
    return {
      profileId: today.profile_id,
      skipsLeft: Math.max(0, MAX_SKIPS_PER_DAY - today.skips_used),
      persist: false,
    };
  }
  if (today) {
    // Stored room is gone from today's lineup: fall to the next lineup room.
    const repaired = nextRoomAfterSkip(lineupIds, today.profile_id) ?? lineupIds[0]!;
    return {
      profileId: repaired,
      skipsLeft: Math.max(0, MAX_SKIPS_PER_DAY - today.skips_used),
      persist: true,
    };
  }
  const picked = pickAssignedRoom(lineupIds, tgId, day, yesterday?.profile_id ?? null);
  if (!picked) return null;
  return { profileId: picked, skipsLeft: MAX_SKIPS_PER_DAY, persist: true };
}
