import * as THREE from 'three';
import type { Arena } from '../../shared/arena';
import {
  VOX,
  VOX_BOUNDS,
  VOX_COUNTS,
  indicesOf,
  keyCentre,
  keyOf,
  type Destruction,
} from '../../shared/destruction';
import type { Aabb, Projectile, Vec3 } from '../../shared/types';

/**
 * Visual half of the destructible world.
 *
 * The shared destruction field is a set of dead 0.5 m cells. This module keeps
 * that field in a 3D texture and patches the arena's materials to read it, so a
 * carved cell is drawn as dark cut earth instead of a solid surface: a hole in a
 * wall, a scoop out of a crate, a crater in the floor. Nothing is instanced per
 * hole, and the texture only re-uploads on the frames a blast actually changed it.
 *
 * Everything that moves in the wake of destruction - dirt chunks, the rocket -
 * lives in a fixed-size pool here. The one thing that grows is the crater face
 * buffer, which doubles only when a long match has carved more faces than it
 * holds, so no blast is ever left half-drawn.
 */

const { nx, ny, nz, x0, y0, z0 } = VOX_BOUNDS;

const cells = new Uint8Array(nx * ny * nz);
let texture: THREE.Data3DTexture | null = null;
let stampedVersion = -1;

function damageTexture(): THREE.Data3DTexture {
  if (texture) return texture;
  texture = new THREE.Data3DTexture(cells, nx, ny, nz);
  texture.format = THREE.RedFormat;
  texture.type = THREE.UnsignedByteType;
  texture.minFilter = THREE.NearestFilter;
  texture.magFilter = THREE.NearestFilter;
  texture.unpackAlignment = 1;
  texture.needsUpdate = true;
  return texture;
}

/** Re-stamp the mask when the field changed. Cheap: one pass over dead cells. */
export function syncDamage(destruction: Destruction): void {
  if (destruction.version === stampedVersion) return;
  stampedVersion = destruction.version;
  cells.fill(0);
  for (const key of destruction.all()) cells[key] = 255;
  damageTexture().needsUpdate = true;
}

const INV_SX = (1 / (nx * 0.5)).toFixed(6);
const INV_SY = (1 / (ny * 0.5)).toFixed(6);
const INV_SZ = (1 / (nz * 0.5)).toFixed(6);

/**
 * Adds the damage mask to a material. Chains onto any onBeforeCompile already
 * installed (the floor keeps its burial-pit discard), so a surface can be both
 * dug for a grave and blown apart.
 */
export function installDamageShader(material: THREE.Material): void {
  const previous = material.onBeforeCompile;
  material.onBeforeCompile = (shader, renderer) => {
    if (previous) previous.call(material, shader, renderer);
    shader.uniforms.uDamage = { value: damageTexture() };
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vDmgWorld;')
      .replace(
        '#include <begin_vertex>',
        '#include <begin_vertex>\n  vDmgWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;',
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform highp sampler3D uDamage;
        varying vec3 vDmgWorld;`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        {
          vec3 uvw = vec3(
            (vDmgWorld.x - (${x0.toFixed(1)})) * ${INV_SX},
            (vDmgWorld.y - (${y0.toFixed(1)})) * ${INV_SY},
            (vDmgWorld.z - (${z0.toFixed(1)})) * ${INV_SZ}
          );
          if (all(greaterThanEqual(uvw, vec3(0.0))) && all(lessThanEqual(uvw, vec3(1.0)))) {
            float carved = texture(uDamage, uvw).r;
            if (carved > 0.35) {
              // The cell is gone. Drawing it dark brown read as a stain on an
              // intact wall, so the surface is cut away instead: what shows
              // through is the solid's earth backing, which gives the hole
              // depth, a stepped rim and a shadow of its own.
              discard;
            }
          }
        }`,
      );
  };
  material.needsUpdate = true;
}

/* --------------------------------------------------------------- craters */

/** Faces the crater starts with; the buffer doubles when a match outgrows it. */
const CRATER_START = 2048;

const UP_Z = new THREE.Vector3(0, 0, 1);

/**
 * The inside of every hole, built from the destruction field itself.
 *
 * The arena is smooth boxes, so cutting a cell out of one leaves a flat plane
 * with no rim. For every removed cell this draws the six shared faces where a
 * solid cell still stands: the result is a stepped voxel pit with walls, a
 * floor and the cut colour of whatever material was hit. Rebuilt only when the
 * field changes, drawn as one instanced mesh.
 */
