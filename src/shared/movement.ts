import type { Arena } from './arena';
import type { Aabb, InputFrame, PlayerState, Vec3 } from './types';
import { clamp, forwardFromYawPitch, horizontalLength } from './math';

/**
 * Movement tuning. These numbers are deliberately snappy: high ground
 * acceleration, hard friction, a short slide that clearly out-runs a sprint.
 */
export const MOVE = {
  radius: 0.32,
  standHeight: 1.9,
  slideHeight: 1.05,
  walkSpeed: 6.2,
  sprintSpeed: 9.6,
  groundAccel: 70,
  airAccel: 26,
  friction: 11,
  gravity: 27,
  jumpVelocity: 8.4,
  terminalVelocity: 55,
  slideSpeed: 16.5,
  slideEndSpeed: 7.5,
  slideDuration: 0.6,
  slideCooldown: 1.1,
  stepHeight: 0.55,
  regenDelay: 5,
  regenRate: 20,
} as const;

export interface MoveResult {
  jumped: boolean;
  slideStarted: boolean;
  slideEnded: boolean;
}

export function playerHeight(p: PlayerState): number {
  return p.sliding ? MOVE.slideHeight : MOVE.standHeight;
}

function approach(value: number, target: number, maxDelta: number): number {
  const delta = target - value;
  if (Math.abs(delta) <= maxDelta) return target;
  return value + Math.sign(delta) * maxDelta;
}

function overlaps(pos: Vec3, height: number, solid: Aabb): boolean {
  const r = MOVE.radius;
  return (
    pos.x + r > solid.min.x &&
    pos.x - r < solid.max.x &&
    pos.z + r > solid.min.z &&
    pos.z - r < solid.max.z &&
    pos.y + height > solid.min.y &&
    pos.y < solid.max.y
  );
}

/**
 * Axis-separated movement resolution with step-up assist. Feels forgiving on
 * stairs, never lets a player tunnel through a wall at these speeds.
 */
function moveAxis(
  p: PlayerState,
  arena: Arena,
  axis: 'x' | 'y' | 'z',
  amount: number,
  height: number,
): void {
  if (amount === 0) return;
  p.pos[axis] += amount;

  for (const solid of arena.solids) {
    if (!overlaps(p.pos, height, solid)) continue;

    if (axis === 'y') {
      if (amount > 0) {
        p.pos.y = solid.min.y - height;
      } else {
        p.pos.y = solid.max.y;
        p.onGround = true;
      }
      p.vel.y = 0;
      continue;
    }

    // Walk up small ledges (stairs) instead of being blocked by them.
    const stepUp = solid.max.y - p.pos.y;
    if (p.onGround && stepUp > 0 && stepUp <= MOVE.stepHeight) {
      const raised = { x: p.pos.x, y: solid.max.y + 0.001, z: p.pos.z };
      if (!overlaps(raised, height, solid)) {
        p.pos.y = raised.y;
        continue;
      }
    }

    if (amount > 0) {
      p.pos[axis] = solid.min[axis] - MOVE.radius - 0.001;
    } else {
      p.pos[axis] = solid.max[axis] + MOVE.radius + 0.001;
    }
    p.vel[axis] = 0;
  }
}

/**
 * Advance one player by one fixed tick. The client and (from milestone 2) the
 * server call exactly this function, so predicted and authoritative movement
 * cannot drift apart.
 */
