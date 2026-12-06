import type { Arena } from './arena';
import { COUNTDOWN_SECONDS, INTERMISSION_SECONDS, ROUNDS_TO_WIN } from './protocol';
import type {
  ExplosiveDef,
  GunDef,
  HealDef,
  InputFrame,
  MeleeDef,
  PlayerState,
  Projectile,
  RoundPhase,
  ShotRay,
  SimEvent,
  Snapshot,
  Vec3,
} from './types';
import { DEFAULT_LOADOUT, PLAYER_LOADOUT, WEAPONS, initialAmmo } from './weapons';
import { knownSkin } from './shop';
import { POSES } from './poses';
import { MOVE, stepMovement } from './movement';
import { CHIP_CELLS, CHIP_RADIUS } from './destruction';
import {
  cameraPose,
  gunDamage,
  meleeHits,
  muzzlePosition,
  spreadDegFor,
  spreadDirection,
  traceShot,
} from './combat';
import { distance, mulberry32, v3 } from './math';
import { BotBrain, type BotDifficulty } from './bots';

export const TICK_RATE = 30;
export const MAX_HEALTH = 100;
/** Seconds a rocket lives before it gives up and detonates in mid-air. */
export const ROCKET_TTL = 6;
/** Cells one blast may remove; keeps a rocket from deleting a whole wall line. */
export const BLAST_CELL_CAP = 340;
/**
 * How long a player may go without sending an input frame before the sim treats
 * them as standing still. A held W and trigger must not survive a background
 * tab, a stalled script, or a socket that died without closing.
 */
export const INPUT_TIMEOUT = 0.35;

export interface AddPlayerOptions {
  id: string;
  name: string;
  team: number;
  isBot?: boolean;
  /** Which tier this bot plays at. Defaults to hard, the original brain. */
  difficulty?: BotDifficulty;
  loadout?: string[];
  styleId?: string;
  /** Lobby pose carried into the match, so opponents see the pick. */
  pose?: string;
}

function clonePlayer(p: PlayerState): PlayerState {
  return {
    ...p,
    pos: { ...p.pos },
    vel: { ...p.vel },
    loadout: [...p.loadout],
    ammo: [...p.ammo],
    reserve: [...p.reserve],
    nextFireAt: [...p.nextFireAt],
  };
}

/**
 * How far back a hitscan shot is resolved on a networked match. A client draws
 * its rivals one interpolation buffer plus about half a snapshot behind the
 * server, so tracing at "now" makes a running target look hit and score nothing.
 * This is that gap. Only `Room` passes it: a local match has no lag to hide, so
 * rewinding there would make practice shots miss a target you can see.
 */
export const LAG_COMP_MS = 110;

/** How much position history is kept for the rewind above. */
const REWIND_WINDOW_MS = 600;

/** One tick of player positions, kept so a shot can be resolved in the past. */
interface RewindSample {
  at: number;
  players: Map<string, { pos: PlayerState['pos']; sliding: boolean; alive: boolean }>;
}

/**
 * The match simulation. Milestone 1 runs this in the browser through a local
 * transport; milestone 2 runs the exact same class on the server with inputs
 * arriving over WebSockets. Nothing in here trusts an input it did not
 * validate against cooldowns, ammo, range or geometry.
 */
export class Match {
  readonly arena: Arena;
  now = 0;
  tickIndex = 0;
  players: PlayerState[] = [];
  /** Eliminations per team, kept as stats; rounds decide the match. */
  score: [number, number] = [0, 0];
  round = 1;
  roundWins: [number, number] = [0, 0];
  phase: RoundPhase = 'live';
  /** Sim time the current break or count-in ends; 0 while the round is live. */
  phaseEndsAt = 0;
  events: SimEvent[] = [];
  /** Rockets in flight. */
  projectiles: Projectile[] = [];
  private projectileId = 0;

