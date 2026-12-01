import * as THREE from 'three';
import type { Arena } from '../../shared/arena';
import { VOX_BOUNDS, type Destruction } from '../../shared/destruction';
import type { Projectile, Vec3 } from '../../shared/types';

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
 * lives in fixed-size pools here, so a match of demolition never allocates.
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
              // Freshly cut soil, darker the deeper the fragment sits in the cell.
              diffuseColor.rgb = vec3(0.17, 0.12, 0.085);
            }
          }
        }`,
      );
  };
  material.needsUpdate = true;
}

/* --------------------------------------------------------------- debris */

interface Chunk {
  p: THREE.Vector3;
  v: THREE.Vector3;
  spin: THREE.Vector3;
  r: number;
  ttl: number;
  max: number;
}

const DEBRIS_CAP = 260;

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
  private color = new THREE.Color(0x7a5c3f);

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
      });
      this.mesh.setColorAt(i, this.color);
    }
    if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
    scene.add(this.mesh);
    this.hideAll();
  }

  /** Throw a burst of chunks out of a point. */
  burst(at: Vec3, count: number, tint = 0x7a5c3f, speed = 5): void {
    this.color.setHex(tint);
    let spawned = 0;
    for (let i = 0; i < DEBRIS_CAP && spawned < count; i++) {
      const chunk = this.chunks[i];
      if (!chunk || chunk.ttl > 0) continue;
      const angle = Math.random() * Math.PI * 2;
      const lift = 0.45 + Math.random() * 0.9;
      const mag = speed * (0.4 + Math.random() * 0.8);
      chunk.p.set(at.x + (Math.random() - 0.5) * 0.5, Math.max(0.15, at.y) + Math.random() * 0.4, at.z + (Math.random() - 0.5) * 0.5);
      chunk.v.set(Math.cos(angle) * mag, lift * mag, Math.sin(angle) * mag);
      chunk.spin.set(Math.random() * 8 - 4, Math.random() * 8 - 4, Math.random() * 8 - 4);
      chunk.r = 0.12 + Math.random() * 0.22;
      chunk.max = 1.1 + Math.random() * 1.1;
      chunk.ttl = chunk.max;
      this.mesh.setColorAt(i, this.color);
      spawned++;
    }
    if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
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

      // Land on whatever surface is under it - floor, a crate, the dais - but
      // only when crossing that surface downwards, so a chunk spawned inside a
      // crater never pops out of the top of a wall.
      if (chunk.v.y < 0 && arena) {
        for (const solid of arena.solids) {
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
      if (chunk.p.y < chunk.r) {
        chunk.p.y = chunk.r;
        chunk.v.y = Math.abs(chunk.v.y) * 0.32;
        chunk.v.x *= 0.7;
        chunk.v.z *= 0.7;
        chunk.spin.multiplyScalar(0.7);
      }
      const life = Math.max(0, chunk.ttl / chunk.max);
      this.euler.set(chunk.spin.x * chunk.ttl, chunk.spin.y * chunk.ttl, chunk.spin.z * chunk.ttl);
      this.quat.setFromEuler(this.euler);
      this.size.setScalar(chunk.r * (0.4 + 0.6 * Math.min(1, life * 3)));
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