export function stepMovement(
  p: PlayerState,
  input: InputFrame,
  arena: Arena,
  dt: number,
  now: number,
): MoveResult {
  const result: MoveResult = { jumped: false, slideStarted: false, slideEnded: false };
  if (!p.alive) {
    p.vel.x = 0;
    p.vel.y = 0;
    p.vel.z = 0;
    return result;
  }

  p.yaw = input.yaw;
  p.pitch = clamp(input.pitch, -1.35, 1.35);

  if (p.sliding && (now >= p.slideEndsAt || !p.onGround)) {
    p.sliding = false;
    result.slideEnded = true;
  }

  const aimForward = forwardFromYawPitch(p.yaw, 0);
  const right = { x: Math.cos(p.yaw), y: 0, z: -Math.sin(p.yaw) };
  let wishX = aimForward.x * input.forward + right.x * input.right;
  let wishZ = aimForward.z * input.forward + right.z * input.right;
  const wishLen = Math.hypot(wishX, wishZ);
  let dirX = 0;
  let dirZ = 0;
  if (wishLen > 1e-6) {
    dirX = wishX / wishLen;
    dirZ = wishZ / wishLen;
  }
  const wishMag = Math.min(wishLen, 1);
  wishX = dirX * wishMag;
  wishZ = dirZ * wishMag;

  const flatSpeed = horizontalLength(p.vel);

  if (input.slide && p.onGround && !p.sliding && now >= p.slideReadyAt && flatSpeed > 2.5) {
    p.sliding = true;
    p.slideEndsAt = now + MOVE.slideDuration;
    p.slideReadyAt = now + MOVE.slideDuration + MOVE.slideCooldown;
    const startX = wishLen > 0.3 ? dirX : aimForward.x;
    const startZ = wishLen > 0.3 ? dirZ : aimForward.z;
    p.vel.x = startX * MOVE.slideSpeed;
    p.vel.z = startZ * MOVE.slideSpeed;
    result.slideStarted = true;
  }

  const height = playerHeight(p);

  if (p.sliding) {
    // Decay from burst speed to a fast exit speed across the slide.
    const remaining = clamp((p.slideEndsAt - now) / MOVE.slideDuration, 0, 1);
    const speed = MOVE.slideEndSpeed + (MOVE.slideSpeed - MOVE.slideEndSpeed) * remaining;
    const velLen = horizontalLength(p.vel);
    if (velLen > 1e-4) {
      p.vel.x = (p.vel.x / velLen) * speed;
      p.vel.z = (p.vel.z / velLen) * speed;
    }
    if (input.jump) {
      p.sliding = false;
      p.onGround = false;
      p.vel.y = MOVE.jumpVelocity;
      result.jumped = true;
      result.slideEnded = true;
    }
  } else if (p.onGround) {
    if (wishMag > 0.01) {
      const targetSpeed = input.sprint ? MOVE.sprintSpeed : MOVE.walkSpeed;
      const accel = MOVE.groundAccel * dt;
      p.vel.x = approach(p.vel.x, wishX * targetSpeed, accel);
      p.vel.z = approach(p.vel.z, wishZ * targetSpeed, accel);
    } else {
      const drop = MOVE.friction * dt;
      const speed = horizontalLength(p.vel);
      const next = Math.max(0, speed - drop);
      if (speed > 1e-4) {
        p.vel.x = (p.vel.x / speed) * next;
        p.vel.z = (p.vel.z / speed) * next;
      }
    }

    if (input.jump) {
      p.vel.y = MOVE.jumpVelocity;
      p.onGround = false;
      result.jumped = true;
    }
  } else {
    // Limited air control, no speed gain above the sprint cap.
    const accel = MOVE.airAccel * dt;
    const targetSpeed = input.sprint ? MOVE.sprintSpeed : MOVE.walkSpeed;
    p.vel.x = approach(p.vel.x, wishX * targetSpeed, accel);
    p.vel.z = approach(p.vel.z, wishZ * targetSpeed, accel);
    const cap = Math.max(flatSpeed, MOVE.sprintSpeed);
    const speed = horizontalLength(p.vel);
    if (speed > cap) {
      p.vel.x = (p.vel.x / speed) * cap;
      p.vel.z = (p.vel.z / speed) * cap;
    }
  }

  p.vel.y = Math.max(p.vel.y - MOVE.gravity * dt, -MOVE.terminalVelocity);

  p.onGround = false;
  moveAxis(p, arena, 'x', p.vel.x * dt, height);
  moveAxis(p, arena, 'z', p.vel.z * dt, height);
  moveAxis(p, arena, 'y', p.vel.y * dt, height);

  if (p.pos.y < -2) {
    // Out-of-world safety net; the server treats this as a kill plane later.
    p.pos.y = 0;
    p.vel.y = 0;
    p.onGround = true;
  }

  return result;
}
