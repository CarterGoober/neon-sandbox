import type { Arena } from './arena';
import type { InputFrame, PlayerState, Vec3 } from './types';
import { aimAnglesAt, eyePosition, traceShot } from './combat';
import { MOVE } from './movement';
import { WEAPONS } from './weapons';
import { angleDelta, clamp, distance, sub } from './math';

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
    aim: false,
    reload: false,
    slot: null,
  };
}

/** Where a target was last seen, with the velocity read while it was visible. */
interface Memory {
  x: number;
  y: number;
  z: number;
  at: number;
}

interface WeaponChoice {
  slot: number;
  kind: 'gun' | 'melee' | 'heal';
  /** A heal is used on its own cadence, not on the burst timer. */
  heal: boolean;
}

export type BotDifficulty = 'easy' | 'medium' | 'hard';

export const BOT_DIFFICULTIES: readonly BotDifficulty[] = ['easy', 'medium', 'hard'];

/**
 * A difficulty is a set of numbers, not a second brain: every tier perceives,
 * moves, aims, fires and switches through the same code, so easy is a slower
 * opponent rather than an opponent playing by different rules.
 */
interface SkillProfile {
  /** Seconds between seeing a target and being cleared to shoot it. */
  reaction: [number, number];
  /** Multiplier on the base aim jitter; lower is straighter. */
  aimError: [number, number];
  /** Radians per second the aim rig can turn. */
  turnRate: number;
  /** Share of the travel lead a good player applies. */
  lead: number;
  /** Seconds the crosshair must already be on target before the trigger clears. */
  settle: number;
  burst: [number, number];
  rest: [number, number];
  aggression: [number, number];
  /** Chance to dodge-jump a fresh hit, and the gap enforced afterwards. */
  jumpChance: number;
  jumpCooldown: number;
  slideChance: number;
  bladeRange: number;
  shotgunRange: number;
  /** Health at which spending the patch kit is worth it. */
  healHealth: number;
  /** Minimum time on a weapon before a better one may replace it. */
  switchHold: number;
}

/** `hard` is the brain exactly as it was tuned; the others relax it. */
const SKILL: Record<BotDifficulty, SkillProfile> = {
  easy: {
    reaction: [0.85, 1.25],
    aimError: [7.0, 9.3],
    turnRate: 2.2,
    lead: 0,
    settle: 0.12,
    burst: [0.2, 0.35],
    rest: [0.5, 0.9],
    aggression: [0.2, 0.45],
    jumpChance: 0.05,
    jumpCooldown: 5,
    slideChance: 0.05,
    bladeRange: 2.2,
    shotgunRange: 3.5,
    healHealth: 25,
    switchHold: 1.4,
  },
  medium: {
    reaction: [0.45, 0.75],
    aimError: [1.7, 2.5],
    turnRate: 4.8,
    lead: 0.5,
    settle: 0.2,
    burst: [0.4, 0.75],
    rest: [0.45, 0.8],
    aggression: [0.35, 0.7],
    jumpChance: 0.18,
    jumpCooldown: 4.0,
    slideChance: 0.28,
    bladeRange: 2.9,
    shotgunRange: 5.5,
    healHealth: 40,
    switchHold: 1.1,
  },
  hard: {
    reaction: [0.2, 0.45],
    aimError: [0.65, 1.2],
    turnRate: 7.4,
    lead: 1,
    settle: 0.06,
    burst: [0.55, 1.05],
    rest: [0.2, 0.45],
    aggression: [0.45, 0.95],
    jumpChance: 0.28,
    jumpCooldown: 3.4,
    slideChance: 0.55,
    bladeRange: 3.4,
    shotgunRange: 6.5,
    healHealth: 55,
    switchHold: 0.85,
  },
};

/** Distance bands the bot reasons in, in metres. */
const CLOSE = 4.6;
const MID = 9.5;
const FAR = 19;

/**
 * Bot brain. It drives the same InputFrame a human does, so it is bound by the
 * same speed caps, slide gate, cooldowns, ammo and line-of-sight rules.
 *
 * What it knows is only what a player could know: it must see you to aim at
 * you, it remembers your last seen position for a few seconds, and it never
 * fires through geometry. What makes it better than a turret is discipline -
 * it leads moving targets, keeps one target instead of flicking between two,
 * backs off to reload or heal, uses cover when it cannot see you, picks the
 * shotgun and blade at their ranges, and slides to close or break away.
 */