export class Crater {
  private mesh: THREE.InstancedMesh;
  private readonly scene: THREE.Scene;
  private readonly geometry = new THREE.PlaneGeometry(1, 1);
  private readonly material = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 1,
    metalness: 0,
    // A hole's walls face inward, so the sun barely reaches them. A faint grey
    // fill keeps a shot-out pit reading as dark stone instead of a black void.
    emissive: 0x24282c,
    emissiveIntensity: 1,
  });
  private readonly m = new THREE.Matrix4();
  private readonly q = new THREE.Quaternion();
  private readonly pos = new THREE.Vector3();
  private readonly scale = new THREE.Vector3(VOX, VOX, 1);
  private readonly colour = new THREE.Color();
  private readonly face = new THREE.Vector3(0, 0, 1);
  private readonly lx = new THREE.Vector3();
  private readonly ly = new THREE.Vector3();
  private stamped = -1;

  constructor(scene: THREE.Scene) {
    this.scene = scene;
    this.mesh = this.allocate(CRATER_START);
    scene.add(this.mesh);
  }

  private allocate(capacity: number): THREE.InstancedMesh {
    const mesh = new THREE.InstancedMesh(this.geometry, this.material, capacity);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    mesh.frustumCulled = false;
    mesh.count = 0;
    // Allocates the colour buffer that a grow copies into.
    mesh.setColorAt(0, this.colour.setHex(0xffffff));
    return mesh;
  }

  /**
   * The field is subtractive, so a long match only ever adds faces. When a pass
   * fills the buffer it doubles in place and keeps the faces already placed,
   * instead of dropping the tail of the newest blast.
   */
  private grow(): void {
    const old = this.mesh;
    const next = this.allocate(old.instanceMatrix.count * 2);
    next.instanceMatrix.array.set(old.instanceMatrix.array);
    if (old.instanceColor && next.instanceColor) next.instanceColor.array.set(old.instanceColor.array);
    this.scene.remove(old);
    old.dispose();
    this.scene.add(next);
    this.mesh = next;
  }

  sync(destruction: Destruction): void {
    if (destruction.version === this.stamped) return;
    this.stamped = destruction.version;
    let n = 0;
    for (const key of destruction.all()) {
      const cell = indicesOf(key);
      const centre = keyCentre(key);
      for (let axis = 0; axis < 3; axis++) {
        for (const sign of [1, -1]) {
          const ix = cell.ix + (axis === 0 ? sign : 0);
          const iy = cell.iy + (axis === 1 ? sign : 0);
          const iz = cell.iz + (axis === 2 ? sign : 0);
          if (ix < 0 || ix >= VOX_COUNTS.nx) continue;
          if (iy < 0 || iy >= VOX_COUNTS.ny) continue;
          if (iz < 0 || iz >= VOX_COUNTS.nz) continue;
          const neighbour = keyOf(ix, iy, iz);
          // Only a face between this hole and solid ground is a crater wall; two
          // removed cells share open air.
          if (!destruction.isSolidKey(neighbour) || destruction.isDeadKey(neighbour)) continue;
          // `sign` points from the removed cell at the solid one, so the face
          // sits just inside the hole and looks back into it.
          const half = VOX * 0.5;
          const across = (axis + 1) % 3;
          const down = (axis + 2) % 3;
          const p = [centre.x, centre.y, centre.z];
          let aLo = p[across] - half;
          let aHi = p[across] + half;
          let bLo = p[down] - half;
          let bHi = p[down] + half;
          let plane = p[axis] + sign * (half - 0.002);
          // A 1.7 m crate is not a whole number of cells, so its top cell hangs
          // 0.3 m past the lid. Clip the face to the solid the neighbour sits in
          // and a crater never pokes out through a crate's own roof.
          const nb = keyCentre(neighbour);
          const box = cellBox(destruction.solids, nb.x, nb.y, nb.z);
          if (box) {
            const lo = [box.min.x, box.min.y, box.min.z];
            const hi = [box.max.x, box.max.y, box.max.z];
            aLo = Math.max(aLo, lo[across]);
            aHi = Math.min(aHi, hi[across]);
            bLo = Math.max(bLo, lo[down]);
            bHi = Math.min(bHi, hi[down]);
            plane =
              sign > 0 ? Math.min(plane, hi[axis] - 0.002) : Math.max(plane, lo[axis] + 0.002);
          }
          const spanA = aHi - aLo;
          const spanB = bHi - bLo;
          if (spanA < 0.03 || spanB < 0.03) continue;
          p[axis] = plane;
          p[across] = (aLo + aHi) * 0.5;
          p[down] = (bLo + bHi) * 0.5;
          this.pos.set(p[0], p[1], p[2]);
          this.face.set(axis === 0 ? -sign : 0, axis === 1 ? -sign : 0, axis === 2 ? -sign : 0);
          this.q.setFromUnitVectors(UP_Z, this.face);
          this.lx.set(1, 0, 0).applyQuaternion(this.q);
          this.ly.set(0, 1, 0).applyQuaternion(this.q);
          const xIsAcross = Math.abs(this.lx.getComponent(across)) > 0.5;
          this.scale.set(xIsAcross ? spanA : spanB, xIsAcross ? spanB : spanA, 1);
          this.m.compose(this.pos, this.q, this.scale);
          if (n === this.mesh.instanceMatrix.count) this.grow();
          this.mesh.setMatrixAt(n, this.m);
          // A hole is packed earth, not the colour of the block that was cut:
          // the pit's floor catches the light, its walls sit in shadow.
          const base = axis === 1 && sign > 0 ? GRAVEL.holeFloor : GRAVEL.holeWall;
          const shade = 0.9 + ((key * 37) % 11) / 90;
          this.colour.setHex(base).multiplyScalar(shade);
          this.mesh.setColorAt(n, this.colour);
          n++;
        }
      }
    }
    this.mesh.count = n;
    this.mesh.instanceMatrix.needsUpdate = true;
    if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
  }
}

