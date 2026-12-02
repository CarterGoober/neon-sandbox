import type { Arena } from './arena';
import { VOX } from './destruction';
import type { Destruction } from './destruction';
import type { Aabb, GunDef, HitZone, MeleeDef, PlayerState, Vec3, WeaponDef } from './types';
import { clamp, cross, dot, normalize, rightFromYaw, sub, yawPitchTo } from './math';
import { forwardFromYawPitch } from './math';

export interface HurtBox {
  zone: HitZone;
  box: Aabb;
}

/** Third-person rig. Shared so the renderer, aim ray and server agree exactly. */
export const CAMERA = {
  shoulder: 0.8,
  lift: 0.5,
  back: 3.35,
  eyeStand: 1.62,
  eyeSlide: 0.95,
  /** Keeps the pulled-in camera just off the surface it collided with. */
  wallPadding: 0.14,
} as const;

/**
 * Aiming down the sights. The lens moves into the head, so the first-person
 * view and the round are the same line, and shouldering the gun steadies it.
 */
export const SCOPE = {
  /** Cone multiplier while aimed: roughly a third of the hip-fire spread. */
  spread: 0.35,
} as const;

/**
 * Whether the raised sights actually zoom and steady the shot. Only guns have
 * a lens and a cone to tighten: a cleaver or a patch kit still comes up to the
 * eye, but right mouse buys it nothing but the first-person view.
 */
export function aimsDownSights(def: WeaponDef | undefined): boolean {
  return def?.slotKind === 'gun';
}

/** Cone for the next shot, in degrees. */
export function spreadDegFor(spreadDeg: number, scoped: boolean): number {
  return scoped ? spreadDeg * SCOPE.spread : spreadDeg;
}

/**
 * Angles that put the crosshair (the camera ray, not the eye ray) on a point.
 * Used by bots and by any aim assist: iterating converges because the camera
 * offset rotates with yaw.
 */
export function aimAnglesAt(p: PlayerState, point: Vec3, arena?: Arena): { yaw: number; pitch: number } {
  let yaw = p.yaw;
  let pitch = p.pitch;
  for (let i = 0; i < 3; i++) {
    const probe: PlayerState = { ...p, yaw, pitch };
    const pose = cameraPose(probe, arena);
    const want = yawPitchTo(pose.origin, point);
    yaw = want.yaw;
    pitch = want.pitch;
  }
  return { yaw, pitch };
}

export function eyeHeight(p: PlayerState): number {
  return p.sliding ? CAMERA.eyeSlide : CAMERA.eyeStand;
}

export function eyePosition(p: PlayerState): Vec3 {
  return { x: p.pos.x, y: p.pos.y + eyeHeight(p), z: p.pos.z };
}

/**
 * The single source of truth for aiming: bullets leave from the camera along
 * its forward axis, so the crosshair is exactly where shots go, and the server
 * can rebuild the identical ray from the player's state alone.
 *
 * When the arena is supplied the back offset is shortened against geometry.
 * Because the render camera is drawn at exactly this origin, the view and the
 * bullet ray are always the same line: backing into a wall pulls the camera in
 * instead of burying it behind the wall, so cover cannot be shot through.
 */
export function cameraPose(p: PlayerState, arena?: Arena): { origin: Vec3; dir: Vec3; right: Vec3 } {
  const dir = forwardFromYawPitch(p.yaw, p.pitch);
  const right = rightFromYaw(p.yaw);
  const eye = eyePosition(p);
  // Sights up: the lens IS the eye, so the first-person view, the reticle and
  // the round are one line. The third-person boom would sit them 3 m apart.
  if (p.scoped) return { origin: eye, dir, right };
  const shoulder: Vec3 = {
    x: eye.x + right.x * CAMERA.shoulder,
    y: eye.y + CAMERA.lift,
    z: eye.z + right.z * CAMERA.shoulder,
  };

  let back: number = CAMERA.back;
  if (arena) {
    const backDir: Vec3 = { x: -dir.x, y: -dir.y, z: -dir.z };
    for (const solid of arena.solids) {
      // Ignore the volumes the shooter themselves stands inside/on.
      if (pointInAabb(eye, solid)) continue;
      const hit = rayAabb(shoulder, backDir, solid, back);
      if (hit !== null && hit < back) back = Math.max(0, hit - CAMERA.wallPadding);
    }
  }

  let origin: Vec3 = {
    x: shoulder.x - dir.x * back,
    y: shoulder.y - dir.y * back,
    z: shoulder.z - dir.z * back,
  };

  // Corners can still leave the shoulder point inside geometry; fall back to
  // the eye, which is always inside the player's own free space.
  if (arena && arena.solids.some((solid) => pointInAabb(origin, solid))) {
    origin = arena.solids.some((solid) => pointInAabb(shoulder, solid)) ? eye : shoulder;
  }

  return { origin, dir, right };
}

