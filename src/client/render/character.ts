import * as THREE from 'three';
import type { Arena } from '../../shared/arena';
import type { PlayerState, Vec3 } from '../../shared/types';
import { WEAPONS } from '../../shared/weapons';
import { clamp } from '../../shared/math';
import { createWeaponModel } from './weaponModels';
import { bodyTexture } from './textures';
import { BurialSequence } from './burialSequence';
import { Ragdoll } from './ragdoll';
import { pitState } from '../../shared/burial';

const UP = new THREE.Vector3(0, 1, 0);

export interface TeamPalette {
  base: string;
  dark: string;
  light: string;
  accent: number;
  visor: number;
}

/** Team 0 is the neon red you play; team 1 is an original cyan scheme. */
export const PALETTES: Record<number, TeamPalette> = {
  0: { base: '#e62241', dark: '#8f1020', light: '#ff5a72', accent: 0xff3355, visor: 0x141018 },
  1: { base: '#12b4cd', dark: '#086171', light: '#46def0', accent: 0x2fe3ff, visor: 0x101418 },
};

export function paletteForTeam(team: number): TeamPalette {
  return PALETTES[team] ?? PALETTES[0];
}

const HIP_Y = 0.74;
const SHOULDER_Y = 1.3;
const HEAD_Y = 1.63;

/** Shoulder angles for each lobby pose, in radians, on the arm pivots. */
const POSE_POSES: Record<string, { armL: readonly [number, number, number]; armR: readonly [number, number, number] }> = {
  ready: { armL: [0.1, 0, 0.1], armR: [0.1, 0, -0.1] },
  // Arms folded: both come forward and meet across the chest, right over left.
  crossed: { armL: [1.38, 0, 0.34], armR: [1.26, 0, -0.48] },
  // The right hand comes up to the brow, the left stays down.
  salute: { armL: [0.1, 0, 0.1], armR: [2.35, 0, -0.45] },
  // Both arms out and up: a bodybuilder's flex.
  flex: { armL: [0.25, 0, -1.5], armR: [0.25, 0, 1.5] },
};

/**
 * Procedural voxel character: oversized head, boxy torso, neon team accents.
 * The view is driven entirely by authoritative PlayerState, so every client
 * animates the same pose from the same numbers.
 */
export class CharacterView {
  readonly root = new THREE.Group();
  private readonly body = new THREE.Group();
  private readonly ragdoll = new Ragdoll();
  private burial: BurialSequence | null = null;
  private wasAlive = true;
  private readonly tmpVec = new THREE.Vector3();
  private readonly legL = new THREE.Group();
  private readonly legR = new THREE.Group();
  private readonly armL = new THREE.Group();
  private readonly armR = new THREE.Group();
  private readonly head = new THREE.Group();
  private readonly hand = new THREE.Group();
  private readonly materials: THREE.Material[] = [];
  private readonly skin: THREE.MeshStandardMaterial;
  private readonly chipMat: THREE.MeshStandardMaterial;
  /** Cosmetic voxel damage: a notch is left behind for every hit taken. */
  private readonly marks: THREE.Mesh[] = [];
  private hitFlash = 0;
  private weapon: THREE.Group | null = null;
  private weaponId = '';
  private phase = 0;
  private recoil = 0;
  /** Which lobby pose the free arms settle into when the body stands still. */
  private pose = 'ready';
  /** Seconds on its feet without moving or firing; gates the duel stance. */
  private idleFor = 0;
  /** Seconds spent fallen; drives the grave plot and the body sinking under. */
  private deadFor = 0;