  private readonly intermissionSeconds: number;
  /** Milliseconds of position history a shot is resolved against; 0 for local play. */
  private readonly lagCompMs: number;
  /**
   * Rockets left in a match-limited weapon, keyed `playerId:weaponId`. Kept
   * while the weapon is stowed so swapping it out and back cannot refill it.
   */
  private tube = new Map<string, number>();

  /**
   * Turn the match into the shared lobby world: players move and pose, nothing
   * is damaged and no round can end. Called once, before anyone joins.
   */
  beginWarmup(): void {
    this.phase = 'warmup';
    this.phaseEndsAt = 0;
  }

  private inputs = new Map<string, InputFrame>();
  /** Sim time of the last frame each player actually sent. */
  private inputAt = new Map<string, number>();
  private bots = new Map<string, BotBrain>();
  private rng: () => number;

  constructor(
    arena: Arena,
    seed = 0x5eed,
    intermissionSeconds = INTERMISSION_SECONDS,
    lagCompMs = 0,
  ) {
    this.arena = arena;
    this.rng = mulberry32(seed);
    this.intermissionSeconds = Math.max(0, intermissionSeconds);
    this.lagCompMs = Math.max(0, lagCompMs);
    // A new match starts on an intact map. Between rounds the damage stands.
    this.arena.destruction.clear();
  }

  addPlayer(opts: AddPlayerOptions): PlayerState {
    const loadout = (opts.loadout ?? (opts.isBot ? DEFAULT_LOADOUT : PLAYER_LOADOUT)).slice(0, 4);
    while (loadout.length < 4) loadout.push(DEFAULT_LOADOUT[loadout.length] ?? 'rifle');

    const ammo: number[] = [];
    const reserve: number[] = [];
    const nextFireAt: number[] = [];
    for (const id of loadout) {
      const def = WEAPONS[id];
      const init = def ? initialAmmo(def) : { ammo: 0, reserve: 0 };
      ammo.push(init.ammo);
      reserve.push(init.reserve);
      nextFireAt.push(0);
    }

    const spawn = this.pickSpawn(
      opts.team,
      this.players.filter((p) => p.team === opts.team).length,
    );
    const player: PlayerState = {
      id: opts.id,
      name: opts.name,
      team: opts.team,
      isBot: opts.isBot ?? false,
      styleId: knownSkin(opts.styleId) ? opts.styleId : 'standard',
      pose: opts.pose ?? 'ready',
      pos: { ...spawn.pos },
      vel: v3(),
      yaw: spawn.yaw,
      pitch: 0,
      scoped: false,
      onGround: true,
      sliding: false,
      slideEndsAt: 0,
      slideReadyAt: 0,
      health: MAX_HEALTH,
      alive: true,
      respawnAt: 0,
      lastDamageAt: -100,
      kills: 0,
      deaths: 0,
      loadout,
      activeSlot: 0,
      ammo,
      reserve,
      reloadEndsAt: 0,
      nextFireAt,
    };

    this.players.push(player);
    if (player.isBot) {
      this.bots.set(
        player.id,
        new BotBrain(mulberry32((this.rng() * 0xffffffff) >>> 0), opts.difficulty ?? 'hard'),
      );
    }
    this.events.push({ type: 'respawn', playerId: player.id });
    return player;
  }

  removePlayer(id: string): void {
    this.players = this.players.filter((p) => p.id !== id);
    this.inputs.delete(id);
    this.inputAt.delete(id);
    this.bots.delete(id);
    for (const key of this.tube.keys()) if (key.startsWith(`${id}:`)) this.tube.delete(key);
  }

  /**
   * Swap weapons between rounds. A round is prepared on the pads, so the pick
   * has to land before the count-in runs out: a live round is not a shop.
   *
   * Slots keep their kind, a fresh weapon brings its own starting ammo, and a
   * match-limited weapon keeps the rounds it has left even while it is stowed -
   * so the tube can move between slots but never gains rockets.
   */
  /**
   * Cosmetic stance, validated against the ladder so a tampered client cannot
   * put an unknown id on the wire. No gameplay reads it.
   */
  setPose(id: string, pose: string): boolean {
    const player = this.players.find((p) => p.id === id);
    if (!player || !POSES.some((entry) => entry.id === pose)) return false;
    player.pose = pose;
    return true;
  }

