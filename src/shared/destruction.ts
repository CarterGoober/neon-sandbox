import type { Aabb, Vec3 } from './types';

/**
 * The destructible world.
 *
 * The arena is a handful of big boxes, which is cheap to collide against but has
 * nothing to chip. So the arena gets a second, purely subtractive representation:
 * a fixed 0.5 m voxel field over the whole map, where a cell is either intact or
 * blown away. Nothing is ever added, so the field is a set of dead cell keys -
 * a few hundred numbers even after a full match of demolition.
 *
 * The same field is used by three consumers, which is what makes destruction
 * real rather than a decal:
 *   - the renderer shades dead cells as dark carved earth (see damage.ts),
 *   - `traceShot` lets a shot pass through a dead cell,
 *   - `stepMovement` lets a player walk through one.
 *
 * Carving is a pure function of (centre, radius, cap), so every client that sees
 * an explosion event carves the identical cells without any extra traffic.
 */

/** Cell edge length in metres. Matches the burial grave grid. */
export const VOX = 0.5;

export const VOX_BOUNDS = {
  x0: -24,
  y0: -2,
  z0: -24,
  nx: 96,
  ny: 16,
  nz: 96,
} as const;

/** A bullet impact: a fist-sized chip out of whatever it hit. */
export const CHIP_RADIUS = 0.34;
export const CHIP_CELLS = 3;

const { x0, y0, z0, nx, ny, nz } = VOX_BOUNDS;

const cellIndex = (ix: number, iy: number, iz: number): number => ix + nx * (iy + ny * iz);

export interface CellIndex {
  ix: number;
  iy: number;
  iz: number;
}

/** Cell that contains a world point, clamped into the field. */
export function cellAt(x: number, y: number, z: number): CellIndex {
  return {
    ix: Math.min(nx - 1, Math.max(0, Math.floor((x - x0) / VOX))),
    iy: Math.min(ny - 1, Math.max(0, Math.floor((y - y0) / VOX))),
    iz: Math.min(nz - 1, Math.max(0, Math.floor((z - z0) / VOX))),
  };
}

export function keyAt(x: number, y: number, z: number): number {
  const c = cellAt(x, y, z);
  return cellIndex(c.ix, c.iy, c.iz);
}

export function keyCentre(key: number): Vec3 {
  const ix = key % nx;
  const rest = (key - ix) / nx;
  const iy = rest % ny;
  const iz = (rest - iy) / ny;
  return {
    x: x0 + (ix + 0.5) * VOX,
    y: y0 + (iy + 0.5) * VOX,
    z: z0 + (iz + 0.5) * VOX,
  };
}

/**
 * Cells a spherical blast removes, nearest first and then by key so the result
 * is identical on every machine. `cap` keeps a bazooka from taking the whole map
 * apart in one shot.
 */
export function carveKeys(
  center: Vec3,
  radius: number,
  cap = 320,
  solid?: Uint8Array,
): number[] {
  // Only cells that are actually inside a collision volume can be blown away;
  // a blast in open air would otherwise spend its whole budget on nothing.
  if (solid) return carveSolid(center, radius, cap, solid);
  const found: Array<{ key: number; d: number }> = [];
  const minIx = Math.max(0, Math.floor((center.x - radius - x0) / VOX));
  const maxIx = Math.min(nx - 1, Math.floor((center.x + radius - x0) / VOX));
  const minIy = Math.max(0, Math.floor((center.y - radius - y0) / VOX));
  const maxIy = Math.min(ny - 1, Math.floor((center.y + radius - y0) / VOX));
  const minIz = Math.max(0, Math.floor((center.z - radius - z0) / VOX));
  const maxIz = Math.min(nz - 1, Math.floor((center.z + radius - z0) / VOX));
  const r2 = radius * radius;

  for (let iz = minIz; iz <= maxIz; iz++) {
    for (let iy = minIy; iy <= maxIy; iy++) {
      for (let ix = minIx; ix <= maxIx; ix++) {
        const dx = x0 + (ix + 0.5) * VOX - center.x;
        const dy = y0 + (iy + 0.5) * VOX - center.y;
        const dz = z0 + (iz + 0.5) * VOX - center.z;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 > r2) continue;
        found.push({ key: cellIndex(ix, iy, iz), d: d2 });
      }
    }
  }

  found.sort((a, b) => a.d - b.d || a.key - b.key);
  return found.slice(0, cap).map((entry) => entry.key);
}