  constructor(
    private readonly scene: THREE.Scene,
    private readonly palette: TeamPalette,
    private readonly arena?: Arena,
    /** A lobby ghost: translucent, unarmed and never casting a shadow. */
    private readonly ghost = false,
    /** A lobby body: no weapon, free arms for the walk and for poses. */
    private readonly lobby = false,
  ) {
    const skin = new THREE.MeshStandardMaterial({
      map: bodyTexture(palette.base, palette.dark, palette.light),
      emissive: palette.accent,
      emissiveIntensity: 0.14,
      roughness: 0.72,
      metalness: 0.08,
    });
    this.skin = skin;
    this.chipMat = new THREE.MeshStandardMaterial({ color: palette.dark, roughness: 0.9 });
    this.materials.push(this.chipMat);
    const darkSkin = new THREE.MeshStandardMaterial({ color: palette.dark, roughness: 0.82 });
    const accent = new THREE.MeshStandardMaterial({
      color: palette.accent,
      emissive: palette.accent,
      emissiveIntensity: 1.3,
      roughness: 0.4,
    });
    const visorMat = new THREE.MeshStandardMaterial({ color: palette.visor, roughness: 0.3, metalness: 0.55 });
    this.materials.push(skin, darkSkin, accent, visorMat);

    const part = (w: number, h: number, d: number, mat: THREE.Material, y: number, x = 0, z = 0): THREE.Mesh => {
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
      mesh.position.set(x, y, z);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      return mesh;
    };

    // Legs pivot at the hip, with a dark boot at the bottom.
    this.legL.position.set(-0.17, HIP_Y, 0);
    this.legL.add(part(0.26, 0.7, 0.3, skin, -0.35));
    this.legL.add(part(0.28, 0.14, 0.4, darkSkin, -0.66, 0, -0.05));
    this.legR.position.set(0.17, HIP_Y, 0);
    this.legR.add(part(0.26, 0.7, 0.3, skin, -0.35));
    this.legR.add(part(0.28, 0.14, 0.4, darkSkin, -0.66, 0, -0.05));
    this.body.add(this.legL, this.legR);

    // Belt, torso, chest stripe and a lit backpack you can see from behind.
    this.body.add(part(0.64, 0.2, 0.4, darkSkin, 0.8));
    this.body.add(part(0.72, 0.62, 0.44, skin, 1.08));
    this.body.add(part(0.07, 0.46, 0.03, accent, 1.06, 0, -0.23));
    this.body.add(part(0.44, 0.36, 0.15, darkSkin, 1.06, 0, 0.3));
    this.body.add(part(0.28, 0.05, 0.03, accent, 1.12, 0, 0.385));
    this.body.add(part(0.18, 0.05, 0.03, accent, 1.01, 0, 0.385));

    // Shoulder plates stay with the torso so the arm swing reads underneath.
    this.body.add(part(0.26, 0.14, 0.32, darkSkin, 1.38, -0.45));
    this.body.add(part(0.26, 0.14, 0.32, darkSkin, 1.38, 0.45));

    // Arms pivot at the shoulder, gloves at the wrist.
    this.armL.position.set(-0.45, SHOULDER_Y, 0);
    this.armL.add(part(0.22, 0.6, 0.24, skin, -0.3));
    this.armL.add(part(0.24, 0.16, 0.26, darkSkin, -0.62));
    this.armR.position.set(0.45, SHOULDER_Y, 0);
    this.armR.add(part(0.22, 0.6, 0.24, skin, -0.3));
    this.armR.add(part(0.24, 0.16, 0.26, darkSkin, -0.62));
    this.body.add(this.armL, this.armR);

    // Oversized head: visor, brow light, cheek vents.
    this.head.position.set(0, HEAD_Y, 0);
    this.head.add(part(0.58, 0.58, 0.58, skin, 0));
    this.head.add(part(0.48, 0.15, 0.06, visorMat, 0.05, 0, -0.3));
    this.head.add(part(0.52, 0.045, 0.05, accent, 0.19, 0, -0.29));
    this.head.add(part(0.06, 0.2, 0.06, accent, 0.02, -0.3, -0.18));
    this.head.add(part(0.06, 0.2, 0.06, accent, 0.02, 0.3, -0.18));
    this.head.add(part(0.3, 0.08, 0.06, darkSkin, -0.2, 0, -0.29));
    this.body.add(this.head);

    this.hand.position.set(0.4, 1.31, -0.5);
    this.body.add(this.hand);

    this.root.add(this.body);

    if (ghost) {
      for (const mat of this.materials) {
        mat.transparent = true;
        mat.opacity = 0.34;
        mat.depthWrite = false;
      }
      this.root.traverse((child) => {
        child.castShadow = false;
      });
    }
  }

  setWeapon(id: string): void {
    // Weapon materials are shared module-wide, so a ghost simply stays unarmed.
    if (this.ghost || this.lobby || id === this.weaponId) return;
    this.weaponId = id;
    if (this.weapon) {
      this.hand.remove(this.weapon);
      disposeTree(this.weapon);
      this.weapon = null;
    }
    this.weapon = createWeaponModel(id);
    this.weapon.scale.setScalar(1.25);
    this.weapon.rotation.y = -0.06;
    this.hand.add(this.weapon);
  }

  /** Visual kick for a shot; purely cosmetic, never read by the simulation. */
  kick(amount = 0.7): void {
    this.recoil = Math.min(1.4, this.recoil + amount);
  }

  /** Which pose the lobby body holds while it stands still. */
  setPose(id: string): void {
    this.pose = id;
  }