/** Damage volumes, shrunk while sliding. */
export function hurtBoxes(p: PlayerState): HurtBox[] {
  const s = p.sliding ? 0.55 : 1;
  const { x, y, z } = p.pos;
  return [
    {
      zone: 'legs',
      box: { min: { x: x - 0.34, y, z: z - 0.2 }, max: { x: x + 0.34, y: y + 0.75 * s, z: z + 0.2 } },
    },
    {
      zone: 'torso',
      box: {
        min: { x: x - 0.34, y: y + 0.75 * s, z: z - 0.24 },
        max: { x: x + 0.34, y: y + 1.35 * s, z: z + 0.24 },
      },
    },
    {
      zone: 'head',
      box: {
        min: { x: x - 0.28, y: y + 1.35 * s, z: z - 0.28 },
        max: { x: x + 0.28, y: y + 1.9 * s, z: z + 0.28 },
      },
    },
  ];
}

export function rayAabb(origin: Vec3, dir: Vec3, box: Aabb, maxDist = Infinity): number | null {
  let tmin = 0;
  let tmax = maxDist;
  for (const axis of ['x', 'y', 'z'] as const) {
    const o = origin[axis];
    const d = dir[axis];
    if (Math.abs(d) < 1e-8) {
      if (o < box.min[axis] || o > box.max[axis]) return null;
      continue;
    }
    let t1 = (box.min[axis] - o) / d;
    let t2 = (box.max[axis] - o) / d;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
    }
    if (t1 > tmin) tmin = t1;
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return null;
  }
  return tmin;
}

export function pointInAabb(point: Vec3, box: Aabb): boolean {
  return containsPoint(point, box);
}

function containsPoint(point: Vec3, box: Aabb): boolean {
  return (
    point.x >= box.min.x &&
    point.x <= box.max.x &&
    point.y >= box.min.y &&
    point.y <= box.max.y &&
    point.z >= box.min.z &&
    point.z <= box.max.z
  );
}

export interface TraceResult {
  distance: number;
  point: Vec3;
  targetId?: string;
  zone?: HitZone;
}

/** How finely a ray is walked through the cells of a box it entered. */
const PROBE_STEP = VOX * 0.6;
const MAX_PROBES = 40;

/**
 * Where a ray first meets material inside a box, or null if it crosses the
 * whole thing through cells that are already gone.
 *
 * A missing first cell does not open a wall: the ray walks the cells it passes
 * through and stops at the first one still standing. That is what makes a hole
 * a real hole - it only lets shots through as deep as it has been dug, so a
 * screen or a pillar has to be shot through course by course.
 */
function firstSolidAlong(
  origin: Vec3,
  dir: Vec3,
  from: number,
  solid: Aabb,
  destruction: Destruction,
): number | null {
  let t = from + 0.02;
  for (let i = 0; i < MAX_PROBES; i++, t += PROBE_STEP) {
    const p = {
      x: origin.x + dir.x * t,
      y: origin.y + dir.y * t,
      z: origin.z + dir.z * t,
    };
    // Left the box without meeting anything: the shot crosses it.
    if (!containsPoint(p, solid)) return null;
    if (!destruction.isOpen(p.x, p.y, p.z)) return t;
  }
  return null;
}

/**
 * Hitscan trace: nearest world geometry or player hurtbox wins. A ray that
 * begins inside a solid is swallowed by it: a shot can never cross cover just
 * because the camera ended up inside it.
 */