function carveSolid(center: Vec3, radius: number, cap: number, solid: Uint8Array): number[] {
  const found: Array<{ key: number; d: number }> = [];
  const minIx = Math.max(0, Math.floor((center.x - radius - x0) / VOX));
  const maxIx = Math.min(nx - 1, Math.floor((center.x + radius - x0) / VOX));
  const minIy = Math.max(0, Math.floor((center.y - radius - y0) / VOX));
  const maxIy = Math.min(ny - 1, Math.floor((center.y + radius - y0) / VOX));
  const minIz = Math.max(0, Math.floor((center.z - radius - z0) / VOX));
  const maxIz = Math.min(nz - 1, Math.floor((center.z + radius - z0) / VOX));
  const r2 = radius * radius;

  for (let iz = minIz; iz <= maxIz; iz++) {
    for (let iy = minIy; iy <= maxIy; iy++) {
      for (let ix = minIx; ix <= maxIx; ix++) {
        const key = cellIndex(ix, iy, iz);
        if (!solid[key]) continue;
        const dx = x0 + (ix + 0.5) * VOX - center.x;
        const dy = y0 + (iy + 0.5) * VOX - center.y;
        const dz = z0 + (iz + 0.5) * VOX - center.z;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 > r2) continue;
        found.push({ key, d: d2 });
      }
    }
  }

  found.sort((a, b) => a.d - b.d || a.key - b.key);
  return found.slice(0, cap).map((entry) => entry.key);
}

export class Destruction {
  /** 1 where a cell is inside a collision box: only those can be destroyed. */
  private solid = new Uint8Array(nx * ny * nz);
  private dead = new Set<number>();
  /** Cells carved since the last drain, for network replication. */
  private fresh: number[] = [];
  /** Bumped whenever the field changes so the renderer knows to re-upload. */
  version = 0;

  get size(): number {
    return this.dead.size;
  }

  /** Mark every cell covered by the arena's collision boxes. */
  linkSolids(solids: readonly Aabb[]): void {
    for (const box of solids) {
      const minIx = Math.max(0, Math.floor((box.min.x - x0) / VOX));
      const maxIx = Math.min(nx - 1, Math.ceil((box.max.x - x0) / VOX) - 1);
      const minIy = Math.max(0, Math.floor((box.min.y - y0) / VOX));
      const maxIy = Math.min(ny - 1, Math.ceil((box.max.y - y0) / VOX) - 1);
      const minIz = Math.max(0, Math.floor((box.min.z - z0) / VOX));
      const maxIz = Math.min(nz - 1, Math.ceil((box.max.z - z0) / VOX) - 1);
      for (let iz = minIz; iz <= maxIz; iz++) {
        for (let iy = minIy; iy <= maxIy; iy++) {
          for (let ix = minIx; ix <= maxIx; ix++) this.solid[cellIndex(ix, iy, iz)] = 1;
        }
      }
    }
  }

  isOpen(x: number, y: number, z: number): boolean {
    if (
      x < x0 ||
      x > x0 + nx * VOX ||
      y < y0 ||
      y > y0 + ny * VOX ||
      z < z0 ||
      z > z0 + nz * VOX
    ) {
      return false;
    }
    return this.dead.has(keyAt(x, y, z));
  }

  /** Is this cell index already gone? Used by the renderer. */
  isDeadKey(key: number): boolean {
    return this.dead.has(key);
  }

  /** Remove everything inside a sphere. Returns how many new cells went. */
  carve(center: Vec3, radius: number, cap = 320): number[] {
    const keys = carveKeys(center, radius, cap, this.solid);
    const added: number[] = [];
    for (const key of keys) {
      if (this.dead.has(key)) continue;
      this.dead.add(key);
      this.fresh.push(key);
      added.push(key);
    }
    if (added.length > 0) this.version++;
    return added;
  }

  drainFresh(): number[] {
    const out = this.fresh;
    this.fresh = [];
    return out;
  }

  all(): number[] {
    return [...this.dead];
  }

  /** Apply a remote carve. Idempotent, so local authority and echo are safe. */
  load(keys: readonly number[]): void {
    let changed = false;
    for (const key of keys) {
      if (this.dead.has(key)) continue;
      this.dead.add(key);
      changed = true;
    }
    if (changed) this.version++;
  }

  clear(): void {
    if (this.dead.size === 0 && this.fresh.length === 0) return;
    this.dead.clear();
    this.fresh = [];
    this.version++;
  }
}