  /**
   * Lobby arms are free of a gun: they swing with the stride while the body
   * walks the hub and ease into the equipped pose once it stops. Match bodies
   * never come through here, so the aim pose above stays exactly as it was.
   */
  private animateLobby(dt: number, speed: number, moving: boolean): void {
    if (moving) {
      const swing = Math.sin(this.phase) * Math.min(0.85, 0.24 + speed * 0.06);
      this.armL.rotation.set(-swing + 0.12, 0, 0.14);
      this.armR.rotation.set(swing + 0.12, 0, -0.14);
      return;
    }
    const target = POSE_POSES[this.pose] ?? POSE_POSES.ready;
    if (!target) return;
    const k = Math.min(1, dt * 7);
    const ease = (node: THREE.Group, angles: readonly [number, number, number]): void => {
      node.rotation.x += (angles[0] - node.rotation.x) * k;
      node.rotation.y += (angles[1] - node.rotation.y) * k;
      node.rotation.z += (angles[2] - node.rotation.z) * k;
    };
    ease(this.armL, target.armL);
    ease(this.armR, target.armR);
  }

  update(p: PlayerState, dt: number): void {
    if (!p.alive) {
      this.updateDeath(p, dt);
      return;
    }
    if (!this.wasAlive) this.revive(p);

    this.root.position.set(p.pos.x, p.pos.y, p.pos.z);
    this.root.quaternion.setFromAxisAngle(UP, p.yaw);

    const activeId = p.loadout[p.activeSlot] ?? 'rifle';
    this.setWeapon(activeId);
    const def = WEAPONS[activeId];
    const kind = def ? def.slotKind : 'gun';
    const holdingGun = kind === 'gun';

    this.recoil = Math.max(0, this.recoil - dt * 7);
    if (this.hitFlash > 0) {
      this.hitFlash = Math.max(0, this.hitFlash - dt);
      this.skin.emissiveIntensity = 0.14 + this.hitFlash * 7;
    }

    const speed = Math.hypot(p.vel.x, p.vel.z);
    const moving = speed > 0.6 && p.onGround && !p.sliding;
    this.phase += dt * (moving ? 3.2 + speed * 1.25 : 1.4);
    // Standing still is the only time a stance can read in a duel: the gun goes
    // down for a beat and the equipped pose shows, for everyone watching.
    if (moving || !p.onGround || p.sliding || this.recoil > 0.3) this.idleFor = 0;
    else this.idleFor += dt;

    const lean = p.sliding ? 0.24 : p.onGround ? Math.min(0.15, speed * 0.014) : 0.04;
    const bob = moving ? Math.abs(Math.sin(this.phase)) * 0.035 : Math.sin(this.phase) * 0.012;

    this.body.rotation.x = -lean;
    this.body.position.y = (p.sliding ? -0.22 : 0) + bob;
    this.head.rotation.x = clamp(p.pitch * 0.7, -0.55, 0.55);

    if (p.sliding) {
      this.legL.rotation.x = 1.25;
      this.legR.rotation.x = 0.95;
    } else if (!p.onGround) {
      this.legL.rotation.x = -0.45;
      this.legR.rotation.x = 0.32;
    } else if (speed > 0.6) {
      const swing = Math.sin(this.phase) * Math.min(0.95, 0.32 + speed * 0.065);
      this.legL.rotation.x = swing;
      this.legR.rotation.x = -swing;
    } else {
      this.legL.rotation.x *= 0.82;
      this.legR.rotation.x *= 0.82;
    }

    const bobArm = moving ? Math.sin(this.phase * 2) * 0.035 : 0;

    const stance = this.lobby || (this.idleFor > 1.2 && this.pose !== 'ready');
    if (stance) {
      this.animateLobby(dt, speed, moving);
    } else if (holdingGun) {
      this.armR.rotation.set(1.08 + bobArm - this.recoil * 0.24, 0.08, -0.32);
      this.armL.rotation.set(1.0 + bobArm, -0.14, 0.6);
    } else if (kind === 'melee') {
      this.armR.rotation.set(0.72 + this.recoil * 0.85, 0, -0.3);
      this.armL.rotation.set(0.35, 0, 0.18);
    } else {
      this.armR.rotation.set(0.95 + bobArm, 0, -0.34);
      this.armL.rotation.set(0.6, 0, 0.3);
    }

    // Weapon sits in the right hand for every slot, not just guns.
    this.hand.visible = !this.lobby && !stance;
    this.hand.position.set(
      holdingGun ? 0.48 : kind === 'melee' ? 0.42 : 0.32,
      holdingGun ? 1.3 : kind === 'melee' ? 1.36 : 1.22,
      (holdingGun ? -0.54 : kind === 'melee' ? -0.4 : -0.38) + this.recoil * 0.07,
    );
    this.hand.rotation.x = -this.recoil * 0.16;
    if (this.weapon) {
      this.weapon.rotation.set(kind === 'melee' ? 0.5 : 0, 0, 0);
    }
  }

  /** Seconds since death, on the same clock the burial animation runs. */
  get burialTime(): number {
    return this.wasAlive ? 0 : this.deadFor;
  }