export function traceShot(
  origin: Vec3,
  dir: Vec3,
  maxDist: number,
  arena: Arena,
  players: PlayerState[],
  shooterId: string,
): TraceResult {
  let best = maxDist;
  let targetId: string | undefined;
  let zone: HitZone | undefined;

  const destruction = arena.destruction;
  for (const solid of arena.solids) {
    if (containsPoint(origin, solid)) {
      // Standing in a blown-out cell is not standing in a wall.
      if (destruction?.isOpen(origin.x, origin.y, origin.z)) continue;
      return { distance: 0, point: { ...origin } };
    }
    const t = rayAabb(origin, dir, solid, best);
    if (t !== null && t < best) {
      const hit = destruction ? firstSolidAlong(origin, dir, t, solid, destruction) : t;
      if (hit === null) continue;
      if (hit < best) {
        best = hit;
        targetId = undefined;
        zone = undefined;
      }
    }
  }

  for (const p of players) {
    if (p.id === shooterId || !p.alive) continue;
    for (const hb of hurtBoxes(p)) {
      const t = rayAabb(origin, dir, hb.box, best);
      if (t !== null && t < best) {
        best = t;
        targetId = p.id;
        zone = hb.zone;
      }
    }
  }

  return {
    distance: best,
    point: { x: origin.x + dir.x * best, y: origin.y + dir.y * best, z: origin.z + dir.z * best },
    targetId,
    zone,
  };
}

/** Random point inside a cone around dir, uniformly distributed. */
export function spreadDirection(dir: Vec3, spreadDeg: number, rng: () => number): Vec3 {
  if (spreadDeg <= 0) return dir;
  const tan = Math.tan((spreadDeg * Math.PI) / 180);
  const right = normalize(cross(dir, { x: 0, y: 1, z: 0 }));
  const up = cross(right, dir);
  const angle = rng() * Math.PI * 2;
  const radius = Math.sqrt(rng()) * tan;
  return normalize({
    x: dir.x + right.x * Math.cos(angle) * radius + up.x * Math.sin(angle) * radius,
    y: dir.y + right.y * Math.cos(angle) * radius + up.y * Math.sin(angle) * radius,
    z: dir.z + right.z * Math.cos(angle) * radius + up.z * Math.sin(angle) * radius,
  });
}

export function gunDamage(def: GunDef, distance: number, zone?: HitZone): number {
  const span = Math.max(1e-3, def.falloffEnd - def.falloffStart);
  const t = clamp((distance - def.falloffStart) / span, 0, 1);
  const falloff = 1 - (1 - def.minDamageScale) * t;
  const zoneMul = zone === 'head' ? def.headshotMultiplier : zone === 'legs' ? 0.8 : 1;
  return def.damage * falloff * zoneMul;
}

export interface MeleeHit {
  playerId: string;
  zone: HitZone;
  point: Vec3;
}

export function meleeHits(
  attacker: PlayerState,
  players: PlayerState[],
  arena: Arena,
  def: MeleeDef,
): MeleeHit[] {
  const pose = cameraPose(attacker, arena);
  const arc = (def.arcDeg * Math.PI) / 180;
  const hits: MeleeHit[] = [];

  for (const p of players) {
    if (p.id === attacker.id || !p.alive) continue;
    const center: Vec3 = { x: p.pos.x, y: p.pos.y + (p.sliding ? 0.55 : 1.0), z: p.pos.z };
    const to = sub(center, pose.origin);
    const dist = Math.hypot(to.x, to.y, to.z);
    if (dist > def.range + 1.0) continue;
    const angle = Math.acos(clamp(dot(pose.dir, normalize(to)), -1, 1));
    if (angle > arc) continue;

    const trace = traceShot(pose.origin, pose.dir, def.range, arena, [p], attacker.id);
    if (trace.targetId === p.id) {
      hits.push({ playerId: p.id, zone: trace.zone ?? 'torso', point: trace.point });
    } else if (trace.targetId === undefined && trace.distance >= def.range - 0.01) {
      // Forgiving swing: inside the arc and range, nothing in the way.
      const point = { x: pose.origin.x + pose.dir.x * dist, y: pose.origin.y + pose.dir.y * dist, z: pose.origin.z + pose.dir.z * dist };
      hits.push({ playerId: p.id, zone: 'torso', point });
    }
  }
  return hits;
}

/** Muzzle position used for tracers and flashes, not for hit resolution. */
export function muzzlePosition(p: PlayerState): Vec3 {
  const eye = eyePosition(p);
  const dir = forwardFromYawPitch(p.yaw, p.pitch);
  const right = rightFromYaw(p.yaw);
  return {
    x: eye.x + right.x * 0.44 + dir.x * 0.92,
    y: eye.y - 0.3 + dir.y * 0.92,
    z: eye.z + right.z * 0.44 + dir.z * 0.92,
  };
}
