/**
 * The burial beat, as a pure schedule shared by the renderer and the headless
 * checks. One clock (`deadFor`, seconds since death) drives every stage, so the
 * sequence cannot drift out of order: ragdoll flop, shovel poof, four digs, the
 * push, four refill scoops, and the shovel leaving.
 *
 * The grave is a real excavation. The floor shader opens the ground cell by
 * cell, dirt voxels are removed from the cavity as it deepens, and the removed
 * dirt sits in a spoil heap beside the pit until it is scooped back in. Nothing
 * is a decal and nothing floats: the hole is empty space where solid dirt used
 * to be.
 */

export const BURIAL_TIMING = {
  /** Ragdoll is thrown and settles before the shovel arrives. */
  flop: 0.85,
  /** Shovel is willed into existence. */
  poofIn: 0.6,
  digStart: 0.95,
  digScoop: 0.55,
  /** Shovel shoves the body over the lip and into the hole. */
  pushStart: 3.15,
  pushEnd: 4.15,
  refillStart: 4.15,
  refillScoop: 0.4,
  poofOut: 5.8,
  end: 6.15,
} as const;

export const BURIAL_SCOOPS = 8;
export const DIG_SCOOPS = 4;
export const BURIAL_SECONDS = BURIAL_TIMING.end;

/**
 * Cavity grid: 0.25 m cells in an oval comfortably longer and wider than a
 * lying body (1.75 x 2.75 m), three layers deep. A tighter oval let the
 * corpse's ends rest on the intact floor while its middle sank into the hole.
 */
export const PIT = {
  cell: 0.25,
  halfWidth: 3.5,
  halfLength: 5.5,
  cols: 7,
  rows: 11,
  layers: 3,
} as const;

/** How far the cavity goes below the surface: one cell for each layer. */
export const PIT_DEPTH = PIT.layers * PIT.cell;

/** Elliptical radius of a cell: 0 at the centre, 1 on the rim. */
export function cellRadius(col: number, row: number): number {
  return Math.hypot(col / PIT.halfWidth, row / PIT.halfLength);
}

/** Every cell of the cavity, in pit-local cell coordinates. */
export const PIT_CELLS: ReadonlyArray<{ col: number; row: number; f: number }> = (() => {
  const cells: Array<{ col: number; row: number; f: number }> = [];
  for (let row = -Math.floor(PIT.rows / 2); row <= Math.floor(PIT.rows / 2); row++) {
    for (let col = -Math.floor(PIT.cols / 2); col <= Math.floor(PIT.cols / 2); col++) {
      const f = cellRadius(col, row);
      if (f <= 1) cells.push({ col, row, f });
    }
  }
  return cells;
})();

export const PIT_CELL_COUNT = PIT_CELLS.length;
export const PIT_VOXELS = PIT_CELL_COUNT * PIT.layers;

export interface PitState {
  /** Fraction of the oval whose top layer has been dug away (0..1). */
  open: number;
  /** Layers dug out everywhere under the open area (0..2). */
  deep: number;
  /** Dirt voxels no longer in the ground (0..PIT_VOXELS). */
  removed: number;
  /** Dirt sitting in the spoil heap beside the grave; equals `removed`. */
  pile: number;
  /** Current scoop index (0..7) or -1 between scoops. */
  scoop: number;
  /** Progress through that scoop, 0..1. */
  scoopT: number;
  /** Shovel presence, 0..1 (poof in and out). */
  shovel: number;
  /** Corpse shove progress, 0..1. */
  push: number;
}

interface DigStep {
  t: number;
  open?: number;
  deep?: number;
}

/**
 * Digging opens the top layer from the centre outwards, then takes the deeper
 * layers. Refilling puts the deepest layer back first, so the last dirt to
 * leave is the first dirt to return.
 */
