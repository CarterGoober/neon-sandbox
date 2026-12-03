import { POSES, type Pose } from './poses';
import type { Vec3 } from './types';

/**
 * Scrap is the one currency, and it comes from playing: a little for every kill,
 * a bonus for a match won. Like wins and kills it lives in the browser - the game
 * has no accounts - so the balance follows the machine, not the callsign.
 */
export const SCRAP_PER_KILL = 10;
export const SCRAP_PER_WIN = 40;

/**
 * The first thing a new player can buy, and the one-time kit that covers it.
 * Cheap enough to be the first purchase, with change left over so the balance
 * visibly moves; the rest of the catalogue keeps its earned-price ladder.
 */
export const STARTER_SKIN_PRICE = 40;
export const STARTER_SKIN_ID = 'recruit';
export const WELCOME_SCRAP = 50;

/** A character skin: a palette swap, not a new model. */
export interface Skin {
  id: string;
  name: string;
  /** Scrap price. Zero is yours from the first visit. */
  price: number;
}

export const STARTER_SKIN: Skin = { id: STARTER_SKIN_ID, name: 'RECRUIT', price: STARTER_SKIN_PRICE };

export const SKINS: readonly Skin[] = [
  { id: 'standard', name: 'STANDARD', price: 0 },
  STARTER_SKIN,
  { id: 'magenta', name: 'MAGENTA', price: 150 },
  { id: 'lime', name: 'LIME', price: 250 },
  { id: 'ice', name: 'ICE', price: 300 },
  { id: 'gold', name: 'GOLD', price: 400 },
];

export function skinById(id: string | null | undefined): Skin {
  return SKINS.find((skin) => skin.id === id) ?? SKINS[0]!;
}

/** Server-side guard: only a skin the catalogue knows may reach a snapshot. */
export function knownSkin(id: unknown): id is string {
  return typeof id === 'string' && SKINS.some((skin) => skin.id === id);
}

/**
 * What each pose costs in scrap. Poses used to unlock on kills alone; a kill
 * count that already reached the old threshold still owns the pose, so nobody
 * loses a trophy they had earned.
 */
export const POSE_PRICES: Record<string, number> = {
  ready: 0,
  crossed: 120,
  salute: 300,
  flex: 650,
};

export function posePrice(pose: Pose): number {
  return POSE_PRICES[pose.id] ?? 0;
}

export function poseOwned(pose: Pose, kills: number, bought: readonly string[]): boolean {
  return posePrice(pose) === 0 || kills >= pose.unlockKills || bought.includes(pose.id);
}

export interface ShopRow {
  id: string;
  kind: 'pose' | 'skin';
  name: string;
  price: number;
  /** Owned by kills, by a purchase, or free from the start. */
  owned: boolean;
  equipped: boolean;
  /** "EQUIPPED", "OWNED", "FREE" or "120 SCRAP". */
  detail: string;
  /** The cheap first purchase the shop points a new profile at. */
  starter: boolean;
}

export interface ShopStockInput {
  kills: number;
  ownedPoses: readonly string[];
  ownedSkins: readonly string[];
  equippedPose: string;
  equippedSkin: string;
}

function detail(price: number, owned: boolean, equipped: boolean): string {
  if (equipped) return 'EQUIPPED';
  if (owned) return 'OWNED';
  return price === 0 ? 'FREE' : `${price} SCRAP`;
}

/** Everything the shop sells, in board order: poses first, then skins. */
export function shopStock(input: ShopStockInput): ShopRow[] {
  const poses = POSES.map((pose): ShopRow => {
    const price = posePrice(pose);
    const owned = poseOwned(pose, input.kills, input.ownedPoses);
    const equipped = owned && input.equippedPose === pose.id;
    return {
      id: pose.id,
      kind: 'pose',
      name: pose.name,
      price,
      owned,
      equipped,
      detail: detail(price, owned, equipped),
      starter: false,
    };
  });
  const skins = SKINS.map((skin): ShopRow => {
    const owned = skin.price === 0 || input.ownedSkins.includes(skin.id);
    const equipped = owned && input.equippedSkin === skin.id;
    const starter = skin.id === STARTER_SKIN_ID;
    return {
      id: skin.id,
      kind: 'skin',
      name: skin.name,
      price: skin.price,
      owned,
      equipped,
      // The wall and the board both say STARTER, so a first visit knows which
      // row the welcome kit is for without a separate tutorial.
      detail: starter && !owned ? `${skin.price} SCRAP · STARTER` : detail(skin.price, owned, equipped),
      starter,
    };
  });
  return [...poses, ...skins];
}

/**
 * The shop is a place in the hall, mirrored across from the armoury: same wall
 * distance from the spawn end, same reading radius, so the two stations read as
 * a pair. The east wall's inner face is x = 23.
 */
export const SHOP = {
  /** Where a body stands to read the shop board. */
  pos: { x: 20.9, y: 0, z: 10 } as Vec3,
  /** How close the body has to be, in metres, for the board to come up. */
  radius: 2.6,
  /**
   * The display plinths: in front of the east wall, one item apart and centred
   * on the reading spot.
   */
  rack: { x: 22.62, spacing: 1.8, height: 1.32 },
} as const;

/** Standing at the shop: a ground-plane test, like the armoury's. */
export function shopAt(pos: Vec3): boolean {
  const dx = pos.x - SHOP.pos.x;
  const dz = pos.z - SHOP.pos.z;
  return dx * dx + dz * dz <= SHOP.radius * SHOP.radius;
}