/**
 * The collision box a cell mostly belongs to.
 *
 * Not a containment test: a 1.7 m crate is not a whole number of cells, so its
 * top row of cells hangs past the lid and has no box around its centre at all.
 * The largest overlap still finds the crate.
 */
function cellBox(boxes: readonly Aabb[], x: number, y: number, z: number): Aabb | null {
  const half = VOX * 0.5;
  let best: Aabb | null = null;
  let bestVolume = 0;
  for (const box of boxes) {
    const dx = Math.min(box.max.x, x + half) - Math.max(box.min.x, x - half);
    const dy = Math.min(box.max.y, y + half) - Math.max(box.min.y, y - half);
    const dz = Math.min(box.max.z, z + half) - Math.max(box.min.z, z - half);
    if (dx <= 0 || dy <= 0 || dz <= 0) continue;
    const volume = dx * dy * dz;
    if (volume > bestVolume) {
      bestVolume = volume;
      best = box;
    }
  }
  return best;
}

/**
 * What broken ground looks like, everywhere: gravel grey, not brown earth, so a
 * hole reads as cut stone against the cream arena. One palette keeps the crater,
 * the falling blocks and the dust bursts from drifting apart.
 */
export const GRAVEL = {
  /** Dust thrown out of a fresh impact. */
  dust: 0x4b4f53,
  /** Knocked-loose blocks: the lit top course, the mid wall, the dark base. */
  chipHigh: 0x565c63,
  chipMid: 0x474c52,
  chipLow: 0x33373b,
  /** Inside of a hole: the floor catches light, the walls sit in shadow. */
  holeFloor: 0x6a7076,
  holeWall: 0x4b5055,
} as const;

/* --------------------------------------------------------------- debris */

interface Chunk {
  p: THREE.Vector3;
  v: THREE.Vector3;
  spin: THREE.Vector3;
  /** Half-size in metres: a chunk spans 2r. */
  r: number;
  ttl: number;
  max: number;
  /** Blocks keep their size and drop; dust shrinks as it drifts. */
  block: boolean;
}

const DEBRIS_CAP = 420;

/** Colour of a knocked-loose cell by how high it sat in the world. */
function blockTint(y: number): number {
  if (y > 0.32) return GRAVEL.chipHigh;
  if (y > -0.62) return GRAVEL.chipMid;
  return GRAVEL.chipLow;
}

/**
 * Dirt and crate chunks knocked loose by impacts. Fixed pool, fixed geometry,
 * one draw call; chunks fall, bounce once or twice and are recycled. They are
 * decoration: the crater is already gone from the collision field.
 */
export class Debris {
  private readonly mesh: THREE.InstancedMesh;
  private readonly chunks: Chunk[] = [];
  private readonly tmp = new THREE.Matrix4();
  private readonly quat = new THREE.Quaternion();
  private readonly euler = new THREE.Euler();
  private readonly size = new THREE.Vector3();
  private color = new THREE.Color(GRAVEL.dust);
  private cursor = 0;

