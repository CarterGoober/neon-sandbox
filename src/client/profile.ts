import { PLAYER_LOADOUT, WEAPONS } from '../shared/weapons';

/**
 * Match wins live in this browser: the game has no accounts to hang them on, so
 * the unlock ladder follows the machine, not the callsign.
 */
const WINS_KEY = 'neon-sandbox.wins';
const KILLS_KEY = 'neon-sandbox.kills';
const POSE_KEY = 'neon-sandbox.pose';
const SCRAP_KEY = 'neon-sandbox.scrap';
const BOUGHT_POSES_KEY = 'neon-sandbox.poses.bought';
const OWNED_SKINS_KEY = 'neon-sandbox.skins.owned';
const SKIN_KEY = 'neon-sandbox.skin';
const LOADOUT_KEY = 'neon-sandbox.loadout';
let cached: number | null = null;
let cachedKills: number | null = null;
let cachedScrap: number | null = null;

export function readWins(): number {
  if (cached !== null) return cached;
  try {
    const value = Number.parseInt(localStorage.getItem(WINS_KEY) ?? '', 10);
    cached = Number.isFinite(value) && value > 0 ? Math.min(value, 9999) : 0;
  } catch {
    // Private browsing can refuse storage; unlocks then only last the session.
    cached = 0;
  }
  return cached;
}

/**
 * Only a won match banks a win, and only a real one. Practice runs on this tab
 * alone and easy bots fall over in seconds, so bot wins must not buy the ladder;
 * and a walkover (the other side dropped) is not a match anybody won. The result
 * card says so when a practice match is won.
 */
export function banksWin(
  won: boolean,
  practice: boolean,
  reason: 'rounds' | 'disconnect' = 'rounds',
): boolean {
  return won && !practice && reason !== 'disconnect';
}

/** Bank a won match. Returns the new total, which may open a gun. */
export function bankWin(): number {
  const next = readWins() + 1;
  cached = next;
  try {
    localStorage.setItem(WINS_KEY, String(next));
  } catch {
    // No storage: the win still counts until the tab closes.
  }
  return next;
}

/** Kills bank the pose ladder, so they live next to the wins. */
export function readKills(): number {
  if (cachedKills !== null) return cachedKills;
  try {
    const value = Number.parseInt(localStorage.getItem(KILLS_KEY) ?? '', 10);
    cachedKills = Number.isFinite(value) && value > 0 ? Math.min(value, 99999) : 0;
  } catch {
    cachedKills = 0;
  }
  return cachedKills;
}

/** Add a match's kills. Returns the new total, which may open a pose. */
export function bankKills(kills: number): number {
  if (kills <= 0) return readKills();
  const next = Math.min(99999, readKills() + Math.floor(kills));
  cachedKills = next;
  try {
    localStorage.setItem(KILLS_KEY, String(next));
  } catch {
    // No storage: the kills still count until the tab closes.
  }
  return next;
}

/** The equipped lobby pose, or null on a first visit. */
export function readPose(): string | null {
  try {
    return localStorage.getItem(POSE_KEY);
  } catch {
    return null;
  }
}

export function writePose(id: string): void {
  try {
    localStorage.setItem(POSE_KEY, id);
  } catch {
    // No storage: the pose still holds for this visit.
  }
}

/** Scrap banked from kills and match wins; spent in the shop. */
export function readScrap(): number {
  if (cachedScrap !== null) return cachedScrap;
  try {
    const value = Number.parseInt(localStorage.getItem(SCRAP_KEY) ?? '', 10);
    cachedScrap = Number.isFinite(value) && value > 0 ? Math.min(value, 999_999) : 0;
  } catch {
    cachedScrap = 0;
  }
  return cachedScrap;
}

/** Add scrap. Returns the new balance. */
export function bankScrap(amount: number): number {
  if (amount <= 0) return readScrap();
  const next = Math.min(999_999, readScrap() + Math.floor(amount));
  cachedScrap = next;
  writeScrap(next);
  return next;
}

/** Try to spend scrap. Returns false (and changes nothing) when it is short. */
export function spendScrap(amount: number): boolean {
  const balance = readScrap();
  if (amount < 0 || balance < amount) return false;
  cachedScrap = balance - amount;
  writeScrap(cachedScrap);
  return true;
}

function writeScrap(value: number): void {
  try {
    localStorage.setItem(SCRAP_KEY, String(value));
  } catch {
    // No storage: the balance still holds until the tab closes.
  }
}

function readIds(key: string): string[] {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? '[]') as unknown;
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function writeIds(key: string, ids: readonly string[]): void {
  try {
    localStorage.setItem(key, JSON.stringify([...new Set(ids)]));
  } catch {
    // No storage: ownership still holds until the tab closes.
  }
}

/** Poses bought with scrap. Kills can own one too; the shop merges both. */
export function readOwnedPoses(): string[] {
  return readIds(BOUGHT_POSES_KEY);
}

export function addOwnedPose(id: string): void {
  writeIds(BOUGHT_POSES_KEY, [...readOwnedPoses(), id]);
}

/** Skins bought with scrap; STANDARD is always owned. */
export function readOwnedSkins(): string[] {
  return readIds(OWNED_SKINS_KEY);
}

export function addOwnedSkin(id: string): void {
  writeIds(OWNED_SKINS_KEY, [...readOwnedSkins(), id]);
}

/** The equipped skin, or 'standard' on a first visit. */
export function readSkin(): string {
  try {
    return localStorage.getItem(SKIN_KEY) ?? 'standard';
  } catch {
    return 'standard';
  }
}

export function writeSkin(id: string): void {
  try {
    localStorage.setItem(SKIN_KEY, id);
  } catch {
    // No storage: the skin still holds for this visit.
  }
}

/**
 * The loadout the armoury set for the next match, or null while it is still the
 * starting four. Validated by the match when it is actually applied.
 */
export function readLoadout(): string[] | null {
  try {
    const value = JSON.parse(localStorage.getItem(LOADOUT_KEY) ?? 'null') as unknown;
    if (!Array.isArray(value) || value.length !== 4) return null;
    const ids = value.filter((id): id is string => typeof id === 'string');
    // Only the four armoury slots, each still holding what it is for: a corrupt
    // or hand-edited entry falls back to the starting loadout instead of a body
    // with a gun in the blade slot.
    if (ids.length !== 4) return null;
    if (ids.some((id, index) => WEAPONS[id]?.slotKind !== WEAPONS[PLAYER_LOADOUT[index] ?? '']?.slotKind)) {
      return null;
    }
    return ids;
  } catch {
    return null;
  }
}

export function writeLoadout(loadout: readonly string[]): void {
  try {
    localStorage.setItem(LOADOUT_KEY, JSON.stringify(loadout));
  } catch {
    // No storage: the pick still holds for this visit.
  }
}
