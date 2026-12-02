import * as THREE from 'three';
import {
  BURIAL_TIMING,
  PIT,
  PIT_CELLS,
  PIT_DEPTH,
  PIT_VOXELS,
  cellRadius,
  pitState,
  type PitState,
} from '../../shared/burial';
import type { Arena } from '../../shared/arena';
import { cameraBlocked } from '../../shared/camera';
import type { TeamPalette } from './character';

/**
 * One grave, from the shovel arriving to the ground closing over the body.
 *
 * The ground itself is cut by a shader on the arena floor (world-space, so the
 * hole lines up with the voxels exactly): each pit discards the floor cells that
 * have been dug. The cavity is then filled with real dirt voxels, which are
 * hidden cell by cell as the shovel takes them, and piled beside the grave until
 * the refill puts them back. A dark liner sits inside so the hole never shows
 * the skybox through it.
 */

/**
 * The hole's own footprint, with a cell of margin. Footing is judged on these
 * alone: the shovel and the heap can stand on a step without anything being
 * wrong, but the hole cannot, so a death near the edge of a platform still digs
 * where the body fell instead of moving down onto the ground below.
 */
const PIT_PROBES: ReadonlyArray<readonly [number, number]> = [
  [0, 0],
  [0.75, 0],
  [-0.75, 0],
  [0, 1.2],
  [0, -1.2],
  [0.75, 1.2],
  [-0.75, -1.2],
  [0.75, -1.2],
  [-0.75, 1.2],
];

/** The shovel's lane and the heap's footing: clear of furniture is all they need. */
const LANE_PROBES: ReadonlyArray<readonly [number, number]> = [
  [-1.45, -1.0],
  [-2.1, -1.0],
  [-0.8, -1.0],
];

const GRAVE_PROBES = [...PIT_PROBES, ...LANE_PROBES];

const UP = new THREE.Vector3(0, 1, 0);

/** Highest surface at (x, z) that is not above `fromY`, or null over a drop. */
function surfaceUnder(arena: Arena, x: number, z: number, fromY: number): number | null {
  let top: number | null = null;
  for (const solid of arena.solids) {
    if (x < solid.min.x || x > solid.max.x || z < solid.min.z || z > solid.max.z) continue;
    // Anything rising past the body's own feet is a wall or a step up, not the
    // ground it is lying on.
    if (solid.max.y > fromY + 0.06) continue;
    if (top === null || solid.max.y > top) top = solid.max.y;
  }
  return top;
}

interface GravePlot {
  /** Offset from the body to the pit centre, in world space. */
  offset: THREE.Vector3;
  /** The surface the grave is dug into. */
  surfaceY: number;
}

/**
 * Pick where to dig. The default grave sits off the body's right; when a crate
 * or a wall already owns that footing the grave turns a quarter at a time, and
 * if no side of the body has room it steps out a ring further.
 *
 * A side only counts when the ground under the hole itself is one unbroken
 * surface. A grave offset from a crate top hangs in the air beside the crate:
 * nothing to cut, a collar floating at platform height, and a body dropped into
 * the void under it. A crate is smaller than the grave, so such a death is dug
 * on the ground beside it instead and the body is shoved off the edge into it.
 * Preferring the body's own height keeps a flat-ground grave where it was.
 */
function chooseGrave(feet: THREE.Vector3, yaw: number, arena?: Arena): GravePlot {
  const base = new THREE.Vector3(1.45, 0, -1.0);
  if (!arena) return { offset: base.clone().applyAxisAngle(UP, yaw), surfaceY: feet.y };
  let pick: GravePlot | null = null;
  let bestScore = -1;
  for (const step of [1, 1.75]) {
    for (let turn = 0; turn < 4; turn++) {
      const angle = yaw + (turn * Math.PI) / 2;
      const offset = base.clone().multiplyScalar(step).applyAxisAngle(UP, angle);
      // The probes are drawn in the grave's own frame, so they turn with it. A
      // world-aligned rectangle tested the wrong footprint on a turned grave.
      const c = Math.cos(angle);
      const s = Math.sin(angle);
      const at = (px: number, pz: number): { x: number; z: number } => ({
        x: feet.x + offset.x + px * c + pz * s,
        z: feet.z + offset.z - px * s + pz * c,
      });
      const clear = GRAVE_PROBES.filter(([px, pz]) => {
        const p = at(px, pz);
        return !cameraBlocked(arena, { x: p.x, y: feet.y + 0.4, z: p.z }, 0.32);
      }).length;
      let ground: number | null = null;
      let footed = true;
      for (const [px, pz] of PIT_PROBES) {
        const p = at(px, pz);
        const top = surfaceUnder(arena, p.x, p.z, feet.y);
        if (top === null || (ground !== null && Math.abs(top - ground) > 0.08)) {
          footed = false;
          break;
        }
        ground = top;
      }
      if (!footed || ground === null) continue;
      const score = clear + (Math.abs(ground - feet.y) < 0.08 ? 4 : 0);
      if (score > bestScore) {
        bestScore = score;
        pick = { offset, surfaceY: ground };
      }
    }
  }
  // Nothing anywhere is footed (a body wedged in a corner): dig under it.
  return pick ?? { offset: new THREE.Vector3(0, 0, 0), surfaceY: feet.y };
}

