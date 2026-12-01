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
  /** Running sideways is slower than running straight, backpedalling slower still. */
  strafeScale: 0.88,
  backScale: 0.62,
  /** Push along the heading you already have; reversing uses brakeAccel. */
  groundAccel: 60,
  brakeAccel: 100,
  airAccel: 26,
  friction: 12,
  gravity: 27,
  jumpVelocity: 8.4,
  terminalVelocity: 55,
  /** Burst ceiling, reached only from full sprint speed. */
  slideSpeed: 16.5,
  /** A slide needs most of a sprint behind it, not a walk-up. */
  slideMinSpeed: 8.16,
  /** How fast the slide bleeds speed, m/s per second. */
  slideDecel: 13,
  slideEndSpeed: 7.5,
  /** Share of the way toward the wish direction per second while sliding. */
  slideSteerRate: 7,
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

/**
 * Top ground speed for a heading. Forward gets the full walk or sprint speed,
 * a sidestep is slower and a backpedal slower still, so changing direction
 * costs pace instead of letting the body translate sideways at full tilt.
 */
function headingSpeed(
  dirX: number,
  dirZ: number,
  forward: { x: number; z: number },
  sprint: boolean,
): number {
  const base = sprint ? MOVE.sprintSpeed : MOVE.walkSpeed;
  const align = clamp(dirX * forward.x + dirZ * forward.z, -1, 1);
  const scale =
    align >= 0
      ? MOVE.strafeScale + (1 - MOVE.strafeScale) * align
      : MOVE.strafeScale + (MOVE.backScale - MOVE.strafeScale) * -align;
  return base * scale;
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
    // A wall blown open is a doorway. The cell tested is the one inside *this*
    // box at the contact face and at body height: a hole in the wall lets the
    // body through, floor craters do not switch off the walls, and an intact
    // section of the same wall still stops you. Only sideways motion passes, so
    // a crater is never a pit trap.
    if (axis !== 'y' && arena.destruction) {
      const probeY = Math.max(
        solid.min.y + 0.05,
        Math.min(p.pos.y + height * 0.5, solid.max.y - 0.05),
      );
      const edge = amount > 0 ? solid.min[axis] + 0.05 : solid.max[axis] - 0.05;
      const open =
        axis === 'x'
          ? arena.destruction.isOpen(edge, probeY, p.pos.z)
          : arena.destruction.isOpen(p.pos.x, probeY, edge);
      if (open) continue;
    }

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

  // A slide continues the run that set it up: it needs sprint-speed momentum,
  // it keeps the direction the player was already travelling, and its burst
  // scales with that speed. It is no longer a standing 180-degree redirect.
  if (
    input.slide &&
    p.onGround &&
    !p.sliding &&
    now >= p.slideReadyAt &&
    flatSpeed >= MOVE.slideMinSpeed
  ) {
    const runX = flatSpeed > 1e-4 ? p.vel.x / flatSpeed : aimForward.x;
    const runZ = flatSpeed > 1e-4 ? p.vel.z / flatSpeed : aimForward.z;
    const momentum = clamp(flatSpeed / MOVE.sprintSpeed, 0, 1);
    const entrySpeed = Math.max(MOVE.slideMinSpeed, MOVE.slideSpeed * momentum);

    p.sliding = true;
    p.slideEndsAt = now + MOVE.slideDuration;
    p.slideReadyAt = now + MOVE.slideDuration + MOVE.slideCooldown;
    p.vel.x = runX * entrySpeed;
    p.vel.z = runZ * entrySpeed;
    result.slideStarted = true;
  }

  const height = playerHeight(p);

  if (p.sliding) {
    // Bleed linearly from the speed the run handed the slide down to a fast
    // exit speed; the slide never speeds the player up past what they carried.
    const velLen = horizontalLength(p.vel);
    const speed = Math.max(MOVE.slideEndSpeed, velLen - MOVE.slideDecel * dt);
    if (velLen > 1e-4) {
      let dirX0 = p.vel.x / velLen;
      let dirZ0 = p.vel.z / velLen;

      // Light steering: the slide curves toward the wish direction instead of
      // snapping to it, so the run-up still decides where it ends up.
      if (wishLen > 0.3) {
        const blend = clamp(MOVE.slideSteerRate * dt, 0, 1);
        dirX0 += (dirX - dirX0) * blend;
        dirZ0 += (dirZ - dirZ0) * blend;
        const len = Math.hypot(dirX0, dirZ0);
        if (len > 1e-4) {
          dirX0 /= len;
          dirZ0 /= len;
        }
      }

      p.vel.x = dirX0 * speed;
      p.vel.z = dirZ0 * speed;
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
      const targetSpeed = headingSpeed(dirX, dirZ, aimForward, input.sprint);
      // Accelerating along the heading you already have is quick; reversing it
      // costs more, so a 180 plants and turns instead of snapping around.
      const along = p.vel.x * dirX + p.vel.z * dirZ;
      const accel = (along < 0 ? MOVE.brakeAccel : MOVE.groundAccel) * dt;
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
    const targetSpeed = headingSpeed(dirX, dirZ, aimForward, input.sprint);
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
