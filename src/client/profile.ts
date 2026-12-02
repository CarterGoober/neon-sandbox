/**
 * Match wins live in this browser: the game has no accounts to hang them on, so
 * the unlock ladder follows the machine, not the callsign.
 */
const WINS_KEY = 'neon-sandbox.wins';
const KILLS_KEY = 'neon-sandbox.kills';
const POSE_KEY = 'neon-sandbox.pose';
let cached: number | null = null;
let cachedKills: number | null = null;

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