  /** A cosmetic skin from the shop catalogue; anything else is refused. */
  setStyle(id: string, styleId: string): boolean {
    const player = this.players.find((p) => p.id === id);
    if (!player || !knownSkin(styleId)) return false;
    player.styleId = styleId;
    return true;
  }

  /** Lobby rename: the shared body carries the callsign other clients read. */
  setName(id: string, name: string): boolean {
    const player = this.players.find((p) => p.id === id);
    if (!player || name.trim() === '') return false;
    player.name = name;
    return true;
  }

  setLoadout(id: string, loadout: string[]): boolean {
    if (this.phase !== 'intermission' && this.phase !== 'countdown') return false;
    const p = this.getPlayer(id);
    if (!p || !Array.isArray(loadout) || loadout.length !== p.loadout.length) return false;

    const next: string[] = [];
    for (let i = 0; i < p.loadout.length; i++) {
      const current = WEAPONS[p.loadout[i]];
      const wanted = WEAPONS[loadout[i] ?? ''];
      if (!current || !wanted || wanted.slotKind !== current.slotKind) return false;
      next.push(wanted.id);
    }
    // One tube a match: two slots holding it would double a two-shot weapon.
    const limited = next.filter((weaponId) => {
      const def = WEAPONS[weaponId];
      return def?.slotKind === 'gun' && def.matchAmmo !== undefined;
    });
    if (new Set(limited).size !== limited.length) return false;

    for (let i = 0; i < next.length; i++) {
      const outgoing = p.loadout[i];
      const incoming = next[i]!;
      if (incoming === outgoing) continue;
      const out = WEAPONS[outgoing];
      if (out?.slotKind === 'gun' && out.matchAmmo !== undefined) {
        this.tube.set(`${p.id}:${out.id}`, p.ammo[i] ?? 0);
      }

      const def = WEAPONS[incoming]!;
      const init = initialAmmo(def);
      const stowed =
        def.slotKind === 'gun' && def.matchAmmo !== undefined
          ? this.tube.get(`${p.id}:${def.id}`)
          : undefined;
      p.ammo[i] = stowed ?? init.ammo;
      p.reserve[i] = def.slotKind === 'gun' && def.matchAmmo !== undefined ? 0 : init.reserve;
      p.nextFireAt[i] = 0;
      p.loadout[i] = incoming;
      if (p.activeSlot === i) p.reloadEndsAt = 0;
    }
    return true;
  }

  private readonly rewind: RewindSample[] = [];

  getPlayer(id: string): PlayerState | undefined {
    return this.players.find((p) => p.id === id);
  }

  setInput(id: string, frame: InputFrame): void {
    this.inputs.set(id, { ...frame });
    this.inputAt.set(id, this.now);
  }

  tick(dt: number): void {
    this.now += dt;
    this.tickIndex++;

    // Between rounds the world is frozen: no movement, no shooting, no regen.
    // The break hands over to the count-in, which stays frozen until it runs out.
    if (this.phase === 'intermission') {
      if (this.now >= this.phaseEndsAt) {
        this.round++;
        this.beginCountdown();
      }
      return;
    }
    // The count-in is the players' first look at the map, still on their pads.
    if (this.phase === 'countdown') {
      if (this.now >= this.phaseEndsAt) this.startRound();
      return;
    }
    if (this.phase === 'over') return;

    this.stepProjectiles(dt);
    // Warmup is a lobby, not a round: weapons stay cold, so nothing is carved
    // and nobody is hurt, and the round rules are not consulted at all.
    const warmup = this.phase === 'warmup';

    for (const p of this.players) {
      if (!p.alive) continue;
      if (p.reloadEndsAt > 0 && this.now >= p.reloadEndsAt) this.finishReload(p);

      const input = this.inputFor(p, dt);
      const move = stepMovement(p, input, this.arena, dt, this.now);
      if (move.jumped) this.events.push({ type: 'jump', playerId: p.id });
      if (move.slideStarted) this.events.push({ type: 'slide', playerId: p.id });
      // Sights are up while aim is held: that is the first-person raise, and
      // it works for every slot, blade and patch kit included. A slide is a
      // dive, not a firing position, so the sights drop for it and come back
      // as you stand.
      p.scoped = input.aim === true && !p.sliding;

      if (!warmup) this.updateWeapon(p, input);
      this.regenerate(p, dt);
    }

    this.recordRewind();
    if (!warmup) this.checkRoundEnd();
  }