  constructor(scene: THREE.Scene) {
    const geo = new THREE.BoxGeometry(1, 1, 1);
    const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.95 });
    this.mesh = new THREE.InstancedMesh(geo, mat, DEBRIS_CAP);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
    this.mesh.count = DEBRIS_CAP;
    for (let i = 0; i < DEBRIS_CAP; i++) {
      this.chunks.push({
        p: new THREE.Vector3(0, -50, 0),
        v: new THREE.Vector3(),
        spin: new THREE.Vector3(),
        r: 0.1,
        ttl: 0,
        max: 1,
        block: false,
      });
      this.mesh.setColorAt(i, this.color);
    }
    if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
    scene.add(this.mesh);
    this.hideAll();
  }

  /** Throw a burst of dust out of a point. */
  burst(at: Vec3, count: number, tint: number = GRAVEL.dust, speed = 5): void {
    this.color.setHex(tint);
    let spawned = 0;
    let painted = false;
    for (let i = 0; i < DEBRIS_CAP && spawned < count; i++) {
      const chunk = this.chunks[i];
      if (!chunk || chunk.ttl > 0) continue;
      const angle = Math.random() * Math.PI * 2;
      const lift = 0.45 + Math.random() * 0.9;
      const mag = speed * (0.4 + Math.random() * 0.8);
      chunk.p.set(at.x + (Math.random() - 0.5) * 0.5, Math.max(0.15, at.y) + Math.random() * 0.4, at.z + (Math.random() - 0.5) * 0.5);
      chunk.v.set(Math.cos(angle) * mag, lift * mag, Math.sin(angle) * mag);
      chunk.spin.set(Math.random() * 8 - 4, Math.random() * 8 - 4, Math.random() * 8 - 4);
      chunk.r = 0.06 + Math.random() * 0.11;
      chunk.max = 1.1 + Math.random() * 1.1;
      chunk.ttl = chunk.max;
      chunk.block = false;
      this.mesh.setColorAt(i, this.color);
      painted = true;
      spawned++;
    }
    if (painted && this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
  }

  /**
   * Knock real blocks loose. Every surface cell a carve removed leaves the wall
   * as a 0.46 m cube of the material it came from, thrown away from the blast
   * and left to fall, bounce and settle in the crater it just left behind.
   * Interior cells never had a face, so they stay out of the pool.
   */
  release(cells: readonly number[], at: Vec3, cap = 150): void {
    let spawned = 0;
    let painted = false;
    for (const key of cells) {
      if (spawned >= cap) break;
      const i = this.nextFree();
      const chunk = this.chunks[i];
      if (i < 0 || !chunk) break;
      const centre = keyCentre(key);
      const dx = centre.x - at.x;
      const dy = centre.y - at.y;
      const dz = centre.z - at.z;
      const len = Math.max(0.001, Math.hypot(dx, dy, dz));
      const kick = 2.4 + Math.random() * 3.2;
      chunk.p.set(centre.x, centre.y, centre.z);
      chunk.v.set(
        (dx / len) * kick + (Math.random() - 0.5) * 0.6,
        (dy / len) * kick + 2.4 + Math.random() * 2.2,
        (dz / len) * kick + (Math.random() - 0.5) * 0.6,
      );
      chunk.spin.set(Math.random() * 9 - 4.5, Math.random() * 9 - 4.5, Math.random() * 9 - 4.5);
      chunk.r = VOX * 0.46;
      chunk.max = 2.2 + Math.random() * 1.4;
      chunk.ttl = chunk.max;
      chunk.block = true;
      this.color.setHex(blockTint(centre.y));
      this.mesh.setColorAt(i, this.color);
      painted = true;
      spawned++;
    }
    if (painted && this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
  }

  /** Next free pool slot, searched from the last one taken. */
  private nextFree(): number {
    for (let step = 0; step < DEBRIS_CAP; step++) {
      const i = (this.cursor + step) % DEBRIS_CAP;
      const chunk = this.chunks[i];
      if (chunk && chunk.ttl <= 0) {
        this.cursor = (i + 1) % DEBRIS_CAP;
        return i;
      }
    }
    return -1;
  }

  update(dt: number, arena?: Arena): void {
    const step = Math.min(dt, 1 / 30);
    for (let i = 0; i < DEBRIS_CAP; i++) {
      const chunk = this.chunks[i];
      if (!chunk || chunk.ttl <= 0) continue;
      chunk.ttl -= step;
      chunk.v.y -= 26 * step;
      const fromY = chunk.p.y;
      chunk.p.addScaledVector(chunk.v, step);

      // Blocks knocked out of the floor fall into the crater they made instead
      // of resting on a surface that is no longer there.
      const inCrater = arena ? arena.destruction.isOpen(chunk.p.x, -0.1, chunk.p.z) : false;

      // Land on whatever surface is under it - floor, a crate, the dais - but
      // only when crossing that surface downwards, so a chunk spawned inside a
      // crater never pops out of the top of a wall.
      if (chunk.v.y < 0 && arena) {
        for (const solid of arena.solids) {
          if (inCrater && solid.max.y <= 0.01) continue;
          if (chunk.p.x < solid.min.x || chunk.p.x > solid.max.x) continue;
          if (chunk.p.z < solid.min.z || chunk.p.z > solid.max.z) continue;
          if (fromY < solid.max.y - 0.02 || chunk.p.y >= solid.max.y) continue;
          chunk.p.y = solid.max.y + chunk.r;
          chunk.v.y = Math.abs(chunk.v.y) * 0.3;
          chunk.v.x *= 0.7;
          chunk.v.z *= 0.7;
          chunk.spin.multiplyScalar(0.7);
          break;
        }
      }
      const floorY = (inCrater ? -0.5 : 0) + chunk.r;
      if (chunk.p.y < floorY) {
        chunk.p.y = floorY;
        chunk.v.y = Math.abs(chunk.v.y) * (chunk.block ? 0.22 : 0.32);
        chunk.v.x *= chunk.block ? 0.55 : 0.7;
        chunk.v.z *= chunk.block ? 0.55 : 0.7;
        chunk.spin.multiplyScalar(chunk.block ? 0.45 : 0.7);
      }
      const life = Math.max(0, chunk.ttl / chunk.max);
      this.euler.set(chunk.spin.x * chunk.ttl, chunk.spin.y * chunk.ttl, chunk.spin.z * chunk.ttl);
      this.quat.setFromEuler(this.euler);
      const shrink = chunk.block
        ? Math.min(1, life * 6)
        : 0.4 + 0.6 * Math.min(1, life * 3);
      this.size.setScalar(chunk.r * 2 * shrink);
      this.tmp.compose(chunk.p, this.quat, this.size);
      this.mesh.setMatrixAt(i, this.tmp);
      if (chunk.ttl <= 0) {
        this.tmp.makeScale(0, 0, 0);
        this.mesh.setMatrixAt(i, this.tmp);
      }
    }
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  private hideAll(): void {
    this.tmp.makeScale(0, 0, 0);
    for (let i = 0; i < DEBRIS_CAP; i++) this.mesh.setMatrixAt(i, this.tmp);
    this.mesh.instanceMatrix.needsUpdate = true;
  }
}

/* -------------------------------------------------------------- rockets */

/** The rockets themselves come from the snapshot, so this is just the models. */
export class RocketView {
  private readonly group = new THREE.Group();
  private readonly meshes: THREE.Mesh[] = [];
  private readonly bodyMat = new THREE.MeshStandardMaterial({ color: 0x2b2f36, roughness: 0.6 });
  private readonly noseMat = new THREE.MeshStandardMaterial({
    color: 0xff2f4d,
    emissive: 0xff1d3c,
    emissiveIntensity: 1.6,
    roughness: 0.4,
  });
  private readonly trailMat = new THREE.MeshBasicMaterial({
    color: 0xffb066,
    transparent: true,
    opacity: 0.6,
    depthWrite: false,
  });

  constructor(scene: THREE.Scene, cap = 6) {
    for (let i = 0; i < cap; i++) {
      const holder = new THREE.Group();
      const body = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.16, 0.5), this.bodyMat);
      const nose = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.2, 0.16), this.noseMat);
      nose.position.z = -0.3;
      const trail = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.7), this.trailMat);
      trail.position.z = 0.52;
      holder.add(body, nose, trail);
      holder.visible = false;
      this.group.add(holder);
      this.meshes.push(holder as unknown as THREE.Mesh);
    }
    scene.add(this.group);
  }

  sync(projectiles: readonly Projectile[]): void {
    for (let i = 0; i < this.meshes.length; i++) {
      const holder = this.meshes[i];
      const rocket = projectiles[i];
      if (!holder) continue;
      holder.visible = Boolean(rocket);
      if (!rocket) continue;
      holder.position.set(rocket.pos.x, rocket.pos.y, rocket.pos.z);
      holder.lookAt(rocket.pos.x + rocket.vel.x, rocket.pos.y + rocket.vel.y, rocket.pos.z + rocket.vel.z);
    }
  }
}