export class BotBrain {
  private seq = 0;

  private targetId: string | null = null;
  private memory: Memory | null = null;
  private lastSeenAt = -Infinity;
  private acquireAt = -1;

  private strafe = 1;
  private nextStrafeAt = 0;
  private burstEnd = 0;
  private restEnd = 0;
  private nextAimRefresh = 0;
  private alignedSince = -1;
  private aimErrorYaw = 0;
  private aimErrorPitch = 0;

  private nextJumpAt = 0;
  private nextSlideAt = 0;
  private nextSwapAt = 0;
  private healHoldUntil = 0;
  private detourUntil = 0;
  private detourAngle = 0;
  private nextMoveCheckAt = 0;
  private lastPos = { x: 0, z: 0 };
  private patrol: { x: number; z: number } | null = null;
  private patrolUntil = 0;

  private readonly skill: SkillProfile;

  /** Per-bot personality inside the difficulty band, so a squad is not three
   *  identical opponents. */
  private readonly reaction: number;
  private readonly aimJitter: number;
  private readonly aggression: number;
  /** Which way round this bot takes an obstacle, kept for its whole life. */
  private readonly detourSide: number;

  constructor(
    private rng: () => number,
    readonly difficulty: BotDifficulty = 'hard',
  ) {
    this.skill = SKILL[difficulty] ?? SKILL.hard;
    const [reactionMin, reactionMax] = this.skill.reaction;
    const [errorMin, errorMax] = this.skill.aimError;
    const [aggressionMin, aggressionMax] = this.skill.aggression;
    this.reaction = reactionMin + rng() * (reactionMax - reactionMin);
    this.aimJitter = errorMin + rng() * (errorMax - errorMin);
    this.aggression = aggressionMin + rng() * (aggressionMax - aggressionMin);
    this.detourSide = rng() > 0.5 ? 1 : -1;
  }

