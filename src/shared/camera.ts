import type { Arena } from './arena';
import type { PlayerState, Vec3 } from './types';
import { forwardFromYawPitch } from './math';

/**
 * Camera placement for the moments when the player is not driving: the burial
 * hold after death and the third-person view of a teammate.
 *
 * Shared with the headless checks so "the camera is never inside a wall" is a
 * tested invariant rather than something the browser has to notice visually.
 */

/** Air kept between the lens and any solid, in metres. */
export const CAMERA_CLEARANCE = 0.3;
/**
 * A boom squeezed closer than this crops the body at the frame edge, so the
 * placement climbs to a wider shot instead of accepting it.
 */
export const MIN_STANDOFF = 2.2;
/** Boom fraction the burial push-in ends at, so the hold tightens without a cut. */
export const BURIAL_PUSH_IN = 0.86;
/** How far along the fallen body the burial shot looks, measured from the feet. */
const BODY_CENTRE = 0.85;
/**
 * The grave is dug to the corpse's local +X (see burialSequence.ts), so the
 * burial camera has to stand on the -X side: from anywhere else the hole ends
 * up under the lens and the shovel works behind the camera.
 */
const GRAVE_SIDE = -Math.PI / 2;
/** Nudge the look point toward the grave so body and hole share the frame. */
const GRAVE_FOCUS = 0.15;

export interface CameraShot {
  pos: Vec3;
  look: Vec3;
}