  /** Samples positions once a tick so a shot can be resolved in the past. */
  private recordRewind(): void {
    if (this.lagCompMs <= 0) return;
    const players = new Map<string, { pos: PlayerState['pos']; sliding: boolean; alive: boolean }>();
    for (const p of this.players) {
      players.set(p.id, { pos: { ...p.pos }, sliding: p.sliding, alive: p.alive });
    }
    this.rewind.push({ at: this.now, players });
    const oldest = this.now - REWIND_WINDOW_MS / 1000;
    while (this.rewind.length > 0 && this.rewind[0].at < oldest) this.rewind.shift();
  }

  /**
   * Every rival as the shooter saw them: LAG_COMP_MS ago. The shooter's own
   * body stays live, because that is where their camera is; only what they were
   * aiming at is rewound.
   */
  private rewoundTargets(shooterId: string): PlayerState[] {
    const when = this.now - this.lagCompMs / 1000;
    let sample: RewindSample | undefined;
    for (const entry of this.rewind) {
      if (entry.at <= when) sample = entry;
      else break;
    }
    if (!sample) return this.players;
    return this.players.map((p) => {
      if (p.id === shooterId) return p;
      const past = sample.players.get(p.id);
      if (!past) return p;
      return { ...p, pos: past.pos, sliding: past.sliding, alive: p.alive && past.alive };
    });
  }

  /**
   * One team standing takes the round. Both teams wiped on the same tick is a
   * draw and the round is replayed rather than handed to either side.
   */
  private checkRoundEnd(): void {
    if (this.players.length < 2) return;
    const teams = [...new Set(this.players.map((p) => p.team))];
    if (teams.length < 2) return;
    const standing = teams.filter((team) => this.players.some((p) => p.team === team && p.alive));
    if (standing.length > 1) return;
    this.endRound(standing.length === 1 ? standing[0] : -1);
  }

  private endRound(winner: number): void {
    if (this.phase !== 'live') return;
    if (winner >= 0) this.roundWins[winner] = (this.roundWins[winner] ?? 0) + 1;
    this.events.push({
      type: 'roundEnd',
      round: this.round,
      winner,
      roundWins: [this.roundWins[0], this.roundWins[1]],
    });

    const champion =
      this.roundWins[0] >= ROUNDS_TO_WIN ? 0 : this.roundWins[1] >= ROUNDS_TO_WIN ? 1 : -1;
    if (champion >= 0) {
      this.phase = 'over';
      this.phaseEndsAt = this.now;
      this.events.push({
        type: 'matchEnd',
        winner: champion,
        roundWins: [this.roundWins[0], this.roundWins[1]],
      });
      return;
    }

    // Rockets in the air when the round ends do not hang frozen over the map
    // for the whole break.
    this.projectiles = [];
    this.phase = 'intermission';
    this.phaseEndsAt = this.now + this.intermissionSeconds;
  }

