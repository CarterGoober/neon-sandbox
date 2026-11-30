import { createSandboxArena } from '../src/shared/arena';
import type { Arena } from '../src/shared/arena';
import type { BotDifficulty } from '../src/shared/bots';
import { Match } from '../src/shared/match';
import { WEAPONS } from '../src/shared/weapons';
import type { InputFrame } from '../src/shared/types';

/**
 * Difficulty and readability bench (headless, no browser).
 *
 * A. How much pressure each tier puts on a strafing target at 12 m.
 * B. Head-to-head duels between tiers in the real arena.
 * C. Jump and weapon-swap cadence, which is what a spectator actually watches.
 *
 * `npx tsx scripts/difficulty-bench.ts`
 */
const DT = 1 / 30;
const TIERS: BotDifficulty[] = ['easy', 'medium', 'hard'];

function input(partial: Partial<InputFrame>): InputFrame {
  return {
    seq: 0,
    forward: 0,
    right: 0,
    yaw: 0,
    pitch: 0,
    sprint: false,
    jump: false,
    slide: false,
    fire: false,
    reload: false,
    slot: null,
    ...partial,
  };
}

const flat = (): Arena => ({
  ...createSandboxArena(),
  solids: [{ min: { x: -80, y: -2, z: -80 }, max: { x: 80, y: 0, z: 80 } }],
});

function pressure(tier: BotDifficulty, seed: number, moving: boolean) {
  const match = new Match(flat(), seed);
  const bot = match.addPlayer({ id: 'bot', name: 'BOT', team: 1, isBot: true, difficulty: tier });
  const dummy = match.addPlayer({ id: 'dummy', name: 'DUMMY', team: 0 });
  bot.pos = { x: 0, y: 0, z: 0 };
  bot.vel = { x: 0, y: 0, z: 0 };
  dummy.pos = { x: 0, y: 0, z: 12 };
  dummy.vel = { x: 0, y: 0, z: 0 };
  match.drainEvents();
  let hits = 0;
  let damage = 0;
  let shots = 0;
  let firstHit: number | null = null;
  for (let i = 0; i < 30 * 20; i++) {
    const phase = Math.floor(i / 12) % 2 === 0 ? 1 : -1;
    match.setInput('dummy', moving ? input({ right: phase, yaw: Math.PI, sprint: true }) : input({ yaw: Math.PI }));
    match.tick(DT);
    dummy.health = 5000;
    // Hold the shooter at the range being measured; the dummy is the only one
    // that moves, so the accuracy read is not diluted by the bot closing in.
    bot.pos = { x: 0, y: 0, z: 0 };
    bot.vel = { x: 0, y: 0, z: 0 };
    for (const event of match.drainEvents()) {
      if (event.type === 'shot' && event.playerId === 'bot') shots++;
      if (event.type === 'hit' && event.playerId === 'bot') {
        hits++;
        damage += event.damage;
        if (firstHit === null) firstHit = i / 30;
      }
    }
  }
  return { hits, damage, shots, firstHit: firstHit ?? 20, accuracy: hits / Math.max(1, shots) };
}

/**
 * Two tiers over a fixed 120 s window. Matches are best-of-three now, so the
 * window is filled with as many matches as fit and the unit of comparison is
 * matches won, with kills and damage accumulated across them.
 */
