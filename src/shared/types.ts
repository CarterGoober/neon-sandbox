export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface Aabb {
  min: Vec3;
  max: Vec3;
  /**
   * Ground that never loses its footing: the floor and the map walls. It can
   * still be shot and carved, but a hole in it never brings anything down.
   */
  fixed?: boolean;
}

export type HitZone = 'head' | 'torso' | 'legs';

/**
 * A match is best-of-three rounds; a round is one life per player.
 * `warmup` is the shared lobby: movement and pose, no damage and no round.
 * `countdown` is the short count-in before a round: frozen on the spawn pads.
 */
export type RoundPhase = 'warmup' | 'countdown' | 'live' | 'intermission' | 'over';

export type SlotKind = 'gun' | 'melee' | 'heal';

export interface ExplosiveDef {
  /** Damage radius in metres. A direct hit is always lethal. */
  radius: number;
  /** Damage at the centre, falling to zero at the rim. */
  damage: number;
  /** Radius of the voxel crater, in metres. */
  carve: number;
  /** Rocket speed in metres per second. */
  speed: number;
}

export interface GunDef {
  id: string;
  name: string;
  slotKind: 'gun';
  damage: number;
  /** Rounds per minute. */
  rpm: number;
  pellets: number;
  /** Cone half-angle in degrees. */
  spreadDeg: number;
  range: number;
  falloffStart: number;
  falloffEnd: number;
  /** Damage multiplier at falloffEnd and beyond. */
  minDamageScale: number;
  magSize: number;
  reserve: number;
  reloadMs: number;
  headshotMultiplier: number;
  /** Rockets: fired as a travelling projectile that explodes on contact. */
  explosive?: ExplosiveDef;
  /** A gun with this many shots gets them once per match and never reloads. */
  matchAmmo?: number;
  /** Match wins needed before this gun can be picked. Absent means starting kit. */
  unlockWins?: number;
}

export interface MeleeDef {
  id: string;
  name: string;
  slotKind: 'melee';
  damage: number;
  range: number;
  /** Half-angle of the swing arc in degrees. */
  arcDeg: number;
  swingMs: number;
  headshotMultiplier: number;
}

export interface HealDef {
  id: string;
  name: string;
  slotKind: 'heal';
  healAmount: number;
  charges: number;
  cooldownMs: number;
}

export type WeaponDef = GunDef | MeleeDef | HealDef;

/**
 * One player tick's worth of intent. In milestone 1 this is produced by the
 * local input sampler and consumed by the local authoritative sim; from
 * milestone 2 the identical struct arrives over the wire.
 */
export interface InputFrame {
  seq: number;
  /** -1..1 */
  forward: number;
  /** -1..1 */
  right: number;
  yaw: number;
  pitch: number;
  sprint: boolean;
  /** Edge: true only on the tick the key went down. */
  jump: boolean;
  /** Edge: true only on the tick the key went down. */
  slide: boolean;
  fire: boolean;
  /** Held: the sights are up (right mouse), which puts the lens in the eye. */
  aim?: boolean;
  /** Edge. */
  reload: boolean;
  /** Edge: requested slot index, or null. */
  slot: number | null;
}

export interface PlayerState {
  id: string;
  name: string;
  team: number;
  isBot: boolean;
  styleId: string;
  /** Lobby pose id. Cosmetic, and replicated so other players see the pick. */
  pose: string;

  pos: Vec3;
  vel: Vec3;
  yaw: number;
  pitch: number;
  /** Sights up: first-person lens and a tighter cone. Replicated for everyone. */
  scoped: boolean;
  onGround: boolean;
  sliding: boolean;
  slideEndsAt: number;
  slideReadyAt: number;

  health: number;
  alive: boolean;
  respawnAt: number;
  lastDamageAt: number;

  kills: number;
  deaths: number;

  /** Four slots: gun, gun, melee, heal by default. */
  loadout: string[];
  activeSlot: number;
  /** Rounds in magazine / melee unused / heal charges. */
  ammo: number[];
  /** Rounds in reserve for guns. */
  reserve: number[];
  reloadEndsAt: number;
  /** Per-slot cooldown timestamp (seconds, sim clock). */
  nextFireAt: number[];
}

export interface ShotRay {
  origin: Vec3;
  end: Vec3;
  targetId?: string;
  zone?: HitZone;
}

export interface Projectile {
  id: number;
  ownerId: string;
  team: number;
  pos: Vec3;
  vel: Vec3;
  /** Seconds of flight left before it self-destructs. */
  ttl: number;
  weaponId: string;
}

export type SimEvent =
  | { type: 'shot'; playerId: string; weaponId: string; rays: ShotRay[] }
  | { type: 'rocket'; playerId: string; weaponId: string; at: Vec3; dir: Vec3 }
  /**
   * A blast: clients carve the same crater from these numbers, no extra data.
   * `collapse` is the exact list of cells that lost their footing, so the
   * falling pieces land the same way on every client.
   */
  | {
      type: 'explosion';
      by: string;
      weaponId: string;
      at: Vec3;
      radius: number;
      carve: number;
      cells: number;
      collapse?: number[];
    }
  /** A bullet chipped the world rather than a player. */
  | { type: 'chip'; at: Vec3; carve: number; collapse?: number[] }
  | {
      type: 'hit';
      playerId: string;
      targetId: string;
      zone: HitZone;
      damage: number;
      point: Vec3;
      killed: boolean;
    }
  | { type: 'kill'; killerId: string; victimId: string; weaponId: string }
  | { type: 'reload'; playerId: string; weaponId: string }
  | { type: 'reloaded'; playerId: string; weaponId: string }
  | { type: 'heal'; playerId: string; amount: number }
  | { type: 'jump'; playerId: string }
  | { type: 'slide'; playerId: string }
  | { type: 'respawn'; playerId: string }
  | { type: 'switch'; playerId: string; slot: number }
  | { type: 'roundStart'; round: number }
  | { type: 'roundEnd'; round: number; winner: number; roundWins: [number, number] }
  | { type: 'matchEnd'; winner: number; roundWins: [number, number] };

export interface Snapshot {
  /** Sim time in seconds. */
  time: number;
  tick: number;
  players: PlayerState[];
  /** Rockets in flight. */
  projectiles: Projectile[];
  /** Eliminations per team, kept for the kill feed and stats. */
  score: [number, number];
  round: number;
  roundWins: [number, number];
  phase: RoundPhase;
  /** Sim time the current phase ends: the break, or the count-in. 0 while live. */
  phaseEndsAt: number;
  /**
   * Every cell already destroyed. Only sent on the first snapshot a client
   * receives (join or reconnect), so a late arrival inherits the battlefield
   * instead of seeing an intact map; afterwards craters come from events.
   */
  destroyed?: number[];
}
