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
const WELCOME_KEY = 'neon-sandbox.welcome';
/**
 * Storage is the single owner across tabs, so nothing is cached: another tab's
 * purchase has to be visible the next time this one reads. The memory copies are
 * only a fallback for a browser that refuses storage at all, so a shop purchase
 * still grants what it charged for until the tab closes.
 */
let storageBroken = false;
let memoryWins = 0;
let memoryKills = 0;
let memoryScrap = 0;
let memoryWelcome = false;
let memoryPoses: string[] = [];
let memorySkins: string[] = [];
let memorySkin = 'standard';

export function readWins(): number {
  if (storageBroken) return memoryWins;
  try {
    const value = Number.parseInt(localStorage.getItem(WINS_KEY) ?? '', 10);
    memoryWins = Number.isFinite(value) && value > 0 ? Math.min(value, 9999) : 0;
  } catch {
    storageBroken = true;
  }
  return memoryWins;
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
  memoryWins = next;
  try {
    localStorage.setItem(WINS_KEY, String(next));
  } catch {
    // No storage: the win still counts until the tab closes.
    storageBroken = true;
  }
  return next;
}

/** Kills bank the pose ladder, so they live next to the wins. */
export function readKills(): number {
  if (storageBroken) return memoryKills;
  try {
    const value = Number.parseInt(localStorage.getItem(KILLS_KEY) ?? '', 10);
    memoryKills = Number.isFinite(value) && value > 0 ? Math.min(value, 99999) : 0;
  } catch {
    storageBroken = true;
  }
  return memoryKills;
}

/** Add a match's kills. Returns the new total, which may open a pose. */
export function bankKills(kills: number): number {
  if (kills <= 0) return readKills();
  const next = Math.min(99999, readKills() + Math.floor(kills));
  memoryKills = next;
  try {
    localStorage.setItem(KILLS_KEY, String(next));
  } catch {
    // No storage: the kills still count until the tab closes.
    storageBroken = true;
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
  if (storageBroken) return memoryScrap;
  try {
    const value = Number.parseInt(localStorage.getItem(SCRAP_KEY) ?? '', 10);
    memoryScrap = Number.isFinite(value) && value > 0 ? Math.min(value, 999_999) : 0;
  } catch {
    storageBroken = true;
  }
  return memoryScrap;
}

/** Add scrap. Returns the new balance. */
export function bankScrap(amount: number): number {
  if (amount <= 0) return readScrap();
  const next = Math.min(999_999, readScrap() + Math.floor(amount));
  writeScrap(next);
  return next;
}

/**
 * Try to spend scrap. The balance is read fresh from storage first, so a second
 * tab cannot spend the same scrap from a stale cache.
 */
export function spendScrap(amount: number): boolean {
  const balance = readScrap();
  if (amount < 0 || balance < amount) return false;
  writeScrap(balance - amount);
  return true;
}

/**
 * One-time starter scrap, granted when a new profile first reaches the shop so
 * it can buy the starter skin and learn the loop. Returns the amount added, or
 * 0 once this profile has had it.
 */
export function claimWelcomeScrap(amount: number): number {
  if (memoryWelcome) return 0;
  if (storageBroken) {
    memoryWelcome = true;
    return bankScrap(amount);
  }
  try {
    if (localStorage.getItem(WELCOME_KEY) === '1') {
      memoryWelcome = true;
      return 0;
    }
  } catch {
    storageBroken = true;
    memoryWelcome = true;
    return bankScrap(amount);
  }
  // The flag is written first so a reload can never pay the kit twice; the
  // memory copy keeps a blocked store from paying it twice this session.
  memoryWelcome = true;
  try {
    localStorage.setItem(WELCOME_KEY, '1');
  } catch {
    storageBroken = true;
  }
  return bankScrap(amount);
}

function writeScrap(value: number): void {
  memoryScrap = value;
  try {
    localStorage.setItem(SCRAP_KEY, String(value));
  } catch {
    // No storage: the balance still holds until the tab closes.
    storageBroken = true;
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
    storageBroken = true;
  }
}

/** Poses bought with scrap. Kills can own one too; the shop merges both. */
export function readOwnedPoses(): string[] {
  return [...new Set([...readIds(BOUGHT_POSES_KEY), ...memoryPoses])];
}

export function addOwnedPose(id: string): void {
  if (!memoryPoses.includes(id)) memoryPoses.push(id);
  writeIds(BOUGHT_POSES_KEY, [...readIds(BOUGHT_POSES_KEY), ...memoryPoses]);
}

/** Skins bought with scrap; STANDARD is always owned. */
export function readOwnedSkins(): string[] {
  return [...new Set([...readIds(OWNED_SKINS_KEY), ...memorySkins])];
}

export function addOwnedSkin(id: string): void {
  if (!memorySkins.includes(id)) memorySkins.push(id);
  writeIds(OWNED_SKINS_KEY, [...readIds(OWNED_SKINS_KEY), ...memorySkins]);
}

/** The equipped skin, or 'standard' on a first visit. */
export function readSkin(): string {
  if (storageBroken) return memorySkin;
  try {
    return localStorage.getItem(SKIN_KEY) ?? memorySkin;
  } catch {
    storageBroken = true;
    return memorySkin;
  }
}

export function writeSkin(id: string): void {
  memorySkin = id;
  try {
    localStorage.setItem(SKIN_KEY, id);
  } catch {
    // No storage: the skin still holds for this visit.
    storageBroken = true;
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