function duel(a: BotDifficulty, b: BotDifficulty, seed: number) {
  const budget = 30 * 120;
  let ticks = 0;
  let matches = 0;
  let winsA = 0;
  let winsB = 0;
  let killsA = 0;
  let killsB = 0;
  let damageA = 0;
  let damageB = 0;
  let reloadDeaths = 0;
  let healDeaths = 0;

  while (ticks < budget) {
    const match = new Match(createSandboxArena(), seed + matches * 17);
    const pa = match.addPlayer({ id: 'a', name: 'A', team: 0, isBot: true, difficulty: a });
    const pb = match.addPlayer({ id: 'b', name: 'B', team: 1, isBot: true, difficulty: b });
    match.drainEvents();

    while (match.phase !== 'over' && ticks < budget) {
      match.tick(DT);
      ticks++;
      for (const event of match.drainEvents()) {
        if (event.type === 'hit') {
          if (event.playerId === pa.id) damageA += event.damage;
          else damageB += event.damage;
        }
        if (event.type === 'kill') {
          const victim = event.victimId === pa.id ? pa : pb;
          // Was the loss a trade the bot took while it could not shoot back?
          if (victim.reloadEndsAt > match.now) reloadDeaths++;
          if (WEAPONS[victim.loadout[victim.activeSlot] ?? '']?.slotKind === 'heal') healDeaths++;
        }
      }
    }

    if (match.phase !== 'over') break;
    matches++;
    killsA += pa.kills;
    killsB += pb.kills;
    if (match.roundWins[0] > match.roundWins[1]) winsA++;
    else if (match.roundWins[1] > match.roundWins[0]) winsB++;
  }

  return { killsA, killsB, damageA, damageB, winsA, winsB, matches, reloadDeaths, healDeaths };
}

function readability(tier: BotDifficulty, seed: number) {
  const match = new Match(createSandboxArena(), seed);
  const bots = [
    match.addPlayer({ id: 'a', name: 'A', team: 0, isBot: true, difficulty: tier }),
    match.addPlayer({ id: 'b', name: 'B', team: 1, isBot: true, difficulty: tier }),
  ];
  match.drainEvents();
  const stats = bots.map(() => ({
    jumps: 0,
    airTicks: 0,
    combatSwaps: 0,
    healSwaps: 0,
    rapidSwaps: 0,
    shortestDwell: Infinity,
    slotTicks: [0, 0, 0, 0],
    prevSlot: -1,
    lastSwap: -99,
    jumpGaps: [] as number[],
    lastJump: -99,
  }));
  for (let i = 0; i < 30 * 120; i++) {
    match.tick(DT);
    // Pin health so the pair keeps fighting for the whole window instead of
    // ending the match after two rounds; this measures cadence, not round length.
    for (const bot of bots) {
      bot.health = 5000;
      bot.alive = true;
    }
    for (const event of match.drainEvents()) {
      if (event.type !== 'jump') continue;
      const idx = bots.findIndex((p) => p.id === event.playerId);
      if (idx < 0) continue;
      const s = stats[idx];
      s.jumps++;
      if (s.lastJump > -50) s.jumpGaps.push(i / 30 - s.lastJump);
      s.lastJump = i / 30;
    }
    bots.forEach((bot, idx) => {
      const s = stats[idx];
      if (bot.activeSlot !== s.prevSlot) {
        const nextKind = WEAPONS[bot.loadout[bot.activeSlot] ?? '']?.slotKind;
        const prevKind = s.prevSlot >= 0 ? WEAPONS[bot.loadout[s.prevSlot] ?? '']?.slotKind : undefined;
        const now = i / 30;
        if (nextKind === 'heal' || prevKind === 'heal') s.healSwaps++;
        else s.combatSwaps++;
        if (now - s.lastSwap < 1) s.rapidSwaps++;
        if (s.prevSlot >= 0) s.shortestDwell = Math.min(s.shortestDwell, now - s.lastSwap);
        s.lastSwap = now;
        s.prevSlot = bot.activeSlot;
      }
      if (!bot.alive) return;
      if (!bot.onGround) stats[idx].airTicks++;
      s.slotTicks[bot.activeSlot]++;
    });
  }
  return bots.map((_, idx) => {
    const s = stats[idx];
    const alive = Math.max(1, s.slotTicks.reduce((x, y) => x + y, 0));
    const meanGap = s.jumpGaps.length
      ? s.jumpGaps.reduce((x, y) => x + y, 0) / s.jumpGaps.length
      : 0;
    return {
      jumps: s.jumps,
      airPercent: (100 * s.airTicks) / (30 * 120),
      combatSwaps: s.combatSwaps,
      healSwaps: s.healSwaps,
      rapidSwaps: s.rapidSwaps,
      shortestDwell: Number.isFinite(s.shortestDwell) ? s.shortestDwell : 0,
      riflePercent: (100 * s.slotTicks[0]) / alive,
      meanJumpGap: meanGap,
    };
  });
}