  think(
    self: PlayerState,
    players: PlayerState[],
    arena: Arena,
    now: number,
    dt: number,
  ): InputFrame {
    this.seq++;
    if (!self.alive) {
      this.targetId = null;
      this.memory = null;
      this.acquireAt = -1;
      return idleInput(self, this.seq);
    }

    const target = this.pickTarget(self, players, arena, now);
    if (!target) {
      this.acquireAt = -1;
      return idleInput(self, this.seq);
    }

    const dist = distance(self.pos, target.pos);
    const visible = this.canSee(self, target, arena);
    const targetSpeed = Math.hypot(target.vel.x, target.vel.z);

    if (visible) {
      this.lastSeenAt = now;
      this.memory = { x: target.pos.x, y: target.pos.y, z: target.pos.z, at: now };
      if (this.acquireAt < 0) this.acquireAt = now;
    } else {
      this.acquireAt = -1;
    }

    // Aim at where the target will be, not where it is. Hitscan removes the
    // need to lead for travel time, but a human still leads the turn and the
    // reaction, so a moving target is led by roughly a tenth of a second.
    const lead = clamp(dist / 70, 0.02, 0.12) * this.skill.lead;
    const aimPoint: Vec3 = visible
      ? {
          x: target.pos.x + target.vel.x * lead,
          y: target.pos.y + (target.sliding ? 0.6 : 1.2),
          z: target.pos.z + target.vel.z * lead,
        }
      : this.memory && now - this.memory.at < 4
        ? { x: this.memory.x, y: this.memory.y + 1.2, z: this.memory.z }
        : { x: target.pos.x, y: target.pos.y + 1.2, z: target.pos.z };

    if (now >= this.nextAimRefresh) {
      this.nextAimRefresh = now + 0.2 + this.rng() * 0.3;
      // Error grows with how fast the target is moving, so strafing is a real
      // defence instead of decoration; it does not grow with range, because a
      // bot that cannot hit at 20 m is just free points.
      const scale = 0.042 * this.aimJitter * (1 + clamp(targetSpeed / 12, 0, 0.9));
      this.aimErrorYaw = (this.rng() - 0.5) * scale;
      this.aimErrorPitch = (this.rng() - 0.5) * scale * 0.6;
    }

    const want = aimAnglesAt(self, aimPoint, arena);
    const turn = this.skill.turnRate * dt;
    const yaw = self.yaw + clamp(angleDelta(self.yaw, want.yaw + this.aimErrorYaw), -turn, turn);
    const pitch = self.pitch + clamp(angleDelta(self.pitch, want.pitch + this.aimErrorPitch), -turn, turn);

    const toTarget = sub(target.pos, self.pos);
    const flatLen = Math.hypot(toTarget.x, toTarget.z);
    const flatX = flatLen > 1e-6 ? toTarget.x / flatLen : 0;
    const flatZ = flatLen > 1e-6 ? toTarget.z / flatLen : 0;

    if (now >= this.nextStrafeAt) {
      this.nextStrafeAt = now + 0.7 + this.rng() * 1.2;
      this.strafe = this.rng() > 0.5 ? 1 : -1;
    }

    const choice = this.holdWeapon(self, this.pickWeapon(self, dist, visible, now), now);

    // --- where to go -------------------------------------------------------
    let moveX = 0;
    let moveZ = 0;
    let sprint = false;

    if (choice.heal) {
      // Patch up out of the fight: back away while keeping the target in view.
      moveX = -flatX * 0.85 - flatZ * this.strafe * 0.55;
      moveZ = -flatZ * 0.85 + flatX * this.strafe * 0.55;
    } else if (!visible) {
      // No line of sight: push to where the target was, which is how a player
      // re-acquires someone who ducked behind cover. With nothing remembered the
      // bot patrols the map instead of standing still like a sentry.
      const memory = this.memory;
      let goX = 0;
      let goZ = 0;
      if (memory && now - memory.at < 4) {
        goX = memory.x;
        goZ = memory.z;
      } else {
        if (!this.patrol || now >= this.patrolUntil) {
          const centre = this.centre(arena);
          const spot =
            this.rng() > 0.45
              ? centre
              : arena.hubSpawns[Math.floor(this.rng() * arena.hubSpawns.length)].pos;
          this.patrol = { x: spot.x, z: spot.z };
          this.patrolUntil = now + 3 + this.rng() * 2.5;
        }
        goX = this.patrol.x;
        goZ = this.patrol.z;
      }
      const dx = goX - self.pos.x;
      const dz = goZ - self.pos.z;
      const len = Math.hypot(dx, dz);
      if (len > 1.2) {
        moveX = dx / len;
        moveZ = dz / len;
        sprint = len > 7;
      }
    } else if (dist < CLOSE) {
      if (choice.kind === 'melee') {
        // Blade out: commit, but stop at swing distance. Walking into the target
        // spins the aim rig around the shoulder offset and never lines up.
        if (dist > 2.3) {
          moveX = flatX;
          moveZ = flatZ;
        } else {
          moveX = -flatZ * this.strafe * 0.4;
          moveZ = flatX * this.strafe * 0.4;
        }
      } else if (self.health < 40 || self.reloadEndsAt > now) {
        // Hurt or reloading up close: break away instead of trading.
        moveX = -flatX * 0.75 - flatZ * this.strafe;
        moveZ = -flatZ * 0.75 + flatX * this.strafe;
      } else {
        // Healthy with a rifle: circle at close range rather than backpedal,
        // which is half the speed and gives up the damage race.
        moveX = -flatZ * this.strafe + flatX * 0.15;
        moveZ = flatX * this.strafe + flatZ * 0.15;
      }
    } else if (choice.kind === 'melee') {
      moveX = flatX;
      moveZ = flatZ;
      sprint = true;
    } else if (dist < MID) {
      moveX = -flatZ * this.strafe + flatX * 0.25;
      moveZ = flatX * this.strafe + flatZ * 0.25;
    } else if (dist < FAR) {
      moveX = -flatZ * this.strafe * 0.8 + flatX * 0.6;
      moveZ = flatX * this.strafe * 0.8 + flatZ * 0.6;
      sprint = this.aggression > 0.6;
    } else {
      moveX = flatX;
      moveZ = flatZ;
      sprint = true;
    }

    const wantsMove = Math.hypot(moveX, moveZ) > 0.05;

    // Walking into a wall looks broken; if the bot has barely moved while it
    // wanted to, turn off the wall it is scraping for a moment. The first check
    // has to wait for a tick of movement, or the bot detours before it starts.
    if (this.nextMoveCheckAt === 0) {
      this.lastPos = { x: self.pos.x, z: self.pos.z };
      this.nextMoveCheckAt = now + 0.5;
    }
    if (wantsMove && now >= this.nextMoveCheckAt) {
      this.nextMoveCheckAt = now + 0.45;
      const moved = Math.hypot(self.pos.x - this.lastPos.x, self.pos.z - this.lastPos.z);
      if (moved < 0.12 && now >= this.detourUntil) {
        // Same way round every time. A fresh random sign each detour walked the
        // bot one way along a wide wall and then back the other, so it paced in
        // front of cover instead of getting past it.
        this.detourUntil = now + 1.1;
        this.detourAngle = this.detourSide * (Math.PI / 2 + this.rng() * 0.35);
      }
      this.lastPos = { x: self.pos.x, z: self.pos.z };
    }

    if (wantsMove) {
      if (now < this.detourUntil) {
        const cos = Math.cos(this.detourAngle);
        const sin = Math.sin(this.detourAngle);
        const rx = moveX * cos - moveZ * sin;
        const rz = moveX * sin + moveZ * cos;
        moveX = rx;
        moveZ = rz;
      }
      // A wide wall has no heading that gets past it, only a lane along it. If
      // the way the bot wants to go runs into one, follow the face sideways,
      // always the same way round, until the goal direction opens up again.
      const wall = this.wallAhead(self, arena, moveX, moveZ, 2.2);
      if (wall) {
        const len = Math.hypot(wall.x, wall.z) || 1;
        moveX = (-wall.z / len) * this.detourSide;
        moveZ = (wall.x / len) * this.detourSide;
      }
      const heading = this.avoid(self, arena, moveX, moveZ);
      moveX = heading.x;
      moveZ = heading.z;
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

    // --- when to fire ------------------------------------------------------
    if (now >= this.burstEnd && now >= this.restEnd) {
      const [burstMin, burstMax] = this.skill.burst;
      const [restMin, restMax] = this.skill.rest;
      this.burstEnd = now + burstMin + this.rng() * (burstMax - burstMin);
      this.restEnd = this.burstEnd + restMin + this.rng() * (restMax - restMin);
    }

    const reacted = this.acquireAt >= 0 && now - this.acquireAt > this.reaction;
    // Tight at range (a degree there is a body width of miss), loose up close.
    const tolerance = clamp(0.24 - dist * 0.0025, 0.09, 0.24);
    // Settle on the aim the bot is actually holding, not the perfect aim: the
    // miss comes from the error itself, so fire cadence does not secretly track
    // accuracy (which made a shaky bot only shoot on its lucky frames).
    const aligned = Math.abs(angleDelta(yaw, want.yaw + this.aimErrorYaw)) < (choice.kind === 'melee' ? 0.3 : tolerance);

    // A weaker bot has to hold its aim before it is allowed to shoot, which is
    // what a beginner notices: not a turret that misses, but one that is slow
    // to settle and only gets a burst off once it has.
    if (aligned) {
      if (this.alignedSince < 0) this.alignedSince = now;
    } else {
      this.alignedSince = -1;
    }
    const settled = this.alignedSince >= 0 && now - this.alignedSince >= this.skill.settle;

    let fire = false;
    if (choice.heal) {
      fire = now >= (self.nextFireAt[choice.slot] ?? 0);
      // Keep the kit out for a beat after using it. The heal itself resolves in
      // one tick, so without this the bot flashes the medkit and is back on the
      // rifle before anyone can read the swap as "he is patching up".
      if (fire) this.healHoldUntil = now + 0.7;
    } else if (choice.kind === 'melee') {
      fire = visible && dist <= 3.0 && aligned && reacted;
    } else {
      fire = visible && reacted && settled && aligned && now < this.burstEnd;
    }

    // --- edges: jump, slide, reload ---------------------------------------
    // Jumping is not decoration: it breaks the aim line after taking fire, and
    // it carries the bot over a ledge too tall to walk up. Without both, a bot
    // looks like it is glued to the floor.
    let jump = false;
    if (self.onGround && now >= this.nextJumpAt) {
      // Only a fresh hit, and only while already moving: a bot that hops every
      // cooldown in place reads as a bug, not as a dodge.
      const freshHit = now - self.lastDamageAt < 0.25;
      if (visible && freshHit && dist < 16 && wantsMove && this.rng() < this.skill.jumpChance) {
        jump = true;
        // Turning the strafe over on the way up makes it a direction change, so
        // the jump actually breaks the aim line instead of going straight up.
        this.strafe = -this.strafe;
        this.nextStrafeAt = now + 0.6;
        this.nextJumpAt = now + this.skill.jumpCooldown * (0.85 + this.rng() * 0.35);
      } else if (wantsMove && this.ledgeAhead(self, arena, moveX, moveZ)) {
        jump = true;
        this.nextJumpAt = now + 1.8;
      }
    }

    const speed = Math.hypot(self.vel.x, self.vel.z);
    let slide = false;
    if (
      visible &&
      self.onGround &&
      now >= self.slideReadyAt &&
      now >= this.nextSlideAt &&
      speed >= MOVE.slideMinSpeed
    ) {
      const closing = dist > MID && dist < 24;
      const escaping = dist < CLOSE;
      if ((closing || escaping) && this.rng() < this.skill.slideChance) {
        slide = true;
        this.nextSlideAt = now + 1.2;
      }
    }

    const reload = this.shouldReload(self, dist, visible, now);

    return {
      seq: this.seq,
      forward,
      right,
      yaw,
      pitch,
      sprint,
      jump,
      slide,
      fire,
      aim: false,
      reload,
      slot: choice.slot !== self.activeSlot ? choice.slot : null,
    };
  }

  private pickTarget(
    self: PlayerState,
    players: PlayerState[],
    arena: Arena,
    now: number,
  ): PlayerState | null {
    let best: PlayerState | null = null;
    let bestScore = -Infinity;
    for (const p of players) {
      if (!p.alive || p.team === self.team) continue;
      const visible = this.canSee(self, p, arena);
      const sticky = p.id === this.targetId && now - this.lastSeenAt < 2.5 ? 70 : 0;
      const score = sticky + (visible ? 90 : 0) - distance(self.pos, p.pos);
      if (score > bestScore) {
        bestScore = score;
        best = p;
      }
    }
    if (best && best.id !== this.targetId) {
      // A new opponent means a fresh reaction time, not an instant headshot.
      this.acquireAt = -1;
      this.targetId = best.id;
    }
    if (!best) {
      this.targetId = null;
      this.acquireAt = -1;
    }
    return best;
  }

  private pickWeapon(self: PlayerState, dist: number, visible: boolean, now: number): WeaponChoice {
    const medkit = self.loadout.indexOf('medkit');
    if (
      medkit >= 0 &&
      self.activeSlot === medkit &&
      now < this.healHoldUntil &&
      (self.ammo[medkit] ?? 0) > 0 &&
      // Only while it is still safe to be patching up: the moment an enemy can
      // see this bot, the kit goes away and the rifle comes back.
      (!visible || dist > 12)
    ) {
      return { slot: medkit, kind: 'heal', heal: true };
    }
    if (
      medkit >= 0 &&
      self.health <= this.skill.healHealth &&
      (self.ammo[medkit] ?? 0) > 0 &&
      now >= (self.nextFireAt[medkit] ?? 0) &&
      (!visible || dist > 12)
    ) {
      return { slot: medkit, kind: 'heal', heal: true };
    }

    const blade = self.loadout.indexOf('blade');
    // Drawn slightly outside swing range, and kept out a little further than
    // that, so the swap is committed to rather than flickering for one tick.
    const holdBlade = self.activeSlot === blade && dist < this.skill.bladeRange + 0.8;
    if (blade >= 0 && visible && (dist < this.skill.bladeRange || holdBlade)) {
      return { slot: blade, kind: 'melee', heal: false };
    }

    const shotgun = self.loadout.indexOf('shotgun');
    const shotgunReady = shotgun >= 0 && (self.ammo[shotgun] ?? 0) > 0;
    const holdShotgun = self.activeSlot === shotgun && dist < this.skill.shotgunRange + 1.5;
    if (shotgunReady && visible && (dist < this.skill.shotgunRange || holdShotgun)) {
      return { slot: shotgun, kind: 'gun', heal: false };
    }

    const rifle = self.loadout.indexOf('rifle');
    if (rifle < 0) return { slot: 0, kind: 'gun', heal: false };
    if ((self.ammo[rifle] ?? 0) === 0 && shotgunReady) return { slot: shotgun, kind: 'gun', heal: false };
    return { slot: rifle, kind: 'gun', heal: false };
  }

  /**
   * Keep a weapon out for a beat after it is drawn. Without this, a target
   * drifting across a range band swaps back and forth every few frames - the
   * swap never becomes a readable decision, it is just flicker.
   */
  private holdWeapon(self: PlayerState, choice: WeaponChoice, now: number): WeaponChoice {
    if (choice.slot === self.activeSlot || choice.heal) return choice;
    if (now >= this.nextSwapAt) {
      this.nextSwapAt = now + this.skill.switchHold;
      return choice;
    }
    const def = WEAPONS[self.loadout[self.activeSlot] ?? ''];
    // Never cling to an empty gun or a half-spent heal just to avoid a swap.
    if (!def || def.slotKind === 'heal' || (self.ammo[self.activeSlot] ?? 0) <= 0) return choice;
    return {
      slot: self.activeSlot,
      kind: def.slotKind === 'melee' ? 'melee' : 'gun',
      heal: false,
    };
  }

  /** Reload behind cover or at range, never mid-duel in the open. */
  private shouldReload(self: PlayerState, dist: number, visible: boolean, now: number): boolean {
    const def = WEAPONS[self.loadout[self.activeSlot] ?? ''];
    if (!def || def.slotKind !== 'gun') return false;
    if (self.reloadEndsAt > now) return false;
    const ammo = self.ammo[self.activeSlot] ?? 0;
    if (ammo >= Math.max(3, def.magSize * 0.2)) return false;
    return !visible || dist > 20;
  }

  /** Midpoint of the spawn ring: a stand-in for "the middle of the map". */
  private centre(arena: Arena): { x: number; z: number } {
    if (arena.spawns.length === 0) return { x: 0, z: 0 };
    let x = 0;
    let z = 0;
    for (const spawn of arena.spawns) {
      x += spawn.pos.x;
      z += spawn.pos.z;
    }
    return { x: x / arena.spawns.length, z: z / arena.spawns.length };
  }

  /** First heading that is not about to walk into a wall. */
  private avoid(self: PlayerState, arena: Arena, x: number, z: number): { x: number; z: number } {
    const len = Math.hypot(x, z) || 1;
    const nx = x / len;
    const nz = z / len;
    for (const angle of [0, 0.55, -0.55, 1.1, -1.1, 1.7, -1.7, Math.PI]) {
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      const dx = nx * cos - nz * sin;
      const dz = nx * sin + nz * cos;
      if (this.clearAhead(self, arena, dx, dz, 2.4)) return { x: dx, z: dz };
    }
    return { x: nx, z: nz };
  }

  /**
   * A solid in the way whose top is above the step-up height but low enough to
   * jump onto: crates, ledges, the low ring walls. Walking into those forever
   * is what makes a bot look stupid next to a player.
   */
  private ledgeAhead(self: PlayerState, arena: Arena, dx: number, dz: number): boolean {
    const reach = 1.1;
    const x = self.pos.x + dx * reach;
    const z = self.pos.z + dz * reach;
    for (const solid of arena.solids) {
      if (x + MOVE.radius < solid.min.x || x - MOVE.radius > solid.max.x) continue;
      if (z + MOVE.radius < solid.min.z || z - MOVE.radius > solid.max.z) continue;
      const rise = solid.max.y - self.pos.y;
      // Only ledges a jump actually clears (peak is 1.31 m); trying taller ones
      // turns into a bot bouncing off a wall.
      if (rise > MOVE.stepHeight + 0.05 && rise <= 1.15) return true;
    }
    return false;
  }

  private clearAhead(self: PlayerState, arena: Arena, dx: number, dz: number, reach: number): boolean {
    return this.wallAhead(self, arena, dx, dz, reach) === null;
  }

  /** The face in the way of this heading, as a vector from the eye to it. */
  private wallAhead(
    self: PlayerState,
    arena: Arena,
    dx: number,
    dz: number,
    reach: number,
  ): { x: number; z: number } | null {
    const eye = eyePosition(self);
    const trace = traceShot(eye, { x: dx, y: 0, z: dz }, reach, arena, [], self.id);
    if (trace.distance >= reach - 0.01) return null;
    return { x: trace.point.x - eye.x, z: trace.point.z - eye.z };
  }

  private canSee(self: PlayerState, target: PlayerState, arena: Arena): boolean {
    const eye = eyePosition(self);
    const to: Vec3 = { x: target.pos.x, y: target.pos.y + 1.15, z: target.pos.z };
    const dx = to.x - eye.x;
    const dy = to.y - eye.y;
    const dz = to.z - eye.z;
    const len = Math.hypot(dx, dy, dz) || 1;
    const dir = { x: dx / len, y: dy / len, z: dz / len };
    const trace = traceShot(eye, dir, 80, arena, [target], self.id);
    return trace.targetId === target.id;
  }
}
