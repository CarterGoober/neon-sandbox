import type { MatchFormat } from './protocol';
import type { Vec3 } from './types';

/**
 * A queue pad in the lobby. Walking onto one and pressing the interact key asks
 * the server for that format, so choosing a mode is a place you go instead of a
 * button you find.
 */
export interface QueueStation {
  readonly format: MatchFormat;
  readonly pos: Vec3;
  /** How close the body has to be, in metres, for the pad to count. */
  readonly radius: number;
}

/**
 * One pair of pads at each end of the hall, a few metres in front of the two
 * home spawns. A body can join on either end, so both ends need a pair; 1v1 is
 * always the -x pad and 2v2 the +x one. The gap down the middle is the lane to
 * the rest of the arena.
 */
export const QUEUE_STATIONS: readonly QueueStation[] = [
  { format: '1v1', pos: { x: -1.9, y: 0, z: 15.4 }, radius: 1.5 },
  { format: '2v2', pos: { x: 1.9, y: 0, z: 15.4 }, radius: 1.5 },
  { format: '1v1', pos: { x: -1.9, y: 0, z: -15.4 }, radius: 1.5 },
  { format: '2v2', pos: { x: 1.9, y: 0, z: -15.4 }, radius: 1.5 },
];

/**
 * The pad under a body, if any. Shared by the prompt and the key press, so the
 * two can never disagree about whether you are standing on one. Every pad sits
 * on open floor, so this is a ground-plane test and height is left out.
 */
export function stationAt(pos: Vec3): QueueStation | null {
  for (const station of QUEUE_STATIONS) {
    const dx = pos.x - station.pos.x;
    const dz = pos.z - station.pos.z;
    if (dx * dx + dz * dz <= station.radius * station.radius) return station;
  }
  return null;
}