const avg = (xs: number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;
const pad = (n: number, width: number, digits = 1): string => n.toFixed(digits).padStart(width);

console.log('A. pressure on a strafing target at 12 m, 20 s, 3 seeds');
for (const tier of TIERS) {
  const runs = [101, 202, 303].map((seed) => pressure(tier, seed, true));
  console.log(
    `${tier.padEnd(6)}  hits ${pad(avg(runs.map((r) => r.hits)), 5)}` +
      `  damage ${pad(avg(runs.map((r) => r.damage)), 5, 0)}` +
      `  shots ${pad(avg(runs.map((r) => r.shots)), 4, 0)}` +
      `  accuracy ${pad(100 * avg(runs.map((r) => r.accuracy)), 5)}%` +
      `  first hit ${avg(runs.map((r) => r.firstHit)).toFixed(2)}s`,
  );
}

console.log('\nA2. stationary target at 12 m, 20 s, 3 seeds');
for (const tier of TIERS) {
  const runs = [101, 202, 303].map((seed) => pressure(tier, seed, false));
  console.log(
    `${tier.padEnd(6)}  hits ${pad(avg(runs.map((r) => r.hits)), 5)}` +
      `  shots ${pad(avg(runs.map((r) => r.shots)), 4, 0)}` +
      `  accuracy ${pad(100 * avg(runs.map((r) => r.accuracy)), 5)}%` +
      `  first hit ${avg(runs.map((r) => r.firstHit)).toFixed(2)}s`,
  );
}

console.log('\nB. best-of-three head-to-head over 120 s of sim, 6 seeds (matches won)');
for (const [a, b] of [
  ['hard', 'hard'],
  ['medium', 'medium'],
  ['hard', 'medium'],
  ['medium', 'hard'],
  ['medium', 'easy'],
  ['hard', 'easy'],
] as const) {
  const runs = [11, 22, 33, 44, 55, 66].map((seed) => duel(a, b, seed));
  const totalMatches = avg(runs.map((r) => r.matches));
  console.log(
    `${a} vs ${b}:  ${a} won ${avg(runs.map((r) => r.winsA)).toFixed(1)}/${totalMatches.toFixed(1)} matches` +
      `  ·  ${a} ${pad(avg(runs.map((r) => r.killsA)), 4)} kills / ${pad(avg(runs.map((r) => r.damageA)), 4, 0)} dmg` +
      `  ·  ${b} ${pad(avg(runs.map((r) => r.killsB)), 4)} kills / ${pad(avg(runs.map((r) => r.damageB)), 4, 0)} dmg` +
      `  ·  deaths on reload ${pad(avg(runs.map((r) => r.reloadDeaths)), 4)}` +
      `  on heal ${pad(avg(runs.map((r) => r.healDeaths)), 4)}`,
  );
}

console.log('\nC. two bots, real arena, 120 s (per bot, averaged over 3 seeds)');
for (const tier of TIERS) {
  const runs = [7, 8, 9].map((seed) => readability(tier, seed)).flat();
  console.log(
    `${tier.padEnd(6)}  jumps ${pad(avg(runs.map((r) => r.jumps)), 5)}` +
      `  gap ${avg(runs.map((r) => r.meanJumpGap)).toFixed(1)}s` +
      `  air ${pad(avg(runs.map((r) => r.airPercent)), 4)}%` +
      `  combat swaps ${pad(avg(runs.map((r) => r.combatSwaps)), 4)}` +
      `  heal swaps ${pad(avg(runs.map((r) => r.healSwaps)), 3)}` +
      `  rapid(<1s) ${pad(avg(runs.map((r) => r.rapidSwaps)), 3)}` +
      `  rifle ${pad(avg(runs.map((r) => r.riflePercent)), 3, 0)}%`,
  );
}
