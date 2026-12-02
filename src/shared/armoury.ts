import type { Vec3 } from './types';
import { GUN_LADDER, isUnlocked, nextUnlock } from './unlocks';

/**
 * The armoury is a place in the hall, not a menu: racks on the west wall hold
 * every gun, and the floor in front of them is where the prices are read.
 */
export const ARMOURY = {
  /**
   * Where a body stands to read the board: the west wall beside the +z spawn,
   * far enough from the queue pads (z = 15.4) and the step block at (-19, 13)
   * to leave the reading ring clear.
   */
  pos: { x: -20.9, y: 0, z: 10 } as Vec3,
  /** How close the body has to be, in metres, for the board to come up. */
  radius: 2.6,
  /**
   * The racks: in front of the west wall (its inner face is x = -23) and clear of
   * it, one gun apart and centred on the reading spot, with the gun itself
   * sitting on the shelf at `height`. Only the guns that have to be earned go up
   * there. The shop uses the same layout mirrored on the east wall.
   */
  rack: { x: -22.62, spacing: 2, height: 1.32 },
} as const;

/** Standing at the racks: a ground-plane test, like the queue pads. */
export function armouryAt(pos: Vec3): boolean {
  const dx = pos.x - ARMOURY.pos.x;
  const dz = pos.z - ARMOURY.pos.z;
  return dx * dx + dz * dz <= ARMOURY.radius * ARMOURY.radius;
}

export interface ArmouryRow {
  id: string;
  name: string;
  /** "STARTING", "OWNED", or the wins still owed. */
  detail: string;
  owned: boolean;
}

export interface ArmouryBoard {
  /** One line under the title: where the ladder stands. */
  headline: string;
  rows: ArmouryRow[];
}

/** The price list on the wall, built from the same ladder the picker uses. */
export function armouryBoard(wins: number): ArmouryBoard {
  const next = nextUnlock(wins);
  return {
    headline: next
      ? `${wins} ${wins === 1 ? 'WIN' : 'WINS'} · NEXT ${next.name} AT ${next.unlockWins}`
      : `${wins} ${wins === 1 ? 'WIN' : 'WINS'} · EVERY GUN EARNED`,
    rows: GUN_LADDER.map((gun) => {
      const price = gun.unlockWins ?? 0;
      const owned = isUnlocked(gun, wins);
      const owed = Math.max(0, price - wins);
      return {
        id: gun.id,
        name: gun.name,
        owned,
        detail:
          price === 0 ? 'STARTING' : owned ? 'OWNED' : `${owed} MORE ${owed === 1 ? 'WIN' : 'WINS'}`,
      };
    }),
  };
}