  /**
   * Count the round in. Everyone goes back to their pad, frozen, while the
   * client runs the count; `startRound` then hands the same bodies to live play.
   */
  beginCountdown(): void {
    if (this.phase === 'over') return;
    this.phase = 'countdown';
    this.phaseEndsAt = this.now + COUNTDOWN_SECONDS;
    this.projectiles = [];
    for (const p of this.players) this.respawn(p);
    this.events.push({ type: 'roundStart', round: this.round });
  }

  /** The count is over: the round is live. */
  private startRound(): void {
    this.phase = 'live';
    this.phaseEndsAt = 0;
  }

  snapshot(): Snapshot {
    return {
      time: this.now,
      tick: this.tickIndex,
      players: this.players.map(clonePlayer),
      projectiles: this.projectiles.map((p) => ({
        ...p,
        pos: { ...p.pos },
        vel: { ...p.vel },
      })),
      score: [this.score[0], this.score[1]],
      round: this.round,
      roundWins: [this.roundWins[0], this.roundWins[1]],
      phase: this.phase,
      phaseEndsAt: this.phaseEndsAt,
    };
  }

  drainEvents(): SimEvent[] {
    const out = this.events;
    this.events = [];
    return out;
  }

  private inputFor(p: PlayerState, dt: number): InputFrame {
    if (p.isBot) {
      const brain = this.bots.get(p.id);
      if (brain) return brain.think(p, this.players, this.arena, this.now, dt);
      return idleInput(p);
    }
    const stored = this.inputs.get(p.id);
    if (!stored) return idleInput(p);
    // Silence is not a held key: once the frames stop, stop acting on the last one.
    if (this.now - (this.inputAt.get(p.id) ?? 0) > INPUT_TIMEOUT) return idleInput(p);
    const frame: InputFrame = { ...stored };
    // Edges are consumed exactly once, so a repeated input cannot double-jump
    // or re-trigger a slide.
    stored.jump = false;
    stored.slide = false;
    stored.reload = false;
    stored.slot = null;
    return frame;
  }

  /**
   * One pad a side. `slot` is the player's place in their own roster, so the
   * second body on a side steps a metre to the side of the pad instead of
   * standing inside its teammate.
   */
  private pickSpawn(team: number, slot: number): { pos: Vec3; yaw: number } {
    const pad = this.arena.spawns.find((spawn) => spawn.team === team) ?? this.arena.spawns[0];
    if (!pad) return { pos: { x: 0, y: 0, z: 0 }, yaw: 0 };
    // A side is two at most, so the only other body just steps off the pad.
    const side = slot === 1 ? 1 : 0;
    return {
      pos: {
        x: pad.pos.x + Math.cos(pad.yaw) * side,
        y: pad.pos.y,
        z: pad.pos.z - Math.sin(pad.yaw) * side,
      },
      yaw: pad.yaw,
    };
  }

  /** How many teammates come before this player in the roster. */
  private rosterSlot(p: PlayerState): number {
    let slot = 0;
    for (const other of this.players) {
      if (other === p) break;
      if (other.team === p.team) slot++;
    }
    return slot;
  }

  private respawn(p: PlayerState): void {
    const spawn = this.pickSpawn(p.team, this.rosterSlot(p));
    p.pos = { ...spawn.pos };
    p.vel = v3();
    p.yaw = spawn.yaw;
    p.pitch = 0;
    p.scoped = false;
    p.onGround = true;
    p.sliding = false;
    p.slideEndsAt = 0;
    p.slideReadyAt = 0;
    p.health = MAX_HEALTH;
    p.alive = true;
    p.respawnAt = 0;
    p.lastDamageAt = -100;
    p.activeSlot = 0;
    p.reloadEndsAt = 0;
    for (let i = 0; i < p.loadout.length; i++) {
      const def = WEAPONS[p.loadout[i]];
      if (!def) continue;
      // A match-limited weapon keeps whatever it has left: the tube is spent
      // for the match, not refilled by the next round.
      if (def.slotKind === 'gun' && def.matchAmmo !== undefined) continue;
      const init = initialAmmo(def);
      p.ammo[i] = init.ammo;
      p.reserve[i] = init.reserve;
      p.nextFireAt[i] = 0;
    }
    this.events.push({ type: 'respawn', playerId: p.id });
  }

