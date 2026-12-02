import { Destruction } from './destruction';
import type { Aabb, Vec3 } from './types';

export interface ArenaSpawn {
  pos: Vec3;
  yaw: number;
  /** The side that owns this pad. A duel spawns each team on its own pad. */
  team: number;
}

/** A place to stand that belongs to nobody: the lobby only needs pos and yaw. */
export type ArenaPoint = Omit<ArenaSpawn, 'team'>;

export type TrimKind = 'lip' | 'base' | 'accent';

export interface ArenaTrim extends Aabb {
  kind: TrimKind;
}

export interface Arena {
  name: string;
  /** Collision volumes. Everything playable is an axis-aligned box. */
  solids: Aabb[];
  /** Voxels carved out of those volumes. Shared by shots, movement and render. */
  destruction: Destruction;
  /** Match spawns: one pad a side, facing the middle of the map. */
  spawns: ArenaSpawn[];
  /** Lobby pads, where the warmup world spreads arrivals out. Render-only. */
  hubSpawns: ArenaPoint[];
  /** Render-only neon strips; they never collide. */
  trims: ArenaTrim[];
}

const box = (cx: number, cy: number, cz: number, w: number, h: number, d: number): Aabb => ({
  min: { x: cx - w / 2, y: cy - h / 2, z: cz - d / 2 },
  max: { x: cx + w / 2, y: cy + h / 2, z: cz + d / 2 },
});

/** A block sitting on the floor with the given top height. */
const slab = (cx: number, cz: number, w: number, d: number, top: number): Aabb =>
  box(cx, top / 2, cz, w, top, d);

