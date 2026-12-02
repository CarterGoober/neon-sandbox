/**
 * Match wins live in this browser: the game has no accounts to hang them on, so
 * the unlock ladder follows the machine, not the callsign.
 */
const WINS_KEY = 'neon-sandbox.wins';
let cached: number | null = null;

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
