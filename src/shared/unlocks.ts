import type { GunDef, WeaponDef } from './types';
import { WEAPONS } from './weapons';

/** The guns in the order they come off the bench: the more wins, the later. */
export const GUN_LADDER: GunDef[] = Object.values(WEAPONS)
  .filter((def): def is GunDef => def.slotKind === 'gun')
  .sort((a, b) => (a.unlockWins ?? 0) - (b.unlockWins ?? 0));

/** A gun with no unlock line is starting kit; everything else has a price. */
export function isUnlocked(def: WeaponDef | undefined, wins: number): boolean {
  if (!def) return false;
  return wins >= (def.slotKind === 'gun' ? def.unlockWins ?? 0 : 0);
}

/** The next gun still to earn, or null once the bench is full. */
export function nextUnlock(wins: number): GunDef | null {
  return GUN_LADDER.find((gun) => (gun.unlockWins ?? 0) > wins) ?? null;
}

/**
 * The next gun one slot can hold, or null when that slot has nothing to swap to.
 * Locked guns are skipped, so the break strip only offers what has been earned.
 */
export function nextGun(loadout: string[], slot: number, wins: number): string[] | null {
  const current = loadout[slot];
  const def = current ? WEAPONS[current] : undefined;
  if (!def || def.slotKind !== 'gun') return null;

  const options = GUN_LADDER.filter(
    (gun) =>
      isUnlocked(gun, wins) &&
      // One tube a match, so it cannot become the second one in the loadout.
      (gun.matchAmmo === undefined || gun.id === current || !loadout.includes(gun.id)),
  );
  const index = options.findIndex((gun) => gun.id === current);
  const next = options[(index + 1) % options.length];
  if (!next || next.id === current) return null;

  const swapped = [...loadout];
  swapped[slot] = next.id;
  return swapped;
}
