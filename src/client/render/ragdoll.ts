import * as THREE from 'three';
import type { Vec3 } from '../../shared/types';

/**
 * Blocky ragdoll: a falling body, not a clip.
 *
 * Orientation is a topple, not a free tumble: `tilt` is the angle the body has
 * fallen away from standing (0 = upright, pi/2 = flat) and it is driven by the
 * same inverted-pendulum torque gravity gives a real falling body - slow while
 * nearly upright, fast once it is going - so it accelerates into the ground the
 * way a person does. It cannot roll past flat, which is what stops a ragdoll
 * from standing back up. `roll` adds the sideways sag of a body that landed
 * crooked, and the limbs are underdamped springs that take kicks from impacts.
 *
 * Everything is a handful of floats per corpse: no solver, no broadphase, cheap
 * with several deaths at once.
 */

const GRAVITY = 22;
const TORSO_RADIUS = 0.34;
/** Half the torso along its own up axis; 0.6 + the radius is a 1.9 m body. */
const TORSO_HALF = 0.6;
/** Height of the torso centre above the model's feet, standing. */
export const TORSO_Y = 0.95;
const FLAT = Math.PI / 2;

interface Limb {
  x: number;
  z: number;
  vx: number;
  vz: number;
}

export interface RagdollGround {
  /** Height of the walkable surface under a world point. */
  (x: number, z: number): number;
}

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

export class Ragdoll {
  readonly pos = new THREE.Vector3();
  readonly vel = new THREE.Vector3();
  readonly quat = new THREE.Quaternion();
  readonly armL: Limb = { x: 0, z: 0.2, vx: 0, vz: 0 };
  readonly armR: Limb = { x: 0, z: -0.2, vx: 0, vz: 0 };
  readonly legL: Limb = { x: 0, z: 0, vx: 0, vz: 0 };
  readonly legR: Limb = { x: 0, z: 0, vx: 0, vz: 0 };

  private yaw = 0;
  private tilt = 0;
  private tiltVel = 0;
  private roll = 0;
  private rollVel = 0;
  private grounded = false;
  private bounced = false;

  private readonly qYaw = new THREE.Quaternion();
  private readonly qTilt = new THREE.Quaternion();
  private readonly qRoll = new THREE.Quaternion();
  private readonly axisX = new THREE.Vector3(1, 0, 0);
  private readonly axisZ = new THREE.Vector3(0, 0, 1);

  /** Throw the body: keep its momentum, then let gravity take the topple. */
  launch(pos: Vec3, yaw: number, vel: Vec3): void {
    this.pos.set(pos.x, pos.y + TORSO_Y, pos.z);
    this.vel.set(vel.x * 0.8, Math.min(0, vel.y) - 0.5, vel.z * 0.8);
    this.yaw = yaw;
    this.tilt = 0.1;
    this.tiltVel = 1.1 + Math.min(4, Math.hypot(vel.x, vel.z)) * 0.2;
    this.roll = 0;
    this.rollVel = 0.6;
    this.grounded = false;
    this.bounced = false;
    this.armL.x = -1.4;
    this.armR.x = -1.1;
    this.armL.vz = 2.6;
    this.armR.vz = -2.3;
    this.legL.x = 0.2;
    this.legR.x = -0.15;
    this.updateQuat();
  }

  /**
   * @param shove horizontal acceleration from the shovel, in m/s^2.
   */
  update(dt: number, ground: RagdollGround, shove: Vec3 | null): void {
    const step = Math.min(dt, 1 / 30);
    this.vel.y -= GRAVITY * step;
    if (shove) {
      this.vel.x += shove.x * step;
      this.vel.z += shove.z * step;
    }
    this.pos.addScaledVector(this.vel, step);

    // Inverted pendulum: barely any torque near upright, a lot once it has
    // committed, which is why a falling body speeds up instead of rotating
    // smoothly.
    if (this.tilt < FLAT) {
      this.tiltVel += (1.6 + 11 * Math.sin(this.tilt)) * step;
      this.tilt += this.tiltVel * step;
      if (this.tilt > FLAT) {
        this.tilt = FLAT;
        this.tiltVel = 0;
      }
    }
    this.roll = clamp(this.roll + this.rollVel * step, -0.55, 0.55);
    this.rollVel *= 1 - 4.5 * step;
    this.updateQuat();

    // Capsule contact: a falling body is taller than a lying one, so its centre
    // drops as it tips over. That is the whole "sinks into rest" read.
    const height = TORSO_HALF * Math.cos(this.tilt) + TORSO_RADIUS;
    const floor = ground(this.pos.x, this.pos.z) + height;
    if (this.pos.y <= floor) {
      const impact = -this.vel.y;
      this.pos.y = floor;
      if (impact > 2.4 && !this.bounced) {
        this.vel.y = impact * 0.18;
        this.bounced = true;
        this.kick(impact);
      } else {
        this.vel.y = 0;
      }
      if (!this.grounded) this.kick(Math.max(2.2, impact));
      this.grounded = true;
      const friction = 1 - Math.min(0.9, (this.tilt > FLAT - 0.2 ? 7 : 3.5) * step);
      this.vel.x *= friction;
      this.vel.z *= friction;
    } else {
      this.grounded = false;
    }

    this.updateLimbs(step);
  }

  private updateQuat(): void {
    this.qYaw.setFromAxisAngle(new THREE.Vector3(0, 1, 0), this.yaw);
    this.qTilt.setFromAxisAngle(this.axisX, this.tilt);
    this.qRoll.setFromAxisAngle(this.axisZ, this.roll);
    this.quat.copy(this.qYaw).multiply(this.qTilt).multiply(this.qRoll);
  }

  /** Impulse from a landing, shared by every limb. */
  private kick(force: number): void {
    const j = Math.min(6, force * 0.6);
    this.armL.vz += j;
    this.armR.vz -= j;
    this.armL.vx += j * 0.5;
    this.armR.vx += j * 0.4;
    this.legL.vx += j * 0.35;
    this.legR.vx -= j * 0.3;
  }

  /** Limbs are underdamped springs toward a sprawled pose, so they wobble. */
  private updateLimbs(dt: number): void {
    const settle = 1 - Math.min(0.5, dt * 6);
    const limp = (limb: Limb, restX: number, restZ: number, stiffness: number): void => {
      limb.vx += (restX - limb.x) * stiffness * dt;
      limb.vz += (restZ - limb.z) * stiffness * dt;
      limb.vx *= settle;
      limb.vz *= settle;
      limb.x += limb.vx * dt;
      limb.z += limb.vz * dt;
      limb.x = Math.max(-2.1, Math.min(1.4, limb.x));
      limb.z = Math.max(-1.2, Math.min(1.2, limb.z));
    };
    limp(this.armL, -1.45, 0.55, 26);
    limp(this.armR, -1.35, -0.5, 24);
    limp(this.legL, 0.12, 0.18, 34);
    limp(this.legR, -0.08, -0.16, 32);
  }

  /** World-space offset from the torso to the model's root. */
  rootOffset(out: THREE.Vector3): THREE.Vector3 {
    out.set(0, TORSO_Y, 0).applyQuaternion(this.quat);
    return out;
  }

  /** 1 when flat on the ground, 0 while still upright. */
  get fallen(): number {
    return this.tilt / FLAT;
  }
}