/**
 * One cut per corpse: a full lobby can wipe on the same frame, and a grave with
 * no slot used to draw its collar and dirt over an uncut floor while the body
 * sank through it. There is no room for that failure, so size the table for the
 * largest roster instead of the usual case.
 */
const MAX_PITS = 12;
const pitUniforms = {
  value: Array.from({ length: MAX_PITS }, () => new THREE.Vector4(0, 0, 0, 0)),
};
/**
 * Height band of each cut, in world y: x is the surface the body died on, y how
 * far below it the cavity reaches. Without it, a grave on the ground punched a
 * hole through the dais above it, and a grave on the dais opened the floor 1.2 m
 * below instead of the surface under the body.
 */
const pitHeights = {
  value: Array.from({ length: MAX_PITS }, () => new THREE.Vector2(0, 0)),
};
const freeSlots: number[] = Array.from({ length: MAX_PITS }, (_, i) => i);
const installed = new WeakSet<THREE.Material>();

/**
 * Patches the arena floor so pits cut real holes in it. Celled on the same grid
 * as the dirt voxels, which is what makes the rim stepped rather than round.
 */
export function installPitShader(material: THREE.Material): void {
  if (installed.has(material)) return;
  installed.add(material);
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uPits = pitUniforms;
    shader.uniforms.uPitY = pitHeights;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vPitWorld;')
      .replace(
        '#include <begin_vertex>',
        '#include <begin_vertex>\n  vPitWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;',
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform vec4 uPits[${MAX_PITS}];
        uniform vec2 uPitY[${MAX_PITS}];
        varying vec3 vPitWorld;`,
      )
      .replace(
        'void main() {',
        `void main() {
        for (int i = 0; i < ${MAX_PITS}; i++) {
          vec4 pit = uPits[i];
          // Only geometry between the death surface and the grave floor is cut:
          // a grave on the ground must not open the dais above it, and a grave
          // on the dais has to open the dais, not the floor under it.
          if (pit.z > 0.0 && vPitWorld.y <= uPitY[i].x + 0.05 && vPitWorld.y >= uPitY[i].x - uPitY[i].y - 0.05) {
            // pit.w is the grave's yaw. The pit is dug in the body's frame, so
            // the world delta is turned back into that frame before snapping to
            // the dirt grid; an unrotated grid cut the hole somewhere else.
            vec2 d = vPitWorld.xz - pit.xy;
            float c = cos(pit.w);
            float s = sin(pit.w);
            vec2 cell = floor(vec2(c * d.x - s * d.y, s * d.x + c * d.y) / ${PIT.cell.toFixed(4)} + 0.5);
            float f = length(vec2(cell.x / ${PIT.halfWidth.toFixed(4)}, cell.y / ${PIT.halfLength.toFixed(4)}));
            if (f < pit.z) discard;
          }
        }`,
      );
  };
  material.needsUpdate = true;
}

function reserveSlot(): number {
  const slot = freeSlots.shift();
  if (slot === undefined) return -1;
  return slot;
}

function releaseSlot(slot: number): void {
  if (slot < 0) return;
  pitUniforms.value[slot]?.set(0, 0, 0, 0);
  pitHeights.value[slot]?.set(0, 0);
  freeSlots.push(slot);
}

const smooth = (x: number): number => {
  const t = Math.min(1, Math.max(0, x));
  return t * t * (3 - 2 * t);
};

const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

export type BurialCue = 'poof' | 'dig' | 'dump' | 'fill' | 'thud';

/** Set by main so graves can make noise without the renderer knowing about audio. */
export let burialCue: ((cue: BurialCue, x: number, z: number) => void) | null = null;
export function setBurialCue(fn: ((cue: BurialCue, x: number, z: number) => void) | null): void {
  burialCue = fn;
}

const DIRT_DARK = 0x4a3626;
const DIRT_LIGHT = 0x6b4f36;

export class BurialSequence {
  readonly group = new THREE.Group();
  /** Pit centre in world space (the shader cuts here). */
  readonly pit = new THREE.Vector3();
  /** Grave centre in the grave group's own frame; every prop hangs off it. */
  private readonly ox: number;
  private readonly oz: number;
  /** Spoil heap beside the pit, in the grave group's frame. */
  private readonly heapX: number;
  private readonly heapZ: number;
  private readonly slot: number;
  private readonly yaw: number;
  private readonly geometries: THREE.BufferGeometry[] = [];
  private readonly materials: THREE.Material[] = [];

  private readonly cavity: THREE.Group;
  private readonly voxels: THREE.InstancedMesh;
  private readonly heap: THREE.InstancedMesh;
  private readonly shovel = new THREE.Group();
  private readonly scoopDirt: THREE.Mesh;
  private readonly bits: THREE.InstancedMesh;
  private readonly bitState = Array.from({ length: 18 }, () => ({
    x: 0,
    y: 0,
    z: 0,
    vx: 0,
    vy: 0,
    vz: 0,
    ttl: 0,
  }));

  private lastVoxels = -1;
  private lastPile = -1;
  private lastCue = '';
  private cueClock = 0;
  private baseY = 0;

  constructor(
    scene: THREE.Scene,
    palette: TeamPalette,
    feet: THREE.Vector3,
    yaw: number,
    arena?: Arena,
  ) {
    // `chooseGrave` answers in world space, but every prop below hangs off the
    // grave group, which already carries the body's yaw. Un-turn the offset so
    // the props land on the pit instead of a second, rotated copy of it.
    const plot = chooseGrave(feet, yaw, arena);
    const world = plot.offset;
    const local = world.clone().applyAxisAngle(UP, -yaw);
    this.ox = local.x;
    this.oz = local.z;
    // The heap goes beside the pit, a stride off its rim on the flank, so the
    // shovel tips dirt out next to the hole. Mirroring the offset through the
    // body (the old `-ox, -oz`) put the pile on the far side of the corpse and
    // made every tip-out a carry across it.
    const reach = Math.hypot(this.ox, this.oz) || 1;
    this.heapX = this.ox - (this.oz / reach) * 1.5;
    this.heapZ = this.oz + (this.ox / reach) * 1.5;
    // The grave hangs off the surface it is dug into, which is not always the
    // height the body fell from (a body on a crate is buried on the ground).
    this.pit.set(feet.x + world.x, plot.surfaceY, feet.z + world.z);
    this.yaw = yaw;
    this.baseY = plot.surfaceY;
    this.group.position.set(feet.x, plot.surfaceY, feet.z);
    this.group.rotation.y = yaw;
    scene.add(this.group);

    // The hole's own interior: a floor and four walls, no lid. A closed box
    // would slice the corpse in half with its top face as the body settles in.
    const pitW = PIT.cols * PIT.cell;
    const pitD = PIT.rows * PIT.cell;
    const pitDepth = PIT_DEPTH;
    const planeGeo = new THREE.PlaneGeometry(1, 1);
    const linerMat = new THREE.MeshStandardMaterial({
      color: 0x2e2118,
      roughness: 1,
      metalness: 0,
      side: THREE.DoubleSide,
    });
    this.geometries.push(planeGeo);
    this.materials.push(linerMat);
    this.cavity = new THREE.Group();
    this.cavity.position.set(this.ox, 0, this.oz);
    const floorPanel = new THREE.Mesh(planeGeo, linerMat);
    floorPanel.rotation.x = -Math.PI / 2;
    floorPanel.position.y = -pitDepth + 0.01;
    floorPanel.scale.set(pitW, pitD, 1);
    this.cavity.add(floorPanel);
    const walls: ReadonlyArray<[number, number, number, number]> = [
      [0, -pitD / 2, 0, pitW],
      [0, pitD / 2, Math.PI, pitW],
      [-pitW / 2, 0, Math.PI / 2, pitD],
      [pitW / 2, 0, -Math.PI / 2, pitD],
    ];
    for (const [wx, wz, rotY, width] of walls) {
      const wall = new THREE.Mesh(planeGeo, linerMat);
      wall.position.set(wx, -pitDepth / 2, wz);
      wall.rotation.y = rotY;
      wall.scale.set(width, pitDepth, 1);
      this.cavity.add(wall);
    }
    this.group.add(this.cavity);

    // The ground around the grave is turned soil: a flat collar that runs from
    // the pit's rim outwards, with the hole itself left open.
    const rimX = PIT.halfWidth * PIT.cell;
    const rimZ = PIT.halfLength * PIT.cell;
    // The opening reaches a little way over the lip: the floor is cut on a cell
    // grid, so a collar that stopped at the smooth rim left pale floor wedges
    // between the stepped hole and the soil.
    const apron = new THREE.Shape();
    apron.absellipse(0, 0, rimX + 0.36, rimZ + 0.36, 0, Math.PI * 2, false, 0);
    const opening = new THREE.Path();
    opening.absellipse(0, 0, rimX - 0.14, rimZ - 0.14, 0, Math.PI * 2, true, 0);
    apron.holes.push(opening);
    const apronGeo = new THREE.ShapeGeometry(apron, 32);
    this.geometries.push(apronGeo);
    const apronMat = new THREE.MeshStandardMaterial({
      color: 0x5a4330,
      roughness: 1,
      metalness: 0,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    this.materials.push(apronMat);
    const apronMesh = new THREE.Mesh(apronGeo, apronMat);
    apronMesh.rotation.x = -Math.PI / 2;
    apronMesh.position.set(this.ox, 0.012, this.oz);
    apronMesh.receiveShadow = true;
    this.group.add(apronMesh);

    // Real dirt voxels: removed as the hole deepens, restored by the refill.
    const cubeGeo = new THREE.BoxGeometry(PIT.cell, PIT.cell, PIT.cell);
    this.geometries.push(cubeGeo);
    const dirtMat = new THREE.MeshStandardMaterial({ color: DIRT_DARK, roughness: 1, metalness: 0 });
    const topMat = new THREE.MeshStandardMaterial({ color: DIRT_LIGHT, roughness: 1, metalness: 0 });
    this.materials.push(dirtMat, topMat);
    this.voxels = new THREE.InstancedMesh(cubeGeo, dirtMat, PIT_CELLS.length);
    this.voxels.castShadow = true;
    this.voxels.receiveShadow = true;
    this.voxels.frustumCulled = false;
    this.group.add(this.voxels);
    // Top layer gets the lighter tone so the cuts read as fresh soil.
    for (let i = 0; i < PIT_CELLS.length; i++) {
      const c = PIT_CELLS[i];
      if (!c) continue;
      const shade = c.f < 0.5 ? DIRT_LIGHT : DIRT_DARK;
      if (shade === DIRT_LIGHT) {
        // Per-instance tinting keeps it to one draw call.
        this.voxels.setColorAt(i, new THREE.Color(0xffffff));
      } else {
        this.voxels.setColorAt(i, new THREE.Color(0xd9cbbd));
      }
    }
    if (this.voxels.instanceColor) this.voxels.instanceColor.needsUpdate = true;

    // Spoil heap: the dirt that came out, waiting to go back in.
    const heapGeo = new THREE.BoxGeometry(0.2, 0.2, 0.2);
    this.geometries.push(heapGeo);
    const heapMat = new THREE.MeshStandardMaterial({ color: 0x5b4230, roughness: 1 });
    this.materials.push(heapMat);
    this.heap = new THREE.InstancedMesh(heapGeo, heapMat, PIT_VOXELS);
    this.heap.castShadow = true;
    this.heap.frustumCulled = false;
    this.group.add(this.heap);

    this.buildShovel(palette);

    const bitGeo = new THREE.BoxGeometry(0.075, 0.075, 0.075);
    this.geometries.push(bitGeo);
    const bitMat = new THREE.MeshStandardMaterial({ color: 0x6a4c34, roughness: 1 });
    this.materials.push(bitMat);
    this.bits = new THREE.InstancedMesh(bitGeo, bitMat, this.bitState.length);
    this.bits.frustumCulled = false;
    this.group.add(this.bits);

    this.scoopDirt = new THREE.Mesh(cubeGeo, heapMat);
    this.scoopDirt.scale.setScalar(1.05);
    this.scoopDirt.visible = false;
    this.shovel.add(this.scoopDirt);

    this.slot = reserveSlot();
    this.applyVoxels(1, 0);
    this.applyHeap(0);
    if (burialCue) burialCue('poof', this.pit.x, this.pit.z);
  }

  private buildShovel(palette: TeamPalette): void {
    const handleMat = new THREE.MeshStandardMaterial({ color: 0x2a2521, roughness: 0.85 });
    const gripMat = new THREE.MeshStandardMaterial({ color: palette.accent, emissive: palette.accent, emissiveIntensity: 1.1, roughness: 0.4 });
    const bladeMat = new THREE.MeshStandardMaterial({ color: 0xb8c2cf, roughness: 0.35, metalness: 0.75 });
    this.materials.push(handleMat, gripMat, bladeMat);

    const shaftGeo = new THREE.BoxGeometry(0.08, 1.05, 0.08);
    const gripGeo = new THREE.BoxGeometry(0.3, 0.07, 0.07);
    const bladeGeo = new THREE.BoxGeometry(0.42, 0.5, 0.06);
    this.geometries.push(shaftGeo, gripGeo, bladeGeo);

    const shaft = new THREE.Mesh(shaftGeo, handleMat);
    shaft.position.y = 0.78;
    const grip = new THREE.Mesh(gripGeo, gripMat);
    grip.position.y = 1.32;
    const blade = new THREE.Mesh(bladeGeo, bladeMat);
    blade.position.y = 0.25;
    const edge = new THREE.Mesh(new THREE.BoxGeometry(0.44, 0.05, 0.07), gripMat);
    this.geometries.push(edge.geometry);
    edge.position.y = 0.01;
    for (const part of [shaft, grip, blade, edge]) {
      part.castShadow = true;
      this.shovel.add(part);
    }
    this.shovel.visible = false;
    this.group.add(this.shovel);
  }

  /**
   * Ground height (world y) under a world point for the corpse: the arena floor
   * outside the grave, the grave bottom inside it.
   *
   * Deliberately not `pitFloor`: the dirt is poured in over the body, so the
   * body must stay on the bottom of the grave instead of being lifted by the
   * rising fill or snapped up to the surface when the rim closes.
   */
  supportAt = (x: number, z: number): number => {
    // The oval is dug in the grave's frame, so the world delta is un-turned
    // before the test: otherwise the body drops through solid-looking floor.
    const dx = x - this.pit.x;
    const dz = z - this.pit.z;
    const c = Math.cos(this.yaw);
    const s = Math.sin(this.yaw);
    const lx = c * dx - s * dz;
    const lz = s * dx + c * dz;
    return cellRadius(lx / PIT.cell, lz / PIT.cell) < 1
      ? this.baseY - PIT.layers * PIT.cell
      : this.baseY;
  };

  update(dt: number, t: number, body?: THREE.Vector3): void {
    const state = pitState(t);
    this.applyVoxels(state.open, state.deep);
    this.applyHeap(state.pile);
    if (this.slot >= 0) {
      pitUniforms.value[this.slot]?.set(this.pit.x, this.pit.z, state.open, this.yaw);
      pitHeights.value[this.slot]?.set(this.baseY, PIT_DEPTH);
    }
    this.updateShovel(state, t, body);
    this.updateBits(dt);
    this.cavity.visible = state.open > 0;
    this.group.visible = t < BURIAL_TIMING.end;
    if (burialCue) this.fireCues(state);
  }

  /**
   * Writes the voxel instance matrices for the current excavation. Called when
   * the dig step changes, not every frame: the hole changes four times.
   */
  private applyVoxels(open: number, deep: number): void {
    const key = Math.round(open * 100) * 10 + deep;
    if (key === this.lastVoxels) return;
    this.lastVoxels = key;
    const m = new THREE.Matrix4();
    for (let i = 0; i < PIT_CELLS.length; i++) {
      const cell = PIT_CELLS[i];
      if (!cell) continue;
      const topDug = cell.f < open;
      // One instance per cell, standing in for the whole column: it sinks as the
      // layers come out, so the remaining dirt keeps a solid top at the right depth.
      const layersLeft = (topDug ? 0 : 1) + (PIT.layers - 1 - deep);
      const x = cell.col * PIT.cell + this.ox;
      const z = cell.row * PIT.cell + this.oz;
      if (layersLeft <= 0) {
        m.makeScale(0, 0, 0);
      } else {
        const y = -PIT.cell * 0.5 - (PIT.layers - 1 - (layersLeft - 1)) * PIT.cell;
        m.makeScale(1, layersLeft, 1);
        // A hair under the floor: the intact columns must not z-fight with it.
        m.setPosition(x, y - (layersLeft - 1) * PIT.cell * 0.5 - 0.01, z);
      }
      this.voxels.setMatrixAt(i, m);
    }
    this.voxels.count = PIT_CELLS.length;
    this.voxels.instanceMatrix.needsUpdate = true;
  }

  private applyHeap(pile: number): void {
    if (pile === this.lastPile) return;
    this.lastPile = pile;
    const m = new THREE.Matrix4();
    const perLayer = 36;
    for (let i = 0; i < PIT_VOXELS; i++) {
      if (i >= pile) {
        m.makeScale(0, 0, 0);
        this.heap.setMatrixAt(i, m);
        continue;
      }
      const col = i % 6;
      const row = Math.floor(i / 6) % 6;
      const layer = Math.floor(i / perLayer);
      const jitter = ((i * 37) % 7) / 70 - 0.05;
      m.makeScale(1, 1, 1);
      m.setPosition(
        this.heapX + (col - 2.5) * 0.21 + jitter,
        0.1 + layer * 0.19,
        this.heapZ + (row - 2.5) * 0.21 - jitter,
      );
      this.heap.setMatrixAt(i, m);
    }
    this.heap.instanceMatrix.needsUpdate = true;
  }

  private updateShovel(state: PitState, t: number, body?: THREE.Vector3): void {
    const visible = state.shovel > 0.001;
    this.shovel.visible = visible;
    if (!visible) {
      this.scoopDirt.visible = false;
      return;
    }
    // Between the scoops of the dig the blade leans on the body and shoves it
    // over the lip, moving with it - the body is not teleported into the hole.
    if (state.push > 0 && state.push < 1 && state.scoop < 0 && body) {
      const local = this.group.worldToLocal(body.clone());
      // Stand on the far side of the body from the grave and lean across it.
      // A fixed body-local side put the blade on the wrong flank whenever the
      // grave turned, so the shovel worked one side while the body slid the
      // other way; the away-from-the-pit direction is the one it always shoves
      // along.
      const awayX = local.x - this.ox;
      const awayZ = local.z - this.oz;
      const away = Math.hypot(awayX, awayZ) || 1;
      const ax = awayX / away;
      const az = awayZ / away;
      this.shovel.position.set(local.x + ax * 0.7, 0.32, local.z + az * 0.7);
      this.shovel.rotation.set(-0.75, Math.atan2(ax, az), 0.08);
      this.shovel.scale.setScalar(Math.max(0.001, state.shovel));
      this.scoopDirt.visible = false;
      return;
    }
    // Dig picks sweep down the grave; refill scoops come off the heap and tip in.
    const digging = state.scoop >= 0 && state.scoop < 4;
    const refilling = state.scoop >= 4;
    const scoopIndex = digging ? state.scoop : refilling ? state.scoop - 4 : 0;
    // Between scoops the shovel waits high and cocked, over whichever pile it is
    // working; u = 0 is the ready pose, not a blade buried in the ground.
    const u = state.scoop >= 0 ? state.scoopT : 0;

    const digPoint = new THREE.Vector3(this.ox, -0.15, this.oz + (scoopIndex - 1.5) * 0.5);
    const heapPoint = new THREE.Vector3(this.heapX, 0.35, this.heapZ);
    const from = refilling ? heapPoint : digPoint;
    const to = refilling ? digPoint : heapPoint;

    // A four-beat swing: ready, stab, lift, tip out.
    const readyY = 1.35;
    let px = from.x;
    let py = readyY;
    let pz = from.z + 0.25;
    let pitch = -0.45;
    if (u < 0.45) {
      const k = smooth(u / 0.45);
      py = lerp(readyY, from.y, k);
      pitch = lerp(-0.45, 0.5, k);
    } else if (u < 0.62) {
      py = from.y;
      pitch = 0.5;
    } else if (u < 0.8) {
      const k = smooth((u - 0.62) / 0.18);
      py = lerp(from.y, 1.0, k);
      pitch = lerp(0.5, -0.35, k);
      px = lerp(from.x, from.x + 0.1, k);
    } else {
      // Carry it across the body and tip.
      const k = smooth((u - 0.8) / 0.2);
      px = lerp(from.x + 0.1, to.x, k);
      pz = lerp(from.z, to.z, k);
      py = lerp(1.0, 1.15, k);
      pitch = lerp(-0.35, -1.15, k);
    }
    // Local to the grave group, which already carries the body's yaw.
    this.shovel.position.set(px + 0.35, py, pz + 0.2);
    this.shovel.rotation.set(pitch, 0.35, 0.24);
    this.shovel.scale.setScalar(Math.max(0.001, state.shovel));
    this.scoopDirt.visible = u >= 0.68 && u < 0.95;
    this.scoopDirt.position.set(0.02, 0.02, -0.04);

    // Dirt spraying off the blade on the dig and the tip-out.
    if (u > 0.61 && u < 0.64 && this.cueClock < t - 0.05) {
      this.cueClock = t;
      this.spawnBits(refilling ? to : this.shovel.position, 5, refilling ? -1 : 1);
    } else if (u > 0.9 && u < 0.93 && this.cueClock < t - 0.05) {
      this.cueClock = t;
      this.spawnBits(to, 6, refilling ? 1 : -1);
    }
  }

  private spawnBits(at: THREE.Vector3, count: number, up: number): void {
    let spawned = 0;
    for (const bit of this.bitState) {
      if (bit.ttl > 0) continue;
      bit.x = at.x + (Math.random() - 0.5) * 0.25;
      bit.y = Math.max(0.05, at.y + 0.1);
      bit.z = at.z + (Math.random() - 0.5) * 0.25;
      bit.vx = (Math.random() - 0.5) * 2.4;
      bit.vy = (0.8 + Math.random() * 1.4) * up;
      bit.vz = (Math.random() - 0.5) * 2.4;
      bit.ttl = 0.5 + Math.random() * 0.35;
      if (++spawned >= count) break;
    }
  }

  private updateBits(dt: number): void {
    const m = new THREE.Matrix4();
    let any = false;
    this.bitState.forEach((bit, i) => {
      if (bit.ttl > 0) {
        bit.ttl -= dt;
        bit.vy -= 9 * dt;
        bit.x += bit.vx * dt;
        bit.y += bit.vy * dt;
        bit.z += bit.vz * dt;
        if (bit.y < 0.03) {
          bit.y = 0.03;
          bit.vy *= -0.3;
          bit.vx *= 0.5;
          bit.vz *= 0.5;
        }
        any = true;
      }
      if (bit.ttl > 0) {
        m.makeScale(1, 1, 1);
        m.setPosition(bit.x - this.pit.x + this.ox, bit.y, bit.z - this.pit.z + this.oz);
      } else {
        m.makeScale(0, 0, 0);
      }
      this.bits.setMatrixAt(i, m);
    });
    if (any || this.lastCue === '') {
      this.bits.instanceMatrix.needsUpdate = true;
      this.lastCue = any ? 'bits' : '';
    }
  }

  private fireCues(state: PitState): void {
    if (state.scoop < 0) return;
    const key = `${state.scoop}:${state.scoopT < 0.62 ? 0 : 1}`;
    if (key === this.lastCueKey) return;
    this.lastCueKey = key;
    if (!burialCue) return;
    if (state.scoopT < 0.62) burialCue('dig', this.pit.x, this.pit.z);
    else burialCue(state.scoop < 4 ? 'dump' : 'fill', this.pit.x, this.pit.z);
  }
  private lastCueKey = '';

  dispose(scene: THREE.Scene): void {
    scene.remove(this.group);
    releaseSlot(this.slot);
    for (const geo of this.geometries) geo.dispose();
    for (const mat of this.materials) mat.dispose();
  }
}