export function createSandboxArena(): Arena {
  const solids: Aabb[] = [];
  const trims: ArenaTrim[] = [];

  // Floor and surrounding walls. They can be shot full of holes, but the map's
  // own ground and edges never lose their footing.
  solids.push({ ...box(0, -1, 0, 46, 2, 46), fixed: true });
  const wallHeight = 6;
  solids.push({ ...box(0, wallHeight / 2, -23.5, 47, wallHeight, 1), fixed: true });
  solids.push({ ...box(0, wallHeight / 2, 23.5, 47, wallHeight, 1), fixed: true });
  solids.push({ ...box(-23.5, wallHeight / 2, 0, 1, wallHeight, 47), fixed: true });
  solids.push({ ...box(23.5, wallHeight / 2, 0, 1, wallHeight, 47), fixed: true });

  // Neon base stripe hugging the walls.
  const stripe = 0.16;
  trims.push({ ...box(0, 0.35, -22.9, 46, stripe, 0.14), kind: 'base' });
  trims.push({ ...box(0, 0.35, 22.9, 46, stripe, 0.14), kind: 'base' });
  trims.push({ ...box(-22.9, 0.35, 0, 0.14, stripe, 46), kind: 'base' });
  trims.push({ ...box(22.9, 0.35, 0, 0.14, stripe, 46), kind: 'base' });

  // Centre dais, reached by stair runs on the north and south faces.
  const daisTop = 1.2;
  solids.push(slab(0, 0, 12, 12, daisTop));
  stairRun(solids, 0, 6, 7, daisTop, 3, 1);
  stairRun(solids, 0, -6, 7, daisTop, 3, -1);
  outline(trims, 0, 0, 12, 12, daisTop);

  // Two raised outposts on opposite corners, each with its own stair run.
  const outpost = 2.4;
  solids.push(slab(-15.5, -13.5, 7, 7, outpost));
  stairRun(solids, -15.5, -10, 5, outpost, 4, 1);
  outline(trims, -15.5, -13.5, 7, 7, outpost);

  solids.push(slab(15.5, 13.5, 7, 7, outpost));
  stairRun(solids, 15.5, 10, 5, outpost, 4, -1);
  outline(trims, 15.5, 13.5, 7, 7, outpost);

  // Cover walls: jumpable, and low enough to slide out from behind.
  solids.push(slab(-10.5, 3.5, 1.1, 7, 0.95));
  solids.push(slab(10.5, -3.5, 1.1, 7, 0.95));
  solids.push(slab(3.5, -10.5, 7, 1.1, 0.95));
  solids.push(slab(-3.5, 10.5, 7, 1.1, 0.95));

  // Spawn screens: a wall in front of each pad. A round opens with both sides
  // behind cover instead of on an open line of fire across the map. Tall enough
  // that a jump does not clear it; the ends are open so the only way out is around.
  const screenHeight = 3.2;
  for (const z of [13, -13]) {
    solids.push(slab(0, z, 14, 0.9, screenHeight));
    outline(trims, 0, z, 14, 0.9, screenHeight);
  }

  // Crates for cover, a couple stacked into towers.
  const crates: Array<[number, number, number]> = [
    [-8.5, -8.5, 0],
    [8.5, 8.5, 0],
    [-8.5, 8.5, 0],
    [8.5, -8.5, 0],
    [-8.5, 8.5, 1],
    [8.5, -8.5, 1],
    [-18, 4, 0],
    [18, -4, 0],
    [4, 18, 0],
    [-4, -18, 0],
  ];
  const crate = 1.7;
  for (const [x, z, level] of crates) {
    const bottom = level * crate;
    solids.push(box(x, bottom + crate / 2, z, crate, crate, crate));
    if (level === 0) outline(trims, x, z, crate, crate, crate, 0.1);
  }

  // A handful of stepping blocks near the flanks for vertical play.
  const steps: Array<[number, number, number]> = [
    [-19, 13, 0.9],
    [19, -13, 0.9],
    [-13, 19, 1.5],
    [13, -19, 1.5],
  ];
  for (const [x, z, top] of steps) {
    solids.push(slab(x, z, 2.6, 2.6, top));
    outline(trims, x, z, 2.6, 2.6, top, 0.1);
  }

  // One pad a side, each facing the middle and tucked behind its spawn screen.
  const spawns: ArenaSpawn[] = [
    { pos: { x: 0, y: 0, z: 18.5 }, yaw: 0, team: 0 },
    { pos: { x: 0, y: 0, z: -18.5 }, yaw: Math.PI, team: 1 },
  ];

  // The lobby is not a duel: it lays arrivals out around the ring instead.
  const hubSpawns: ArenaPoint[] = [
    { pos: { x: 0, y: 0, z: 18.5 }, yaw: 0 },
    { pos: { x: 0, y: 0, z: -18.5 }, yaw: Math.PI },
    { pos: { x: -18.5, y: 0, z: 1 }, yaw: -Math.PI / 2 },
    { pos: { x: 18.5, y: 0, z: -1 }, yaw: Math.PI / 2 },
    { pos: { x: -14.5, y: 0, z: 15.5 }, yaw: -Math.PI / 4 },
    { pos: { x: 14.5, y: 0, z: -15.5 }, yaw: (Math.PI * 3) / 4 },
    { pos: { x: 15.5, y: 0, z: 20.5 }, yaw: Math.PI / 4 },
    { pos: { x: -15.5, y: 0, z: -20.5 }, yaw: (-Math.PI * 3) / 4 },
  ];

  const destruction = new Destruction();
  destruction.linkSolids(solids);

  return { name: 'SANDBOX 01', solids, destruction, spawns, hubSpawns, trims };
}

/** Steps descending away from a platform edge. dir: +1 = extends toward +z. */
function stairRun(
  solids: Aabb[],
  cx: number,
  edgeZ: number,
  width: number,
  topHeight: number,
  count: number,
  dir: 1 | -1,
): void {
  const depth = 1.3;
  const stepHeight = topHeight / count;
  for (let i = 0; i < count; i++) {
    const top = topHeight - i * stepHeight;
    const z = edgeZ + dir * (depth * 0.5 + i * depth);
    solids.push(slab(cx, z, width, depth, top));
  }
}

/** Thin neon outline sitting on top of a platform edge. */
function outline(
  trims: ArenaTrim[],
  cx: number,
  cz: number,
  w: number,
  d: number,
  top: number,
  thickness = 0.12,
): void {
  const h = 0.05;
  const y = top - h * 0.5;
  const halfW = w / 2;
  const halfD = d / 2;
  trims.push({ ...box(cx, y, cz - halfD + thickness / 2, w, h, thickness), kind: 'lip' });
  trims.push({ ...box(cx, y, cz + halfD - thickness / 2, w, h, thickness), kind: 'lip' });
  trims.push({ ...box(cx - halfW + thickness / 2, y, cz, thickness, h, d), kind: 'lip' });
  trims.push({ ...box(cx + halfW - thickness / 2, y, cz, thickness, h, d), kind: 'lip' });
}