  private updateWeapon(p: PlayerState, input: InputFrame): void {
    if (input.slot !== null) {
      const slot = Math.max(0, Math.min(3, Math.floor(input.slot)));
      if (slot !== p.activeSlot && WEAPONS[p.loadout[slot]]) {
        p.activeSlot = slot;
        p.reloadEndsAt = 0;
        this.events.push({ type: 'switch', playerId: p.id, slot });
      }
    }

    const def = WEAPONS[p.loadout[p.activeSlot]];
    if (!def) return;
    const slot = p.activeSlot;

    if (input.reload) this.startReload(p);
    if (!input.fire || this.now < p.nextFireAt[slot]) return;

    if (def.slotKind === 'gun') this.fireGun(p, def, slot);
    else if (def.slotKind === 'melee') this.swingMelee(p, def, slot);
    else this.useHeal(p, def, slot);
  }

  /**
   * When this slot may act again. Ticks arrive every 1/30 s, but a fast gun's
   * rounds are closer together than that: carry the remainder of the last
   * interval so 1400 rpm is not quietly rounded down to the tick rate. A gap
   * longer than one interval - the trigger was released - restarts the cycle
   * instead of banking shots up for a burst.
   */
  private scheduleNextFire(p: PlayerState, slot: number, seconds: number): void {
    const previous = p.nextFireAt[slot] ?? 0;
    p.nextFireAt[slot] = (this.now - previous > seconds ? this.now : previous) + seconds;
  }

  private startReload(p: PlayerState): void {
    const def = WEAPONS[p.loadout[p.activeSlot]];
    if (!def || def.slotKind !== 'gun') return;
    const slot = p.activeSlot;
    if (p.reloadEndsAt > this.now) return;
    if (p.ammo[slot] >= def.magSize || p.reserve[slot] <= 0) return;
    p.reloadEndsAt = this.now + def.reloadMs / 1000;
    this.events.push({ type: 'reload', playerId: p.id, weaponId: def.id });
  }

  private finishReload(p: PlayerState): void {
    const def = WEAPONS[p.loadout[p.activeSlot]];
    p.reloadEndsAt = 0;
    if (!def || def.slotKind !== 'gun') return;
    const slot = p.activeSlot;
    const need = def.magSize - p.ammo[slot];
    const take = Math.min(need, p.reserve[slot]);
    if (take <= 0) return;
    p.ammo[slot] += take;
    p.reserve[slot] -= take;
    this.events.push({ type: 'reloaded', playerId: p.id, weaponId: def.id });
  }

  private fireGun(p: PlayerState, def: GunDef, slot: number): void {
    if (p.reloadEndsAt > this.now) return;
    if (p.ammo[slot] <= 0) {
      this.startReload(p);
      return;
    }

    p.ammo[slot]--;
    this.scheduleNextFire(p, slot, 60 / def.rpm);

    if (def.explosive) {
      this.launchRocket(p, def, slot);
      return;
    }

    const pose = cameraPose(p, this.arena);
    const spread = spreadDegFor(def.spreadDeg, p.scoped);
    const targets = this.rewoundTargets(p.id);
    const rays: ShotRay[] = [];
    for (let i = 0; i < def.pellets; i++) {
      const dir = spreadDirection(pose.dir, spread, this.rng);
      const trace = traceShot(pose.origin, dir, def.range, this.arena, targets, p.id);
      const ray: ShotRay = { origin: pose.origin, end: trace.point };
      if (trace.targetId) {
        ray.targetId = trace.targetId;
        if (trace.zone) ray.zone = trace.zone;
        const damage = gunDamage(def, trace.distance, trace.zone);
        this.applyDamage(p, trace.targetId, damage, trace.zone ?? 'torso', trace.point, def.id);
      } else {
        // Rounds bite into the world where they land.
        const chip = this.arena.destruction.carve(trace.point, CHIP_RADIUS, CHIP_CELLS);
        if (chip.length > 0) {
          // A hole can take a wall's footing with it. Sending the exact cells
          // keeps the collapse identical on every client and in practice.
          const fallen = this.arena.destruction.collapse(chip);
          this.events.push({ type: 'chip', at: trace.point, carve: CHIP_RADIUS, collapse: fallen });
        }
      }
      rays.push(ray);
    }

    this.events.push({ type: 'shot', playerId: p.id, weaponId: def.id, rays });
    if (p.ammo[slot] === 0) this.startReload(p);
  }