  /**
   * A hit leaves a notch: a fist-sized block embedded where the round landed,
   * plus a brief emissive flare. Cartoon damage, no gore, and it stays on the
   * body until the next round resets it.
   */
  hitVoxel(at: Vec3): void {
    this.hitFlash = 0.2;
    const local = this.root.worldToLocal(new THREE.Vector3(at.x, at.y, at.z));
    const size = 0.075 + Math.random() * 0.06;
    const geo = new THREE.BoxGeometry(size, size, size);
    const mark = new THREE.Mesh(geo, this.chipMat);
    // Pull it toward the torso axis so it sits in the armour, not beside it.
    mark.position.set(local.x * 0.92, 1.0 + (local.y - 1.0) * 0.92, local.z * 0.92);
    mark.rotation.set(Math.random() * 3, Math.random() * 3, Math.random() * 3);
    mark.castShadow = false;
    this.body.add(mark);
    this.marks.push(mark);
    while (this.marks.length > 22) {
      const oldest = this.marks.shift();
      if (!oldest) break;
      this.body.remove(oldest);
      oldest.geometry.dispose();
    }
  }

  private clearMarks(): void {
    for (const mark of this.marks) {
      this.body.remove(mark);
      mark.geometry.dispose();
    }
    this.marks.length = 0;
    this.hitFlash = 0;
    this.skin.emissiveIntensity = 0.14;
  }

  private revive(p: PlayerState): void {
    this.clearMarks();
    this.wasAlive = true;
    this.deadFor = 0;
    this.burial?.dispose(this.scene);
    this.burial = null;
    this.body.rotation.set(0, 0, 0);
    this.body.position.set(0, 0, 0);
    this.head.rotation.set(clamp(p.pitch * 0.7, -0.55, 0.55), 0, 0);
    this.root.visible = true;
  }

  /**
   * Death is simulated, not a clip: the ragdoll owns the root transform and the
   * limbs, and the grave is a separate physical object dug beside the body.
   */
  private updateDeath(p: PlayerState, dt: number): void {
    if (this.wasAlive) {
      this.wasAlive = false;
      this.deadFor = 0;
      this.ragdoll.launch(p.pos, p.yaw, p.vel);
      this.burial?.dispose(this.scene);
      this.burial = new BurialSequence(
        this.scene,
        this.palette,
        new THREE.Vector3(p.pos.x, p.pos.y, p.pos.z),
        p.yaw,
        this.arena,
      );
    }
    this.deadFor += dt;
    const state = pitState(this.deadFor);
    const r = this.ragdoll;
    // The shovel steers the body over the lip and lets go at the centre of the
    // hole. A flat acceleration pushed the corpse past the grave and left it
    // skittering on the rim for the rest of the beat.
    let shove: { x: number; y: number; z: number } | null = null;
    if (state.push > 0 && this.burial) {
      const dx = this.burial.pit.x - r.pos.x;
      const dz = this.burial.pit.z - r.pos.z;
      const gap = Math.hypot(dx, dz);
      if (gap > 0.06) {
        const want = Math.min(3.2, gap * 3);
        shove = {
          x: ((dx / gap) * want - r.vel.x) * 10,
          y: 0,
          z: ((dz / gap) * want - r.vel.z) * 10,
        };
      }
    }
    r.update(dt, this.burial ? this.burial.supportAt : () => p.pos.y, shove);

    this.root.quaternion.copy(r.quat);
    const off = r.rootOffset(this.tmpVec);
    this.root.position.set(r.pos.x - off.x, r.pos.y - off.y, r.pos.z - off.z);
    this.body.rotation.set(0, 0, 0);
    this.body.position.set(0, 0, 0);
    this.armL.rotation.set(r.armL.x, 0, r.armL.z);
    this.armR.rotation.set(r.armR.x, 0, r.armR.z);
    this.legL.rotation.set(r.legL.x, 0, r.legL.z);
    this.legR.rotation.set(r.legR.x, 0, r.legR.z);
    this.head.rotation.set(0.25, 0, 0.12);
    this.hand.visible = false;
    // The refill buries the body; no point drawing it under the dirt.
    this.root.visible = this.deadFor < 5.6;
    this.burial?.update(dt, this.deadFor, r.pos);
  }

  dispose(): void {
    this.burial?.dispose(this.scene);
    this.burial = null;
    disposeTree(this.root);
    for (const mat of this.materials) mat.dispose();
  }
}

/**
 * Disposes geometry only: weapon materials are shared module-wide, so freeing
 * them with one character would break every other character.
 */
function disposeTree(root: THREE.Object3D): void {
  root.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (mesh.geometry) mesh.geometry.dispose();
  });
}
