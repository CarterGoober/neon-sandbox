import type { WeaponDef } from './types';

/**
 * Every weapon is data. Adding a new gun, blade or heal item means adding an
 * entry here (and, for unlockables, a matching unlock_definition row) - the
 * simulation, HUD and renderer all read from this table.
 */
export const WEAPONS: Record<string, WeaponDef> = {
  rifle: {
    id: 'rifle',
    name: 'VECTOR R1',
    slotKind: 'gun',
    damage: 24,
    rpm: 640,
    pellets: 1,
    spreadDeg: 0.55,
    range: 70,
    falloffStart: 24,
    falloffEnd: 56,
    minDamageScale: 0.55,
    magSize: 30,
    reserve: 150,
    reloadMs: 1500,
    headshotMultiplier: 1.85,
  },
  bazooka: {
    id: 'bazooka',
    name: 'BOOM TUBE',
    slotKind: 'gun',
    damage: 0,
    rpm: 50,
    pellets: 1,
    spreadDeg: 0,
    range: 90,
    falloffStart: 90,
    falloffEnd: 90,
    minDamageScale: 1,
    magSize: 2,
    // Two rockets per match, never reloaded: the tube is spent after the second.
    reserve: 0,
    reloadMs: 0,
    headshotMultiplier: 1,
    matchAmmo: 2,
    explosive: { radius: 4.4, damage: 130, carve: 2.7, speed: 44 },
  },
  shotgun: {
    id: 'shotgun',
    name: 'BREACH 12',
    slotKind: 'gun',
    damage: 12,
    rpm: 75,
    pellets: 9,
    spreadDeg: 5.4,
    range: 28,
    falloffStart: 7,
    falloffEnd: 22,
    minDamageScale: 0.32,
    magSize: 6,
    reserve: 36,
    reloadMs: 2200,
    headshotMultiplier: 1.4,
  },
  blade: {
    id: 'blade',
    name: 'CLEAVER',
    slotKind: 'melee',
    damage: 58,
    range: 2.9,
    arcDeg: 42,
    swingMs: 420,
    headshotMultiplier: 1.5,
  },
  medkit: {
    id: 'medkit',
    name: 'PATCH KIT',
    slotKind: 'heal',
    healAmount: 45,
    charges: 2,
    cooldownMs: 7000,
  },
};

/** Bots keep the classic four: their weapon switching is tuned around it. */
export const DEFAULT_LOADOUT: string[] = ['rifle', 'shotgun', 'blade', 'medkit'];
/** A human carries the tube: two rockets a match is a decision, not a spray. */
export const PLAYER_LOADOUT: string[] = ['rifle', 'bazooka', 'blade', 'medkit'];

export function getWeapon(id: string): WeaponDef | undefined {
  return WEAPONS[id];
}

export function isGun(def: WeaponDef): def is Extract<WeaponDef, { slotKind: 'gun' }> {
  return def.slotKind === 'gun';
}

/** Starting ammo for a slot, derived from its definition. */
export function initialAmmo(def: WeaponDef): { ammo: number; reserve: number } {
  if (def.slotKind === 'gun') {
    if (def.matchAmmo !== undefined) return { ammo: def.matchAmmo, reserve: 0 };
    return { ammo: def.magSize, reserve: def.reserve };
  }
  if (def.slotKind === 'heal') return { ammo: def.charges, reserve: 0 };
  return { ammo: 0, reserve: 0 };
}