  /** Bazooka: a slow travelling rocket, not a hitscan shot. */
  private launchRocket(p: PlayerState, def: GunDef, _slot: number): void {
    const blast = def.explosive;
    if (!blast) return;
    const dir = cameraPose(p, this.arena).dir;
    const at = muzzlePosition(p);
    this.projectileId++;
    this.projectiles.push({
      id: this.projectileId,
      ownerId: p.id,
      team: p.team,
      pos: { ...at },
      vel: { x: dir.x * blast.speed, y: dir.y * blast.speed, z: dir.z * blast.speed },
      ttl: ROCKET_TTL,
      weaponId: def.id,
    });
    this.events.push({ type: 'rocket', playerId: p.id, weaponId: def.id, at, dir });
  }

  /**
   * Rockets step in short substeps so a fast one cannot tunnel through a wall
   * between ticks. A direct hit is always lethal; anything else detonates on
   * the surface it struck.
   */
  private stepProjectiles(dt: number): void {
    if (this.projectiles.length === 0) return;
    const alive: Projectile[] = [];

    for (const rocket of this.projectiles) {
      const def = WEAPONS[rocket.weaponId];
      const blast = def && def.slotKind === 'gun' ? def.explosive : undefined;
      rocket.ttl -= dt;
      if (!blast || rocket.ttl <= 0) {
        if (blast) this.explode(rocket, rocket.pos, blast);
        continue;
      }

      const speed = Math.hypot(rocket.vel.x, rocket.vel.y, rocket.vel.z) || 1;
      const dir = { x: rocket.vel.x / speed, y: rocket.vel.y / speed, z: rocket.vel.z / speed };
      const stepLen = speed * dt;
      const steps = Math.max(1, Math.min(8, Math.ceil(stepLen / 0.5)));
      const sub = stepLen / steps;
      let spent = false;

      for (let i = 0; i < steps && !spent; i++) {
        const hit = traceShot(rocket.pos, dir, sub, this.arena, this.players, rocket.ownerId);
        if (hit.targetId) {
          const owner = this.getPlayer(rocket.ownerId);
          if (owner) {
            this.applyDamage(owner, hit.targetId, 9999, hit.zone ?? 'torso', hit.point, rocket.weaponId);
          }
          this.explode(rocket, hit.point, blast);
          spent = true;
        } else if (hit.distance < sub - 1e-3) {
          this.explode(rocket, hit.point, blast);
          spent = true;
        } else {
          rocket.pos = {
            x: rocket.pos.x + dir.x * sub,
            y: rocket.pos.y + dir.y * sub,
            z: rocket.pos.z + dir.z * sub,
          };
        }
      }
      if (!spent) alive.push(rocket);
    }

    this.projectiles = alive;
  }