/** True when a point is inside a solid grown by `clearance`. */
export function cameraBlocked(arena: Arena, p: Vec3, clearance = CAMERA_CLEARANCE): boolean {
  for (const solid of arena.solids) {
    if (
      p.x > solid.min.x - clearance &&
      p.x < solid.max.x + clearance &&
      p.y > solid.min.y - clearance &&
      p.y < solid.max.y + clearance &&
      p.z > solid.min.z - clearance &&
      p.z < solid.max.z + clearance
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Walk the boom from the focus point out to the wanted spot and stop before the
 * first solid. Without this the death camera ends up inside a wall whenever
 * somebody dies near cover, and the screen fills with one flat unlit surface.
 */
export function clearBoom(
  arena: Arena,
  focus: Vec3,
  wanted: Vec3,
  clearance = CAMERA_CLEARANCE,
): { pos: Vec3; reach: number } {
  // Distance-based steps: a fixed sample count let a thin obstacle slip between
  // two samples, which the push-in then re-sampled at a finer spacing and hit.
  const length = Math.hypot(wanted.x - focus.x, wanted.y - focus.y, wanted.z - focus.z);
  const steps = Math.max(1, Math.ceil(length / 0.1));
  let reach = 0;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const p: Vec3 = {
      x: focus.x + (wanted.x - focus.x) * t,
      y: focus.y + (wanted.y - focus.y) * t,
      z: focus.z + (wanted.z - focus.z) * t,
    };
    if (cameraBlocked(arena, p, clearance)) break;
    reach = t;
  }
  return {
    pos: {
      x: focus.x + (wanted.x - focus.x) * reach,
      y: focus.y + (wanted.y - focus.y) * reach,
      z: focus.z + (wanted.z - focus.z) * reach,
    },
    reach,
  };
}

/** Horizontal distance to the closest other player, for framing decisions. */
function nearestPlayer(body: PlayerState, players: PlayerState[]): number {
  let nearest = Infinity;
  for (const p of players) {
    if (p.id === body.id) continue;
    nearest = Math.min(nearest, Math.hypot(p.pos.x - body.pos.x, p.pos.z - body.pos.z));
  }
  return nearest;
}

/**
 * Orbit a point from a chosen side, keeping the lens out of geometry. If the
 * low boom is squeezed it tries a shorter, higher one and keeps whichever ends
 * up furthest from the body.
 */
function orbit(
  arena: Arena,
  focus: Vec3,
  angle: number,
  radius: number,
  lift: number,
  clearance: number,
): CameraShot {
  const spot = (r: number, h: number): Vec3 => ({
    x: focus.x + Math.sin(angle) * r,
    y: focus.y + h,
    z: focus.z + Math.cos(angle) * r,
  });
  const boom = (r: number, h: number) => {
    const cleared = clearBoom(arena, focus, spot(r, h), clearance);
    return { ...cleared, dist: cleared.reach * Math.hypot(r, h) };
  };

  // Keep the low shot whenever it fits; only climb when a wall or crate
  // actually squeezes it, so a normal death still reads as a body on the floor.
  // The last resort is dead vertical: nothing can be between a point in free
  // space and the sky, so no corner can squeeze the lens into the subject.
  let best = boom(radius, lift);
  if (best.reach < 0.9 || best.dist < MIN_STANDOFF) {
    for (const [r, h] of [
      [radius * 0.55, lift + 1.2],
      [0, 3.4],
    ] as const) {
      const alt = boom(r, h);
      if (alt.dist > best.dist) best = alt;
    }
  }
  return { pos: best.pos, look: focus };
}

/**
 * The side to film a body from. Ten candidates around the corpse are scored by
 * how far the nearest other player is from the lens-to-body line, because the
 * killer is usually standing over the body and must not fill the shot. Sides
 * the wall would refuse are penalised, so the pick is one the boom can use.
 */
function burialAngle(
  arena: Arena,
  body: PlayerState,
  players: PlayerState[],
  focus: Vec3,
  radius: number,
  lift: number,
  clearance: number,
): number {
  const base = body.yaw + 0.4;
  const preferred = body.yaw + GRAVE_SIDE;
  let angle = base;
  let best = -Infinity;
  for (let i = 0; i < 10; i++) {
    const probe = base + (i / 10) * Math.PI * 2;
    const cx = focus.x + Math.sin(probe) * radius;
    const cz = focus.z + Math.cos(probe) * radius;
    const vx = cx - focus.x;
    const vz = cz - focus.z;
    let score = 0;
    for (const p of players) {
      if (p.id === body.id) continue;
      const along = ((p.pos.x - focus.x) * vx + (p.pos.z - focus.z) * vz) / (vx * vx + vz * vz);
      if (along <= 0.05) continue; // behind the body: part of the shot, not an occluder
      const hold = Math.min(1, Math.max(0, along));
      const dx = p.pos.x - (focus.x + vx * hold);
      const dz = p.pos.z - (focus.z + vz * hold);
      score += Math.min(Math.hypot(dx, dz), 2.5);
    }
    // Stay near the framing side unless something is really in the way.
    const off = Math.abs(((probe - preferred + Math.PI * 3) % (Math.PI * 2)) - Math.PI);
    score -= off * 1.7;
    // Score the side against the boom actually used, not a different height.
    const cleared = clearBoom(arena, focus, { x: cx, y: focus.y + lift, z: cz }, clearance);
    if (cleared.reach < 0.85) score -= 5;
    if (score > best) {
      best = score;
      angle = probe;
    }
  }
  return angle;
}

/**
 * One fixed shot of a fallen body. Callers compute this once when the death
 * starts and hold it: the side and framing must not move while the burial beat
 * plays, even if the killer circles the body.
 *
 * The corpse topples forward from its feet, so the look point is the middle of
 * the body rather than the spot it died standing on.
 */
export function burialShot(
  arena: Arena,
  body: PlayerState,
  players: PlayerState[],
  clearance = CAMERA_CLEARANCE,
): CameraShot {
  const forward = forwardFromYawPitch(body.yaw, 0);
  let focus: Vec3 = {
    x: body.pos.x + forward.x * BODY_CENTRE,
    y: body.pos.y + 0.35,
    z: body.pos.z + forward.z * BODY_CENTRE,
  };
  // Dying against a wall can push the look point into it; fall back to the feet
  // so the shot is aimed at a point in free space.
  if (cameraBlocked(arena, focus, clearance)) {
    focus = { x: body.pos.x, y: body.pos.y + 0.55, z: body.pos.z };
  }
  // Dying half inside low cover still leaves the aim buried; climb until the
  // look point is clear, otherwise every boom from it starts blocked.
  let climb = 0;
  while (climb < 3.4 && cameraBlocked(arena, focus, clearance)) {
    climb += 0.2;
    focus = { x: focus.x, y: body.pos.y + 0.55 + climb, z: focus.z };
  }
  // Between corpse and grave, so the whole dig fits in frame - unless that
  // pushes the look point into a wall, in which case the body stays the aim.
  const shifted: Vec3 = {
    x: focus.x + Math.cos(body.yaw) * GRAVE_FOCUS,
    y: focus.y,
    z: focus.z - Math.sin(body.yaw) * GRAVE_FOCUS,
  };
  if (!cameraBlocked(arena, shifted, clearance)) focus = shifted;

  // Someone standing over the body blocks any eye-level shot, so climb.
  const over = nearestPlayer(body, players) < 2.5;
  const radius = over ? 2.2 : 3.25;
  const lift = over ? 3.1 : 1.85;
  const angle = burialAngle(arena, body, players, focus, radius, lift, clearance);
  return orbit(arena, focus, angle, radius, lift, clearance);
}

/**
 * The second half of the burial move: a short push in and up from the opening
 * shot, cleared at death time like the opening shot so the hold never has to
 * re-solve geometry. BURIAL_PUSH_IN of the boom keeps the body inside the frame
 * even at the MIN_STANDOFF floor.
 *
 * It is a pure dolly along the opening boom: any sideways or vertical offset
 * takes the lens off the line that was cleared and can clip a crate corner.
 */
export function burialPushIn(
  arena: Arena,
  shot: CameraShot,
  clearance = CAMERA_CLEARANCE,
): CameraShot {
  const wanted: Vec3 = {
    x: shot.look.x + (shot.pos.x - shot.look.x) * BURIAL_PUSH_IN,
    y: shot.look.y + (shot.pos.y - shot.look.y) * BURIAL_PUSH_IN,
    z: shot.look.z + (shot.pos.z - shot.look.z) * BURIAL_PUSH_IN,
  };
  const cleared = clearBoom(arena, shot.look, wanted, clearance);
  return { pos: cleared.pos, look: shot.look };
}

/** Linear blend between two latched shots, for a move that cannot snap. */
export function mixShots(a: CameraShot, b: CameraShot, t: number): CameraShot {
  const k = Math.min(1, Math.max(0, t));
  const mix = (p: Vec3, q: Vec3): Vec3 => ({
    x: p.x + (q.x - p.x) * k,
    y: p.y + (q.y - p.y) * k,
    z: p.z + (q.z - p.z) * k,
  });
  return { pos: mix(a.pos, b.pos), look: mix(a.look, b.look) };
}

/**
 * Third person over the teammate's shoulder, looking where they are aiming.
 * The caller latches the angle per teammate so the side does not flip while
 * they move; the boom still re-clears every frame as they do.
 */
export function spectateAngle(target: PlayerState): number {
  return target.yaw + 0.3;
}

export function spectateShot(
  arena: Arena,
  target: PlayerState,
  angle: number,
  clearance = CAMERA_CLEARANCE,
): CameraShot {
  const forward = forwardFromYawPitch(target.yaw, 0);
  let focus: Vec3 = {
    x: target.pos.x + forward.x,
    y: target.pos.y + 1.25,
    z: target.pos.z + forward.z,
  };
  if (cameraBlocked(arena, focus, clearance)) {
    focus = { x: target.pos.x, y: target.pos.y + 1.2, z: target.pos.z };
  }
  return orbit(arena, focus, angle, 3.6, 1.5, clearance);
}
