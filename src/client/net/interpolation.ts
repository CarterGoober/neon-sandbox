import type { PlayerState, Snapshot } from '../../shared/types';
import { angleDelta, clamp, lerp } from '../../shared/math';

export function clonePlayerState(p: PlayerState): PlayerState {
  return {
    ...p,
    pos: { ...p.pos },
    vel: { ...p.vel },
    loadout: [...p.loadout],
    ammo: [...p.ammo],
    reserve: [...p.reserve],
    nextFireAt: [...p.nextFireAt],
  };
}

/** Presentation-only blend between two authoritative snapshots. */
export function interpolatePlayer(a: PlayerState, b: PlayerState, t: number): PlayerState {
  return {
    ...b,
    pos: {
      x: lerp(a.pos.x, b.pos.x, t),
      y: lerp(a.pos.y, b.pos.y, t),
      z: lerp(a.pos.z, b.pos.z, t),
    },
    vel: {
      x: lerp(a.vel.x, b.vel.x, t),
      y: lerp(a.vel.y, b.vel.y, t),
      z: lerp(a.vel.z, b.vel.z, t),
    },
    yaw: a.yaw + angleDelta(a.yaw, b.yaw) * t,
    pitch: lerp(a.pitch, b.pitch, t),
  };
}

export interface SnapshotBracket {
  older: Snapshot;
  newer: Snapshot;
  /** Blend factor between the two, 0..1. */
  t: number;
}

/**
 * The two snapshots either side of a deliberately delayed presentation time.
 * Remote players are drawn inside that gap so they move smoothly instead of
 * stepping at the snapshot rate.
 */
export function bracketSnapshots(snapshots: Snapshot[], targetTime: number): SnapshotBracket | null {
  const latest = snapshots[snapshots.length - 1];
  if (!latest) return null;

  let older = latest;
  let newer = latest;
  for (let i = snapshots.length - 2; i >= 0; i--) {
    const candidate = snapshots[i];
    if (candidate && candidate.time <= targetTime) {
      older = candidate;
      newer = snapshots[i + 1] ?? latest;
      break;
    }
  }
  const span = Math.max(1e-4, newer.time - older.time);
  return { older, newer, t: clamp((targetTime - older.time) / span, 0, 1) };
}