const STEPS: DigStep[] = [
  { t: BURIAL_TIMING.digStart + BURIAL_TIMING.digScoop * 0.62, open: 0.55 },
  { t: BURIAL_TIMING.digStart + BURIAL_TIMING.digScoop * 1.62, open: 1 },
  { t: BURIAL_TIMING.digStart + BURIAL_TIMING.digScoop * 2.62, deep: 1 },
  { t: BURIAL_TIMING.digStart + BURIAL_TIMING.digScoop * 3.62, deep: 2 },
  // Refill steps land on the dump, not the scoop, so the dirt returns when the
  // blade tips it out.
  { t: BURIAL_TIMING.refillStart + BURIAL_TIMING.refillScoop * 0.9, deep: 1 },
  { t: BURIAL_TIMING.refillStart + BURIAL_TIMING.refillScoop * 1.9, deep: 0 },
  { t: BURIAL_TIMING.refillStart + BURIAL_TIMING.refillScoop * 2.9, open: 0.55 },
  { t: BURIAL_TIMING.refillStart + BURIAL_TIMING.refillScoop * 3.9, open: 0 },
];

const smooth = (x: number): number => {
  const t = Math.min(1, Math.max(0, x));
  return t * t * (3 - 2 * t);
};

/** Dirt voxels the ground is missing at this point in the beat. */
function removedVoxels(open: number, deep: number): number {
  let out = 0;
  for (const cell of PIT_CELLS) {
    if (cell.f < open) out += 1;
  }
  return out + Math.round(open > 0 ? PIT_CELL_COUNT * deep : 0);
}

export function pitState(t: number): PitState {
  let open = 0;
  let deep = 0;
  for (const step of STEPS) {
    // Steps snap: the ground changes when the blade comes out, not smoothly.
    if (t >= step.t) {
      if (step.open !== undefined) open = step.open;
      if (step.deep !== undefined) deep = step.deep;
    }
  }
  // The rim closes in a single cell step, so `open` only counts cells it covers.
  const removed = removedVoxels(open, deep);

  const digEnd = BURIAL_TIMING.digStart + BURIAL_TIMING.digScoop * DIG_SCOOPS;
  const refillEnd = BURIAL_TIMING.refillStart + BURIAL_TIMING.refillScoop * DIG_SCOOPS;
  let scoop = -1;
  let scoopT = 0;
  if (t >= BURIAL_TIMING.digStart && t < digEnd) {
    const raw = (t - BURIAL_TIMING.digStart) / BURIAL_TIMING.digScoop;
    scoop = Math.min(DIG_SCOOPS - 1, Math.floor(raw));
    scoopT = raw - scoop;
  } else if (t >= BURIAL_TIMING.refillStart && t < refillEnd) {
    const raw = (t - BURIAL_TIMING.refillStart) / BURIAL_TIMING.refillScoop;
    scoop = DIG_SCOOPS + Math.min(DIG_SCOOPS - 1, Math.floor(raw));
    scoopT = raw - Math.floor(raw);
  }

  const shovel =
    t < BURIAL_TIMING.poofIn
      ? 0
      : t < BURIAL_TIMING.poofIn + 0.25
        ? smooth((t - BURIAL_TIMING.poofIn) / 0.25)
        : t < BURIAL_TIMING.poofOut
          ? 1
          : t < BURIAL_TIMING.poofOut + 0.25
            ? 1 - smooth((t - BURIAL_TIMING.poofOut) / 0.25)
            : 0;

  const push = smooth(
    (t - BURIAL_TIMING.pushStart) / (BURIAL_TIMING.pushEnd - BURIAL_TIMING.pushStart),
  );

  return { open, deep, removed, pile: removed, scoop, scoopT, shovel, push };
}

/**
 * Height of the grave floor under a point, in metres relative to the surface.
 * Outside the open oval this is the untouched ground (0).
 */
export function pitFloor(dx: number, dz: number, state: PitState): number {
  if (state.open <= 0) return 0;
  const col = dx / PIT.cell;
  const row = dz / PIT.cell;
  const f = cellRadius(col, row);
  if (f >= 1) return 0;
  const layers = (f < state.open ? 1 : 0) + state.deep;
  return -layers * PIT.cell;
}

/** True while the ground at this point is an open hole rather than floor. */
export function pitIsOpen(dx: number, dz: number, state: PitState): boolean {
  if (state.open <= 0) return false;
  return cellRadius(dx / PIT.cell, dz / PIT.cell) < state.open;
}