  /**
   * Blast: carve the crater out of the voxel field, then hurt everyone the blast
   * can reach. Dirt does not stop a blast once it is gone, but a wall that is
   * still standing does.
   */
  private explode(rocket: Projectile, at: Vec3, blast: ExplosiveDef): void {
    const cells = this.arena.destruction.carve(at, blast.carve, BLAST_CELL_CAP);
    const fallen = this.arena.destruction.collapse(cells);
    this.events.push({
      type: 'explosion',
      by: rocket.ownerId,
      weaponId: rocket.weaponId,
      at: { ...at },
      radius: blast.radius,
      carve: blast.carve,
      cells: cells.length,
      collapse: fallen,
    });

    const owner = this.getPlayer(rocket.ownerId);
    if (!owner) return;

    for (const p of this.players) {
      if (!p.alive || p.team === owner.team) continue;
      const chest = { x: p.pos.x, y: p.pos.y + 0.95, z: p.pos.z };
      const d = distance(at, chest);
      if (d > blast.radius) continue;

      const len = Math.max(0.001, d);
      const dir = { x: (chest.x - at.x) / len, y: (chest.y - at.y) / len, z: (chest.z - at.z) / len };
      const blocked = traceShot(at, dir, len, this.arena, [], rocket.ownerId);
      // A blast born inside geometry still counts; only cover between wins.
      if (blocked.distance > 1e-3 && blocked.distance < len - 0.7) continue;

      const falloff = 1 - d / blast.radius;
      this.applyDamage(owner, p.id, Math.max(16, blast.damage * falloff * falloff), 'torso', at, rocket.weaponId);
    }
  }

  private swingMelee(p: PlayerState, def: MeleeDef, slot: number): void {
    this.scheduleNextFire(p, slot, def.swingMs / 1000);
    const pose = cameraPose(p, this.arena);
    const hits = meleeHits(p, this.players, this.arena, def);
    const rays: ShotRay[] = [];
    for (const hit of hits) {
      const damage = def.damage * (hit.zone === 'head' ? def.headshotMultiplier : 1);
      this.applyDamage(p, hit.playerId, damage, hit.zone, hit.point, def.id);
      rays.push({ origin: pose.origin, end: hit.point, targetId: hit.playerId, zone: hit.zone });
    }
    this.events.push({ type: 'shot', playerId: p.id, weaponId: def.id, rays });
  }

  private useHeal(p: PlayerState, def: HealDef, slot: number): void {
    if (p.ammo[slot] <= 0 || p.health >= MAX_HEALTH) return;
    p.ammo[slot]--;
    this.scheduleNextFire(p, slot, def.cooldownMs / 1000);
    const before = p.health;
    p.health = Math.min(MAX_HEALTH, p.health + def.healAmount);
    this.events.push({ type: 'heal', playerId: p.id, amount: p.health - before });
  }

  private applyDamage(
    attacker: PlayerState,
    targetId: string,
    amount: number,
    zone: 'head' | 'torso' | 'legs',
    point: Vec3,
    weaponId: string,
  ): void {
    const target = this.getPlayer(targetId);
    if (!target || !target.alive || target.team === attacker.team) return;

    const damage = Math.round(amount * 10) / 10;
    target.health = Math.max(0, target.health - damage);
    target.lastDamageAt = this.now;
    const killed = target.health <= 0;

    this.events.push({
      type: 'hit',
      playerId: attacker.id,
      targetId: target.id,
      zone,
      damage,
      point,
      killed,
    });

    if (!killed) return;

    target.alive = false;
    target.deaths++;
    // No respawn timer: a round is one life each, and the next round puts
    // everyone back on a spawn at once.
    target.respawnAt = 0;
    target.vel = v3();
    target.sliding = false;
    target.reloadEndsAt = 0;
    attacker.kills++;
    this.score[attacker.team] = (this.score[attacker.team] ?? 0) + 1;
    this.events.push({
      type: 'kill',
      killerId: attacker.id,
      victimId: target.id,
      weaponId,
    });
  }

  private regenerate(p: PlayerState, dt: number): void {
    if (this.now - p.lastDamageAt < MOVE.regenDelay) return;
    if (p.health >= MAX_HEALTH) return;
    p.health = Math.min(MAX_HEALTH, p.health + MOVE.regenRate * dt);
  }
}

function idleInput(p: PlayerState): InputFrame {
  return {
    seq: 0,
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
