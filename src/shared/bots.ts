import type { Arena } from './arena';
import type { InputFrame, PlayerState, Vec3 } from './types';
import { aimAnglesAt, eyePosition, traceShot } from './combat';
import { angleDelta, clamp, distance, normalize, sub } from './math';

function idleInput(p: PlayerState, seq: number): InputFrame {
  return {
    seq,
    forward: 0,
    right: 0,
    yaw: p.yaw,
    pitch: p.pitch,
    sprint: false,
    jump: false,
    slide: false,
    fire: false,
    reload: false,
    slot: null,
  };
}

/**
 * Milestone-1 bot: patrols, closes distance, strafes, bursts fire with
 * deliberate aim error. It drives the same InputFrame and stepMovement as a
 * human, so bots are subject to identical physics, cooldowns and hit rules.
 */
export class BotBrain {
  private seq = 0;
  private strafe = 1;
  private nextStrafeAt = 0;
  private burstEnd = 0;
  private restEnd = 0;
  private aimErrorYaw = 0;
  private aimErrorPitch = 0;
  private nextAimRefresh = 0;
  private acquireAt = -1;

  constructor(private rng: () => number) {}

  think(
    self: PlayerState,
    players: PlayerState[],
    arena: Arena,
    now: number,
    dt: number,
  ): InputFrame {
    this.seq++;
    if (!self.alive) return idleInput(self, this.seq);

    const target = this.pickTarget(self, players);
    if (!target) return idleInput(self, this.seq);

    if (now >= this.nextAimRefresh) {
      this.nextAimRefresh = now + 0.25 + this.rng() * 0.35;
      this.aimErrorYaw = (this.rng() - 0.5) * 0.12;
      this.aimErrorPitch = (this.rng() - 0.5) * 0.08;
    }

    const aimPoint: Vec3 = {
      x: target.pos.x,
      y: target.pos.y + (target.sliding ? 0.6 : 1.15),
      z: target.pos.z,
    };
    // Bots aim the crosshair, not their eyes: bullets follow the camera ray.
    const want = aimAnglesAt(self, aimPoint, arena);
    const turn = 5.5 * dt;
    const yaw = self.yaw + clamp(angleDelta(self.yaw, want.yaw + this.aimErrorYaw), -turn, turn);
    const pitch = self.pitch + clamp(angleDelta(self.pitch, want.pitch + this.aimErrorPitch), -turn, turn);

    const toTarget = normalize(sub(target.pos, self.pos));
    const flatLen = Math.hypot(toTarget.x, toTarget.z);
    const flatX = flatLen > 1e-6 ? toTarget.x / flatLen : 0;
    const flatZ = flatLen > 1e-6 ? toTarget.z / flatLen : 0;

    const dist = distance(self.pos, target.pos);
    const visible = this.canSee(self, target, arena);

    // Give a human a moment: bots only start shooting after tracking briefly.
    if (!visible) this.acquireAt = -1;
    else if (this.acquireAt < 0) this.acquireAt = now;
    const reacted = this.acquireAt >= 0 && now - this.acquireAt > 0.65;

    if (now >= this.nextStrafeAt) {
      this.nextStrafeAt = now + 0.8 + this.rng() * 1.1;
      this.strafe = this.rng() > 0.5 ? 1 : -1;
    }

    let moveX = 0;
    let moveZ = 0;
    if (!visible || dist > 16) {
      moveX = flatX;
      moveZ = flatZ;
    } else if (dist < 5) {
      moveX = -flatX;
      moveZ = -flatZ;
    } else {
      moveX = -flatZ * this.strafe;
      moveZ = flatX * this.strafe;
    }

    const fwdX = -Math.sin(yaw);
    const fwdZ = -Math.cos(yaw);
    const rgtX = Math.cos(yaw);
    const rgtZ = -Math.sin(yaw);
    let forward = moveX * fwdX + moveZ * fwdZ;
    let right = moveX * rgtX + moveZ * rgtZ;
    const mag = Math.hypot(forward, right);
    if (mag > 1) {
      forward /= mag;
      right /= mag;
    }

    if (now >= this.burstEnd && now >= this.restEnd) {
      this.burstEnd = now + 0.45 + this.rng() * 0.7;
      this.restEnd = this.burstEnd + 0.35 + this.rng() * 0.6;
    }
    const aligned = Math.abs(angleDelta(self.yaw, want.yaw)) < 0.13;
    const fire = reacted && aligned && visible && dist < 45 && now < this.burstEnd;

    return {
      seq: this.seq,
      forward,
      right,
      yaw,
      pitch,
      sprint: dist > 14,
      jump: false,
      slide: false,
      fire,
      reload: false,
      slot: null,
    };
  }

  private pickTarget(self: PlayerState, players: PlayerState[]): PlayerState | null {
    let best: PlayerState | null = null;
    let bestDist = Infinity;
    for (const p of players) {
      if (!p.alive || p.team === self.team) continue;
      const d = distance(self.pos, p.pos);
      if (d < bestDist) {
        bestDist = d;
        best = p;
      }
    }
    return best;
  }

  private canSee(self: PlayerState, target: PlayerState, arena: Arena): boolean {
    const eye = eyePosition(self);
    const to: Vec3 = { x: target.pos.x, y: target.pos.y + 1.15, z: target.pos.z };
    const dir = normalize(sub(to, eye));
    const trace = traceShot(eye, dir, 80, arena, [self, target], self.id);
    return trace.targetId === target.id;
  }
}
