import { createSandboxArena } from '../src/shared/arena';
import type { BotDifficulty } from '../src/shared/bots';
import {
  aimAnglesAt,
  aimsDownSights,
  cameraPose,
  eyePosition,
  gunDamage,
  muzzlePosition,
  pointInAabb,
  spreadDegFor,
  traceShot,
} from '../src/shared/combat';
import { LAG_COMP_MS, Match } from '../src/shared/match';
import {
  BURIAL_PUSH_IN,
  CAMERA_CLEARANCE,
  MIN_STANDOFF,
  burialPushIn,
  burialShot,
  spectateShot,
} from '../src/shared/camera';
import { POSES } from '../src/shared/poses';
import { COUNTDOWN_SECONDS, INTERMISSION_SECONDS, ROUNDS_TO_WIN } from '../src/shared/protocol';
import {
  POSE_PRICES,
  SCRAP_PER_KILL,
  SCRAP_PER_WIN,
  SHOP,
  SKINS,
  STARTER_SKIN_ID,
  STARTER_SKIN_PRICE,
  WELCOME_SCRAP,
  knownSkin,
  poseOwned,
  shopAt,
  shopStock,
} from '../src/shared/shop';
import {
  BURIAL_SECONDS,
  BURIAL_TIMING,
  PIT_VOXELS,
  pitFloor,
  pitState,
} from '../src/shared/burial';
import { MOVE, stepMovement } from '../src/shared/movement';
import { CHIP_CELLS, CHIP_RADIUS, Destruction } from '../src/shared/destruction';
import { GUN_LADDER, isUnlocked, nextGun, nextUnlock } from '../src/shared/unlocks';
import { PLAYER_LOADOUT, WEAPONS } from '../src/shared/weapons';
import {
  addOwnedPose,
  bankScrap,
  banksWin,
  claimWelcomeScrap,
  readOwnedPoses,
  readScrap,
  spendScrap,
} from '../src/client/profile';
import { ARMOURY, armouryAt, armouryBoard } from '../src/shared/armoury';
import { QUEUE_STATIONS } from '../src/shared/stations';
import type { Arena } from '../src/shared/arena';
import type { Aabb, HitZone, InputFrame, PlayerState, Vec3 } from '../src/shared/types';

/**
 * Headless checks against the authoritative simulation (no browser):
 * rate limiting, hitscan damage, kill -> score, bot movement and bot damage.
 */
const DT = 1 / 30;
const results: Array<[string, boolean, string]> = [];

function check(name: string, ok: boolean, detail: string): void {
  results.push([name, ok, detail]);
}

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

// --- Scenario A: held trigger, human target standing still in the open ---
{
  const arena = createSandboxArena();
  const match = new Match(arena, 11);
  const shooter = match.addPlayer({ id: 'shooter', name: 'SHOOTER', team: 0 });
  const target = match.addPlayer({ id: 'target', name: 'TARGET', team: 1 });

  shooter.pos = { x: 0, y: 0, z: 18 };
  shooter.vel = { x: 0, y: 0, z: 0 };
  shooter.yaw = 0;
  target.pos = { x: 0, y: 0, z: 10 };
  target.vel = { x: 0, y: 0, z: 0 };
  target.yaw = Math.PI;

  match.drainEvents();

  let shotsInFirstSecond = 0;
  let totalShots = 0;
  let hits = 0;
  let damage = 0;
  let reloadStarted = false;

  // 4.5 s is long enough to empty a 30-round magazine and start the reload.
  for (let i = 0; i < 30 * 4.5; i++) {
    // Aim the crosshair at the target's chest, exactly as a player would.
    const aim = aimAnglesAt(shooter, { x: target.pos.x, y: target.pos.y + 1.05, z: target.pos.z }, arena);
    match.setInput('shooter', input({ yaw: aim.yaw, pitch: aim.pitch, fire: true }));
    match.setInput('target', input({ yaw: Math.PI }));
    match.tick(DT);
    // Keep the dummy standing: a kill would end the round and stop the clock on
    // the fire-rate and magazine measurements this scenario exists for.
    target.health = 5000;
    target.alive = true;
    for (const event of match.drainEvents()) {
      if (event.type === 'shot' && event.playerId === 'shooter') {
        totalShots++;
        if (i < 30) shotsInFirstSecond++;
      }
      if (event.type === 'hit' && event.playerId === 'shooter') {
        hits++;
        damage += event.damage;
      }
      if (event.type === 'reload' && event.playerId === 'shooter') reloadStarted = true;
    }
  }

  // 640 rpm over one second is ~10.7 rounds; a client spamming fire every tick
  // (30/s) must not get more than that.
  check('fire rate limited to weapon rpm', shotsInFirstSecond >= 8 && shotsInFirstSecond <= 12, `${shotsInFirstSecond} shots in the first 1.0s (rifle 640 rpm)`);
  check('hitscan registers damage', hits > 0 && damage > 0, `${hits} hits, ${damage} damage at 8 m`);
  check('magazine empties and auto-reloads', reloadStarted, `${totalShots} shots fired, reload started: ${reloadStarted}`);
  check('shooter unharmed by own shots', shooter.health === 100, `shooter health ${shooter.health}`);
}

// --- Lag compensation is opt-in: practice runs the same Match locally, and a
// global rewind made every bot-practice shot miss the body on screen ---
{
  // Open ground: the crate-and-dais arena would block the test shot and say
  // nothing about the rewind.
  const fireAtLiveBody = (lagCompMs: number): boolean => {
    const arena: Arena = {
      ...createSandboxArena(),
      solids: [{ min: { x: -80, y: -2, z: -80 }, max: { x: 80, y: 0, z: 80 } }],
    };
    const match = new Match(arena, 31, undefined, lagCompMs);
    const shooter = match.addPlayer({ id: 'shooter', name: 'SHOOTER', team: 0 });
    const target = match.addPlayer({ id: 'target', name: 'TARGET', team: 1 });
    shooter.pos = { x: 0, y: 0, z: 10 };
    shooter.vel = { x: 0, y: 0, z: 0 };
    shooter.yaw = 0;
    target.pos = { x: 0, y: 0, z: 4 };
    target.vel = { x: 0, y: 0, z: 0 };
    target.yaw = Math.PI;

    // Fill the history with the target standing at x = 0 ...
    for (let i = 0; i < 10; i++) {
      match.setInput('shooter', input({ yaw: 0 }));
      match.setInput('target', input({ yaw: Math.PI }));
      match.tick(DT);
    }
    // ... then put it somewhere else and aim at where it is now.
    target.pos = { x: 2, y: 0, z: 4 };
    target.vel = { x: 0, y: 0, z: 0 };
    const aim = aimAnglesAt(shooter, { x: target.pos.x, y: target.pos.y + 1.05, z: target.pos.z }, arena);
    match.drainEvents();
    match.setInput('shooter', input({ yaw: aim.yaw, pitch: aim.pitch, fire: true }));
    match.setInput('target', input({ yaw: Math.PI }));
    match.tick(DT);

    return match
      .drainEvents()
      .some((event) => event.type === 'hit' && event.playerId === 'shooter' && event.targetId === 'target');
  };

  check(
    'a local shot hits the body on screen, not a rewound one',
    fireAtLiveBody(0),
    'practice match, no rewind',
  );
  check(
    'a networked shot is resolved against the rewound body',
    !fireAtLiveBody(LAG_COMP_MS),
    `aim at the live body, resolve ${LAG_COMP_MS} ms back`,
  );
}

// --- Scenario A2: a kill is counted, and it ends the round ---
{
  const arena = createSandboxArena();
  const match = new Match(arena, 12);
  const shooter = match.addPlayer({ id: 'shooter', name: 'SHOOTER', team: 0 });
  const target = match.addPlayer({ id: 'target', name: 'TARGET', team: 1 });
  shooter.pos = { x: 0, y: 0, z: 18 };
  shooter.vel = { x: 0, y: 0, z: 0 };
  shooter.yaw = 0;
  target.pos = { x: 0, y: 0, z: 10 };
  target.vel = { x: 0, y: 0, z: 0 };
  target.yaw = Math.PI;
  match.drainEvents();

  let kills = 0;
  for (let i = 0; i < 30 * 3 && match.phase === 'live'; i++) {
    const aim = aimAnglesAt(shooter, { x: target.pos.x, y: target.pos.y + 1.05, z: target.pos.z }, arena);
    match.setInput('shooter', input({ yaw: aim.yaw, pitch: aim.pitch, fire: true }));
    match.setInput('target', input({ yaw: Math.PI }));
    match.tick(DT);
    for (const event of match.drainEvents()) if (event.type === 'kill') kills++;
  }

  check(
    'a kill awards score and ends the round',
    kills === 1 && match.score[0] === 1 && match.phase === 'intermission',
    `${kills} kills, score ${match.score[0]}-${match.score[1]}, phase ${match.phase}`,
  );
}

// --- Scenario B: bot behaviour, movement and damage ---
{
  const arena = createSandboxArena();
  const match = new Match(arena, 23);
  const human = match.addPlayer({ id: 'human', name: 'HUMAN', team: 0 });
  const bot = match.addPlayer({ id: 'bot', name: 'BOT', team: 1, isBot: true });

  // Down the open lane beside the north spawn screen, which would otherwise
  // sit between the two bodies and hide them from each other.
  human.pos = { x: 10, y: 0, z: 18 };
  human.vel = { x: 0, y: 0, z: 0 };
  bot.pos = { x: 10, y: 0, z: 12 };
  bot.vel = { x: 0, y: 0, z: 0 };

  const start = { x: bot.pos.x, z: bot.pos.z };
  const humanStartHealth = human.health;
  let botShots = 0;
  let playerHits = 0;

  match.drainEvents();
  for (let i = 0; i < 30 * 4; i++) {
    match.setInput('human', input({ yaw: 0 }));
    match.tick(DT);
    for (const event of match.drainEvents()) {
      if (event.type === 'shot' && event.playerId === 'bot') botShots++;
      if (event.type === 'hit' && event.targetId === 'human') playerHits++;
    }
  }

  const botMoved = Math.hypot(bot.pos.x - start.x, bot.pos.z - start.z);
  check('bot moves through the arena', botMoved > 0.5, `bot travelled ${botMoved.toFixed(2)} m in 4s`);
  check('bot fires at the player', botShots > 0, `${botShots} bot shots`);
  check('bot damage reaches the player', playerHits > 0 && human.health < humanStartHealth, `${playerHits} hits, player health ${human.health.toFixed(1)}`);
}

// --- Scenario B2: the spawn screen does not wall the bot into its own room ---
{
  const arena = createSandboxArena();
  const match = new Match(arena, 5);
  match.addPlayer({ id: 'you', name: 'YOU', team: 0 });
  const bot = match.addPlayer({ id: 'bot', name: 'BOT', team: 1, isBot: true, difficulty: 'medium' });
  match.beginCountdown();
  for (let i = 0; i < Math.ceil((COUNTDOWN_SECONDS + 0.2) * 30); i++) match.tick(DT);

  // There is nothing to shoot at from behind the wall, so the bot has to walk
  // out around the end of it instead of pacing in front of it.
  let leftAt = -1;
  for (let i = 0; i < 30 * 6 && leftAt < 0; i++) {
    match.tick(DT);
    if (Math.abs(bot.pos.z) < 12.5) leftAt = i / 30;
  }
  check(
    'a bot walks out from behind its spawn screen',
    leftAt >= 0 && leftAt < 4,
    leftAt >= 0 ? `out of the spawn room after ${leftAt.toFixed(1)} s` : 'still inside after 6 s',
  );
}

// --- Scenario C: a wall at your back is not a shooting gallery ---
{
  const arena = createSandboxArena();
  const match = new Match(arena, 7);
  const shooter = match.addPlayer({ id: 'wall', name: 'WALL', team: 0 });
  const target = match.addPlayer({ id: 'open', name: 'OPEN', team: 1 });

  // Backed up to the west wall, facing into the arena. The camera sits 3.35 m
  // behind the shoulder, which used to put it inside the wall.
  shooter.pos = { x: -20.5, y: 0, z: 6 };
  shooter.vel = { x: 0, y: 0, z: 0 };
  shooter.yaw = -Math.PI / 2;
  shooter.pitch = 0;
  target.pos = { x: -16, y: 0, z: 6 };
  target.vel = { x: 0, y: 0, z: 0 };
  target.yaw = Math.PI / 2;

  const pose = cameraPose(shooter, arena);
  const buried = arena.solids.some((solid) => pointInAabb(pose.origin, solid));
  check(
    'camera stays out of the wall at your back',
    !buried,
    `shot origin x=${pose.origin.x.toFixed(2)} (west wall face at -23.00)`,
  );

  // A legitimately open target must still be hittable after the pull-in.
  const aim = aimAnglesAt(shooter, { x: target.pos.x, y: target.pos.y + 1.05, z: target.pos.z }, arena);
  const aimed = cameraPose({ ...shooter, yaw: aim.yaw, pitch: aim.pitch }, arena);
  const openShot = traceShot(aimed.origin, aimed.dir, 60, arena, match.players, shooter.id);
  check('open target still takes damage', openShot.targetId === 'open', `hit ${openShot.targetId ?? 'nothing'} at ${openShot.distance.toFixed(2)} m`);

  // A ray that begins inside a solid must be swallowed by it, never reach a
  // player on the far side. This is the rule that closes the cover exploit.
  const origin: Vec3 = { x: 8.5, y: 0.9, z: 8.5 };
  target.pos = { x: 8.5, y: 0, z: 12 };
  target.sliding = false;
  const through = traceShot(origin, { x: 0, y: 0, z: 1 }, 60, arena, match.players, shooter.id);
  check(
    'shot born inside a crate cannot cross it',
    through.targetId === undefined && through.distance === 0,
    `target ${through.targetId ?? 'none'}, distance ${through.distance.toFixed(2)} m`,
  );

  // Fuzz the invariant: no spawn position near any wall, at any yaw, may put
  // the shot origin inside geometry.
  let offenders = 0;
  for (const spawn of arena.spawns) {
    for (let i = 0; i < 72; i++) {
      const yaw = (i / 72) * Math.PI * 2;
      shooter.pos = { ...spawn.pos };
      shooter.yaw = yaw;
      shooter.pitch = (i % 6) * 0.4 - 1.0;
      const p = cameraPose(shooter, arena);
      if (arena.solids.some((solid) => pointInAabb(p.origin, solid))) offenders++;
    }
  }
  check('shot origin never starts inside geometry', offenders === 0, `${arena.spawns.length * 72} poses tested, ${offenders} inside solids`);
}

// --- Scenario D: a client that goes quiet must stop acting ---
{
  const arena = createSandboxArena();
  const match = new Match(arena, 23);
  const player = match.addPlayer({ id: 'quiet', name: 'QUIET', team: 0 });
  match.addPlayer({ id: 'other', name: 'OTHER', team: 1 });
  player.pos = { x: 0, y: 0, z: 16 };
  player.vel = { x: 0, y: 0, z: 0 };
  player.yaw = 0;
  player.pitch = 0;
  match.drainEvents();

  let seq = 0;
  const run = (ticks: number, frame?: Partial<InputFrame>): void => {
    for (let i = 0; i < ticks; i++) {
      if (frame) match.setInput('quiet', input({ seq: ++seq, yaw: player.yaw, ...frame }));
      match.tick(1 / 30);
    }
  };

  const startX = player.pos.x;
  const startZ = player.pos.z;
  run(15, { forward: 1, fire: true });
  const walked = Math.hypot(player.pos.x - startX, player.pos.z - startZ);

  // The frames stop here. The timeout and the slide to a stop both happen in
  // this window, so measure what happens strictly after it.
  run(20);
  match.drainEvents();
  const restX = player.pos.x;
  const restZ = player.pos.z;
  run(30);
  const drift = Math.hypot(player.pos.x - restX, player.pos.z - restZ);
  const shots = match.drainEvents().filter((event) => event.type === 'shot').length;
  check(
    'a client that stops sending input stops moving and firing',
    walked > 1 && drift < 0.1 && shots === 0,
    `walked ${walked.toFixed(1)} m, then ${drift.toFixed(2)} m and ${shots} shots over the next second`,
  );
}

// --- Scenario E: movement is direction-aware and a slide keeps the run ---
{
  const flat: Arena = {
    ...createSandboxArena(),
    solids: [{ min: { x: -80, y: -2, z: -80 }, max: { x: 80, y: 0, z: 80 } }],
  };

  const fresh = (): PlayerState => {
    const match = new Match(flat, 5);
    const p = match.addPlayer({ id: 'runner', name: 'RUNNER', team: 0 });
    p.pos = { x: 0, y: 0, z: 0 };
    p.vel = { x: 0, y: 0, z: 0 };
    p.yaw = 0;
    return p;
  };
  const drive = (p: PlayerState, ticks: number, frame: Partial<InputFrame>, from = 0): number => {
    let t = from;
    for (let i = 0; i < ticks; i++) {
      t += DT;
      stepMovement(p, input(frame), flat, DT, t);
    }
    return t;
  };
  const speedOf = (p: PlayerState): number => Math.hypot(p.vel.x, p.vel.z);

  // 1.2 s is long enough to settle on the top speed for each heading.
  const forward = fresh();
  drive(forward, 36, { forward: 1, sprint: true });
  const sideways = fresh();
  drive(sideways, 36, { right: 1, sprint: true });
  const backwards = fresh();
  drive(backwards, 36, { forward: -1, sprint: true });
  check(
    'forward, strafe and backpedal have distinct top speeds',
    speedOf(forward) > speedOf(sideways) && speedOf(sideways) > speedOf(backwards) && speedOf(backwards) > 0,
    `forward ${speedOf(forward).toFixed(2)} > strafe ${speedOf(sideways).toFixed(2)} > back ${speedOf(backwards).toFixed(2)} m/s`,
  );

  // Holding slide from a standstill must never start one: the burst is earned.
  const standstill = fresh();
  let easySlides = 0;
  for (let i = 0; i < 3; i++) {
    stepMovement(standstill, input({ forward: 1, sprint: true, slide: true }), flat, DT, (i + 1) * DT);
    if (standstill.sliding) easySlides++;
  }
  check(
    'a slide needs sprint momentum to start',
    easySlides === 0,
    `${easySlides} slides started from a standstill in 0.1s (speed ${speedOf(standstill).toFixed(2)} m/s)`,
  );

  // Sprint for 0.4 s, then hold the opposite direction and slide on that tick:
  // the slide must keep travelling the way the run was going.
  const runner = fresh();
  const t = drive(runner, 12, { forward: 1, sprint: true });
  const runDir = { x: runner.vel.x, z: runner.vel.z };
  const runSpeed = speedOf(runner);
  stepMovement(runner, input({ forward: 1, sprint: true, yaw: Math.PI, slide: true }), flat, DT, t + DT);
  const slideSpeed = speedOf(runner);
  const kept =
    runSpeed > 1e-4 && slideSpeed > 1e-4
      ? (runner.vel.x * runDir.x + runner.vel.z * runDir.z) / (runSpeed * slideSpeed)
      : 0;
  check(
    'a slide keeps the direction you were running',
    runner.sliding && kept > 0.9 && slideSpeed > runSpeed,
    `direction retained ${kept.toFixed(2)}, run ${runSpeed.toFixed(2)} -> slide ${slideSpeed.toFixed(2)} m/s`,
  );

  // The gate sits between a sprint strafe (8.45 m/s) and a sprint backpedal
  // (5.95 m/s), so running sideways still earns a slide while retreating never
  // does. This pins the 8.16 m/s threshold from both sides.
  const strafing = fresh();
  const strafeT = drive(strafing, 36, { right: 1, sprint: true });
  const strafeRun = speedOf(strafing);
  stepMovement(strafing, input({ right: 1, sprint: true, slide: true }), flat, DT, strafeT + DT);
  check(
    'a full sprint strafe can slide',
    strafing.sliding && strafeRun >= MOVE.slideMinSpeed,
    `strafe ${strafeRun.toFixed(2)} m/s vs gate ${MOVE.slideMinSpeed.toFixed(2)}, sliding ${strafing.sliding}`,
  );

  const retreating = fresh();
  const retreatT = drive(retreating, 36, { forward: -1, sprint: true });
  const retreatRun = speedOf(retreating);
  stepMovement(retreating, input({ forward: -1, sprint: true, slide: true }), flat, DT, retreatT + DT);
  check(
    'a sprint backpedal cannot slide',
    !retreating.sliding && retreatRun < MOVE.slideMinSpeed,
    `backpedal ${retreatRun.toFixed(2)} m/s vs gate ${MOVE.slideMinSpeed.toFixed(2)}, sliding ${retreating.sliding}`,
  );
}

// --- Scenario F: the bots actually play, and only with what they can see ---
{
  const flat: Arena = {
    ...createSandboxArena(),
    solids: [{ min: { x: -80, y: -2, z: -80 }, max: { x: 80, y: 0, z: 80 } }],
  };

  // A strafing target keeps its health topped up so the bout lasts long enough
  // to measure aim instead of ending in the first three hits.
  const arena = flat;
  const match = new Match(arena, 77);
  const bot = match.addPlayer({ id: 'bot', name: 'BOT', team: 1, isBot: true });
  const dummy = match.addPlayer({ id: 'dummy', name: 'DUMMY', team: 0 });
  bot.pos = { x: 0, y: 0, z: 0 };
  bot.vel = { x: 0, y: 0, z: 0 };
  dummy.pos = { x: 0, y: 0, z: 12 };
  dummy.vel = { x: 0, y: 0, z: 0 };
  match.drainEvents();

  let strafeHits = 0;
  for (let i = 0; i < 30 * 10; i++) {
    const phase = Math.floor(i / 12) % 2 === 0 ? 1 : -1;
    match.setInput('dummy', input({ right: phase, yaw: Math.PI, sprint: true }));
    match.tick(DT);
    dummy.health = 5000;
    for (const event of match.drainEvents()) {
      if (event.type === 'hit' && event.playerId === 'bot') strafeHits++;
    }
  }
  check(
    'bot leads a sprinting, strafing target',
    strafeHits >= 2,
    `${strafeHits} hits in 10s against a target moving at 8.4 m/s`,
  );

  // Emptying the magazine has to lead to a reload rather than a bot that just
  // stops shooting.
  // A rifle-only loadout keeps the bot on one magazine, so the check measures
  // reload management rather than weapon switching.
  const match2 = new Match(arena, 91);
  const bot2 = match2.addPlayer({
    id: 'bot',
    name: 'BOT',
    team: 1,
    isBot: true,
    loadout: ['rifle', 'rifle', 'rifle', 'rifle'],
  });
  const sink = match2.addPlayer({ id: 'sink', name: 'SINK', team: 0 });
  bot2.pos = { x: 0, y: 0, z: 0 };
  bot2.vel = { x: 0, y: 0, z: 0 };
  sink.pos = { x: 0, y: 0, z: 10 };
  sink.vel = { x: 0, y: 0, z: 0 };
  match2.drainEvents();
  let reloads = 0;
  let botShots = 0;
  for (let i = 0; i < 30 * 8; i++) {
    match2.setInput('sink', input({ yaw: Math.PI }));
    match2.tick(DT);
    sink.health = 5000;
    for (const event of match2.drainEvents()) {
      if (event.type === 'reload' && event.playerId === 'bot') reloads++;
      if (event.type === 'shot' && event.playerId === 'bot') botShots++;
    }
  }
  check(
    'bot empties a magazine and reloads',
    botShots > 20 && reloads >= 1,
    `${botShots} shots, ${reloads} reloads in 8s`,
  );

  // Point blank: the blade should come out instead of holding the rifle.
  const match3 = new Match(arena, 13);
  const bot3 = match3.addPlayer({ id: 'bot', name: 'BOT', team: 1, isBot: true });
  const close = match3.addPlayer({ id: 'close', name: 'CLOSE', team: 0 });
  bot3.pos = { x: 0, y: 0, z: 0 };
  bot3.vel = { x: 0, y: 0, z: 0 };
  close.pos = { x: 0, y: 0, z: 2.4 };
  close.vel = { x: 0, y: 0, z: 0 };
  match3.drainEvents();
  let bladeSwings = 0;
  for (let i = 0; i < 30 * 3; i++) {
    match3.setInput('close', input({ yaw: 0 }));
    match3.tick(DT);
    close.health = 5000;
    for (const event of match3.drainEvents()) {
      if (event.type === 'shot' && event.playerId === 'bot' && event.weaponId === 'blade') bladeSwings++;
    }
  }
  check('bot draws the blade at point blank', bladeSwings >= 1, `${bladeSwings} blade swings inside 2.4 m`);

  // A long chase is where the slide earns its place: the bot must use the same
  // sprint-speed gate a player does, not a private shortcut.
  const match4 = new Match(arena, 5);
  const bot4 = match4.addPlayer({ id: 'bot', name: 'BOT', team: 1, isBot: true });
  const far = match4.addPlayer({ id: 'far', name: 'FAR', team: 0 });
  bot4.pos = { x: 0, y: 0, z: 0 };
  bot4.vel = { x: 0, y: 0, z: 0 };
  far.pos = { x: 0, y: 0, z: 27 };
  far.vel = { x: 0, y: 0, z: 0 };
  match4.drainEvents();
  let botSlides = 0;
  for (let i = 0; i < 30 * 6; i++) {
    match4.setInput('far', input({ yaw: Math.PI }));
    match4.tick(DT);
    far.health = 5000;
    for (const event of match4.drainEvents()) {
      if (event.type === 'slide' && event.playerId === 'bot') botSlides++;
    }
  }
  check('bot slides to close a long gap', botSlides >= 1, `${botSlides} slides while chasing from 27 m`);

  // Hurt and out of the fight: the patch kit should come out.
  const match5 = new Match(arena, 21);
  const bot5 = match5.addPlayer({ id: 'bot', name: 'BOT', team: 1, isBot: true });
  const other = match5.addPlayer({ id: 'other', name: 'OTHER', team: 0 });
  bot5.pos = { x: 0, y: 0, z: 0 };
  bot5.vel = { x: 0, y: 0, z: 0 };
  other.pos = { x: 0, y: 0, z: 30 };
  other.vel = { x: 0, y: 0, z: 0 };
  match5.drainEvents();
  let heals = 0;
  for (let i = 0; i < 30 * 3; i++) {
    match5.setInput('other', input({ yaw: Math.PI }));
    match5.tick(DT);
    bot5.health = 40;
    for (const event of match5.drainEvents()) {
      if (event.type === 'heal' && event.playerId === 'bot') heals++;
    }
  }
  check('bot patches up when hurt and out of the fight', heals >= 1, `${heals} heals at 40 HP`);

  // Cover is cover: with a full-width wall between them the bot cannot see the
  // target, so it must not fire a single round.
  const walled: Arena = {
    ...flat,
    solids: [...flat.solids, { min: { x: -40, y: 0, z: 4.5 }, max: { x: 40, y: 6, z: 5.5 } }],
  };
  const match6 = new Match(walled, 33);
  const bot6 = match6.addPlayer({ id: 'bot', name: 'BOT', team: 1, isBot: true });
  const hidden = match6.addPlayer({ id: 'hidden', name: 'HIDDEN', team: 0 });
  bot6.pos = { x: 0, y: 0, z: 0 };
  bot6.vel = { x: 0, y: 0, z: 0 };
  hidden.pos = { x: 0, y: 0, z: 10 };
  hidden.vel = { x: 0, y: 0, z: 0 };
  match6.drainEvents();
  let blindShots = 0;
  for (let i = 0; i < 30 * 1.2; i++) {
    match6.setInput('hidden', input({ yaw: Math.PI }));
    match6.tick(DT);
    hidden.health = 5000;
    for (const event of match6.drainEvents()) {
      if (event.type === 'shot' && event.playerId === 'bot') blindShots++;
    }
  }
  // Positive control: same bot, same distance, wall behind the target instead
  // of between them. Both are reset so the control measures visibility only.
  bot6.pos = { x: 0, y: 0, z: 0 };
  bot6.vel = { x: 0, y: 0, z: 0 };
  hidden.pos = { x: 0, y: 0, z: 2 };
  hidden.vel = { x: 0, y: 0, z: 0 };
  let openShots = 0;
  for (let i = 0; i < 30 * 2; i++) {
    match6.setInput('hidden', input({ yaw: Math.PI }));
    match6.tick(DT);
    hidden.health = 5000;
    for (const event of match6.drainEvents()) {
      if (event.type === 'shot' && event.playerId === 'bot') openShots++;
    }
  }
  check(
    'bot never fires through cover, and does fire when clear',
    blindShots === 0 && openShots > 0,
    `${blindShots} shots at a walled target, ${openShots} once it was visible`,
  );

  // Two bots in the real arena have to fight a whole best-of-three, not just
  // orbit and trade one shot.
  const duelArena = createSandboxArena();
  const duel = new Match(duelArena, 404);
  const red = duel.addPlayer({ id: 'red', name: 'RED', team: 0, isBot: true });
  const cyan = duel.addPlayer({ id: 'cyan', name: 'CYAN', team: 1, isBot: true });
  const redStart = { x: red.pos.x, z: red.pos.z };
  const cyanStart = { x: cyan.pos.x, z: cyan.pos.z };
  let botKills = 0;
  let rounds = 0;
  let redMoved = 0;
  let cyanMoved = 0;
  duel.drainEvents();
  for (let i = 0; i < 30 * 150 && duel.phase !== 'over'; i++) {
    duel.tick(DT);
    redMoved = Math.max(redMoved, Math.hypot(red.pos.x - redStart.x, red.pos.z - redStart.z));
    cyanMoved = Math.max(cyanMoved, Math.hypot(cyan.pos.x - cyanStart.x, cyan.pos.z - cyanStart.z));
    for (const event of duel.drainEvents()) {
      if (event.type === 'kill') botKills++;
      if (event.type === 'roundEnd') rounds++;
    }
  }
  check(
    'two bots play a best-of-three to the end',
    duel.phase === 'over' &&
      rounds >= 2 &&
      rounds <= 3 &&
      Math.max(duel.roundWins[0], duel.roundWins[1]) === ROUNDS_TO_WIN &&
      botKills >= 2 &&
      redMoved > 2 &&
      cyanMoved > 2,
    `${duel.roundWins.join('-')} after ${rounds} rounds, ${botKills} kills` +
      ` (moved ${redMoved.toFixed(1)} / ${cyanMoved.toFixed(1)} m)`,
  );

  // Jumping has to be something you can actually watch it do, not a code path
  // that never fires in a real fight.
  const jumpMatch = new Match(flat, 71);
  const jumper = jumpMatch.addPlayer({ id: 'jumper', name: 'JUMPER', team: 1, isBot: true });
  const shooter = jumpMatch.addPlayer({ id: 'shooter', name: 'SHOOTER', team: 0 });
  jumper.pos = { x: 0, y: 0, z: 0 };
  jumper.vel = { x: 0, y: 0, z: 0 };
  shooter.pos = { x: 0, y: 0, z: 6 };
  shooter.vel = { x: 0, y: 0, z: 0 };
  jumpMatch.drainEvents();
  let jumps = 0;
  for (let i = 0; i < 30 * 4; i++) {
    const aim = aimAnglesAt(shooter, { x: jumper.pos.x, y: jumper.pos.y + 1.05, z: jumper.pos.z }, flat);
    jumpMatch.setInput('shooter', input({ yaw: aim.yaw, pitch: aim.pitch, fire: true }));
    jumpMatch.tick(DT);
    jumper.health = 5000;
    for (const event of jumpMatch.drainEvents()) {
      if (event.type === 'jump' && event.playerId === 'jumper') jumps++;
    }
  }
  check('bot jumps to break the aim line', jumps >= 1, `${jumps} jumps under fire in 4s`);

  // And a weapon swap has to last long enough to be a decision, not a flicker.
  const swapMatch = new Match(flat, 83);
  const picker = swapMatch.addPlayer({ id: 'picker', name: 'PICKER', team: 1, isBot: true });
  const swapperTarget = swapMatch.addPlayer({ id: 'post', name: 'POST', team: 0 });
  picker.pos = { x: 0, y: 0, z: 0 };
  picker.vel = { x: 0, y: 0, z: 0 };
  swapperTarget.pos = { x: 0, y: 0, z: 6 };
  swapperTarget.vel = { x: 0, y: 0, z: 0 };
  swapMatch.drainEvents();
  const shotgunSlot = picker.loadout.indexOf('shotgun');
  let shotgunTicks = 0;
  for (let i = 0; i < 30 * 2; i++) {
    swapMatch.setInput('post', input({ yaw: 0 }));
    swapMatch.tick(DT);
    swapperTarget.health = 5000;
    if (picker.activeSlot === shotgunSlot) shotgunTicks++;
    swapMatch.drainEvents();
  }
  check(
    'bot switches to its close-range weapon and keeps it out',
    shotgunSlot >= 0 && shotgunTicks >= 10,
    `${shotgunTicks} of 60 ticks holding the shotgun at 6 m`,
  );

  // Difficulty has to reach the brain, and the tiers have to actually separate:
  // a stationary target at 12 m is the cleanest read on reaction time and aim.
  const againstPost = (tier: BotDifficulty, seed: number) => {
    const m = new Match(flat, seed);
    const shooterBot = m.addPlayer({ id: 'bot', name: 'BOT', team: 1, isBot: true, difficulty: tier });
    const post = m.addPlayer({ id: 'post', name: 'POST', team: 0 });
    shooterBot.pos = { x: 0, y: 0, z: 0 };
    shooterBot.vel = { x: 0, y: 0, z: 0 };
    post.pos = { x: 0, y: 0, z: 12 };
    post.vel = { x: 0, y: 0, z: 0 };
    m.drainEvents();
    let hits = 0;
    let shots = 0;
    let firstHit = -1;
    for (let i = 0; i < 30 * 20; i++) {
      m.setInput('post', input({ yaw: Math.PI }));
      m.tick(DT);
      post.health = 5000;
      // Hold the shooter at the measured range: this is a read on aim at 12 m,
      // not on how fast the brain closes the gap.
      shooterBot.pos = { x: 0, y: 0, z: 0 };
      shooterBot.vel = { x: 0, y: 0, z: 0 };
      for (const event of m.drainEvents()) {
        if (event.type === 'shot' && event.playerId === 'bot') shots++;
        if (event.type !== 'hit' || event.playerId !== 'bot') continue;
        hits++;
        if (firstHit < 0) firstHit = i / 30;
      }
    }
    return { hits, shots, firstHit };
  };
  // One seed is noisy for shot counts, so each tier is averaged over three.
  const measure = (tier: BotDifficulty) => {
    const runs = [909, 910, 911].map((seed) => againstPost(tier, seed));
    return {
      hits: (runs[0].hits + runs[1].hits + runs[2].hits) / 3,
      shots: (runs[0].shots + runs[1].shots + runs[2].shots) / 3,
      firstHit: (runs[0].firstHit + runs[1].firstHit + runs[2].firstHit) / 3,
    };
  };
  const easyPost = measure('easy');
  const mediumPost = measure('medium');
  const hardPost = measure('hard');
  check(
    'harder bots are measurably sharper',
    hardPost.hits > easyPost.hits * 1.15 && hardPost.firstHit < easyPost.firstHit * 0.6,
    `hits at 12 m: easy ${easyPost.hits.toFixed(1)}, medium ${mediumPost.hits.toFixed(1)}, hard ${hardPost.hits.toFixed(1)};` +
      ` first hit ${easyPost.firstHit.toFixed(2)}s -> ${mediumPost.firstHit.toFixed(2)}s -> ${hardPost.firstHit.toFixed(2)}s`,
  );
  const easyAccuracy = easyPost.hits / Math.max(1, easyPost.shots);
  check(
    'easy bots are forgiving at range',
    easyAccuracy >= 0.22 && easyAccuracy <= 0.32,
    `${(easyAccuracy * 100).toFixed(0)}% accuracy on a still target at 12 m` +
      ` (${easyPost.hits.toFixed(1)} hits / ${easyPost.shots.toFixed(0)} shots)`,
  );
  check(
    'every difficulty still fights',
    easyPost.hits >= 3,
    `easy landed ${easyPost.hits.toFixed(1)} hits in 20 s`,
  );
}

// --- Scenario H: the death and spectate cameras stay out of the geometry ---
{
  const arena = createSandboxArena();
  const match = new Match(arena, 71);
  const body = match.addPlayer({ id: 'body', name: 'BODY', team: 0 });
  const other = match.addPlayer({ id: 'other', name: 'OTHER', team: 1 });

  // Independent of the camera code's own predicate: distance to a box is 0 when
  // the point is inside it, so this is a plain "never in a solid" measure.
  const boxDistance = (p: Vec3, solid: Aabb): number => {
    const dx = Math.max(solid.min.x - p.x, 0, p.x - solid.max.x);
    const dy = Math.max(solid.min.y - p.y, 0, p.y - solid.max.y);
    const dz = Math.max(solid.min.z - p.z, 0, p.z - solid.max.z);
    return Math.hypot(dx, dy, dz);
  };
  const solidDistance = (p: Vec3): number =>
    Math.min(...arena.solids.map((solid) => boxDistance(p, solid)));
  const inside = (p: Vec3): boolean =>
    arena.solids.some(
      (s) =>
        p.x > s.min.x &&
        p.x < s.max.x &&
        p.y > s.min.y &&
        p.y < s.max.y &&
        p.z > s.min.z &&
        p.z < s.max.z,
    );
  // Only sample where a player could actually stand: not inside a crate, and
  // not with its capsule buried in one.
  const legal = (x: number, y: number, z: number): boolean =>
    !inside({ x, y, z }) &&
    !inside({ x, y: y + 1, z }) &&
    arena.solids.every((s) => boxDistance({ x, y: y + 0.9, z }, s) > 0.34);

  const spots: Array<{ x: number; y: number; z: number; yaw: number }> = [];
  for (let x = -21; x <= 21; x += 3) {
    for (let z = -21; z <= 21; z += 3) {
      if (!legal(x, 0, z)) continue;
      for (const yaw of [0, 1.57, 3.14, 4.71]) spots.push({ x, y: 0, z, yaw });
    }
  }
  // The cases that broke the first camera: hard against each wall and corner,
  // plus the dais and the outpost, where the floor is already raised.
  for (const [x, y, z] of [
    [22.6, 0, 0],
    [-22.6, 0, 0],
    [0, 0, 22.6],
    [0, 0, -22.6],
    [22.6, 0, 22.6],
    [-22.6, 0, -22.6],
    [22.6, 0, -22.6],
    [-22.6, 0, 22.6],
    [0, 1.2, 0],
    [-15.5, 2.4, -13.5],
  ] as const) {
    if (!legal(x, y, z)) continue;
    for (const yaw of [0, 1.57, 3.14, 4.71]) spots.push({ x, y, z, yaw });
  }

  let placements = 0;
  let worst = Infinity;
  let worstWhere = '';
  let nearestLens = Infinity;
  let lensWhere = '';
  const record = (shot: { pos: Vec3; look: Vec3 }, where: string): void => {
    placements++;
    const d = solidDistance(shot.pos);
    if (d < worst) {
      worst = d;
      worstWhere = where;
    }
    const reach = Math.hypot(
      shot.pos.x - shot.look.x,
      shot.pos.y - shot.look.y,
      shot.pos.z - shot.look.z,
    );
    if (reach < nearestLens) {
      nearestLens = reach;
      lensWhere = where;
    }
  };

  for (const spot of spots) {
    body.pos = { x: spot.x, y: spot.y, z: spot.z };
    body.yaw = spot.yaw;
    body.alive = false;

    // Nobody nearby, then a killer standing over the body: the two extremes of
    // the side pick and the steep fallback.
    other.pos = { x: spot.x + 30, y: 0, z: spot.z + 30 };
    const open = burialShot(arena, body, [body, other]);
    record(open, `burial ${spot.x},${spot.y},${spot.z}`);
    record(burialPushIn(arena, open), `push-in ${spot.x},${spot.y},${spot.z}`);
    other.pos = { x: spot.x + 0.7, y: spot.y, z: spot.z + 0.5 };
    const over = burialShot(arena, body, [body, other]);
    record(over, `burial over ${spot.x},${spot.y},${spot.z}`);
    record(burialPushIn(arena, over), `push-in over ${spot.x},${spot.y},${spot.z}`);

    body.alive = true;
    for (let a = 0; a < Math.PI * 2; a += 0.6) {
      record(spectateShot(arena, body, a), `spectate ${spot.x},${spot.y},${spot.z} @${a.toFixed(1)}`);
    }
  }

  check(
    'death and spectate cameras keep the full clearance from solids',
    worst >= CAMERA_CLEARANCE - 1e-6 && placements > 500,
    `${placements} camera placements, closest ${worst.toFixed(3)} m from any solid` +
      ` (the placement guarantees ${CAMERA_CLEARANCE} m)` +
      (worst < CAMERA_CLEARANCE - 1e-6 ? ` (${worstWhere})` : ''),
  );
  // The move never goes below the standoff floor, and the push-in shortens the
  // boom by BURIAL_PUSH_IN, so the closest legal lens-to-subject distance is the
  // product: anything under it means a shot collapsed onto its subject.
  const lensFloor = MIN_STANDOFF * BURIAL_PUSH_IN;
  check(
    'death and spectate shots keep a readable standoff',
    nearestLens >= lensFloor - 1e-6,
    `${nearestLens.toFixed(2)} m closest lens-to-subject over ${placements} shots` +
      ` (floor ${lensFloor.toFixed(2)} m)` +
      (nearestLens < lensFloor - 1e-6 ? ` (${lensWhere})` : ''),
  );
}

// --- Scenario I: the burial is one conserving, continuous excavation ---
{
  const dt = 1 / 120;
  let maxRemoved = 0;
  let dugDegraded = false;
  let dirtLeaked = false;
  let settled = pitState(0);
  let prev = settled;
  for (let t = 0; t <= BURIAL_SECONDS + 0.5; t += dt) {
    const s = pitState(t);
    maxRemoved = Math.max(maxRemoved, s.removed);
    if (t < BURIAL_TIMING.refillStart && s.removed < prev.removed) dugDegraded = true;
    if (s.pile !== s.removed) dirtLeaked = true;
    if (t <= BURIAL_SECONDS) settled = s;
    prev = s;
  }

  check(
    'the grave is dug out of solid ground and filled back in',
    maxRemoved === PIT_VOXELS && settled.removed === 0 && settled.open === 0,
    `${PIT_VOXELS} dirt voxels excavated, ${maxRemoved} out at the peak, 0 missing at the end`,
  );
  check(
    'digging never puts dirt back and the heap always holds all of it',
    !dugDegraded && !dirtLeaked,
    'removed voxels only grow until the refill, and the spoil heap matches them exactly',
  );

  // The hole deepens in cell steps and is deep enough to hold a body that is
  // lying down: 3 layers of 0.25 m, with the rim untouched outside the oval.
  const dug = pitState(BURIAL_TIMING.pushStart + 0.2);
  const deep = -pitFloor(0, 0, dug);
  const outside = pitFloor(1.1, 0, dug);
  check(
    'the cavity is a real depression with solid ground around it',
    deep >= 0.7 && outside === 0 && dug.pile === dug.removed,
    `${deep.toFixed(2)} m deep at the centre, ${outside.toFixed(2)} m offset outside the rim`,
  );

  check(
    'the burial finishes inside the intermission',
    BURIAL_SECONDS < INTERMISSION_SECONDS,
    `${BURIAL_SECONDS.toFixed(2)} s beat inside a ${INTERMISSION_SECONDS.toFixed(1)} s break`,
  );
}

// --- Scenario G: rounds are one life each, best of three ---
{
  const arena = createSandboxArena();
  const match = new Match(arena, 61);
  const you = match.addPlayer({ id: 'you', name: 'YOU', team: 0 });
  match.addPlayer({ id: 'mate', name: 'MATE', team: 0 });
  const foe = match.addPlayer({ id: 'foe', name: 'FOE', team: 1 });
  match.drainEvents();

  const wipe = (team: number): void => {
    for (const p of match.players) {
      if (p.team !== team) continue;
      p.alive = false;
      p.health = 0;
    }
  };
  /** The whole break: the intermission, then the count-in that opens the round. */
  const runIntermission = (): void => {
    for (let i = 0; i < Math.ceil((INTERMISSION_SECONDS + 0.2) * 30); i++) match.tick(DT);
    for (let i = 0; i < Math.ceil((COUNTDOWN_SECONDS + 0.2) * 30); i++) match.tick(DT);
  };

  // Round 1: eliminating the other team takes the round, not the match.
  wipe(1);
  match.tick(DT);
  check(
    'a team wipe takes the round',
    match.phase === 'intermission' && match.roundWins[0] === 1 && match.round === 1,
    `${match.phase}, rounds ${match.roundWins.join('-')}`,
  );

  runIntermission();
  check(
    'the next round resets everyone',
    match.phase === 'live' && match.round === 2 && you.alive && you.health === 100 && foe.alive,
    `round ${match.round}, you alive ${you.alive} at ${you.health} HP, foe alive ${foe.alive}`,
  );

  // Round 2: dying with a teammate standing does not bring you back.
  you.alive = false;
  you.health = 0;
  for (let i = 0; i < 30 * 4; i++) match.tick(DT);
  check(
    'no respawn while the round is live',
    !you.alive && match.phase === 'live' && match.round === 2,
    `alive ${you.alive}, phase ${match.phase} after 4 s dead`,
  );

  // Losing the last teammate hands the round to the other side.
  wipe(0);
  match.tick(DT);
  check(
    'the last player down loses the round',
    match.phase === 'intermission' && match.roundWins[1] === 1,
    `rounds ${match.roundWins.join('-')}, phase ${match.phase}`,
  );

  runIntermission();
  wipe(1);
  match.tick(DT);
  check(
    'two round wins take the match',
    match.phase === 'over' && match.roundWins[0] === ROUNDS_TO_WIN,
    `${match.phase}, rounds ${match.roundWins.join('-')} after ${match.round}`,
  );
}

// --- Scenario I2: weapons change between rounds, not during one ---
{
  const arena = createSandboxArena();
  const match = new Match(arena, 71);
  const you = match.addPlayer({ id: 'you', name: 'YOU', team: 0 });
  match.addPlayer({ id: 'foe', name: 'FOE', team: 1 });
  match.drainEvents();

  check(
    'a live round refuses a weapon swap',
    !match.setLoadout('you', ['shotgun', 'bazooka', 'blade', 'medkit']) && you.loadout[0] === 'rifle',
    `phase ${match.phase}, slot 1 still ${you.loadout[0]}`,
  );

  match.beginCountdown();
  check(
    'the count-in accepts a weapon swap and brings its ammo',
    match.setLoadout('you', ['shotgun', 'bazooka', 'blade', 'medkit']) &&
      you.loadout[0] === 'shotgun' &&
      you.ammo[0] === 6,
    `slot 1 now ${you.loadout[0]} with ${you.ammo[0]} shells`,
  );

  check(
    'a swap cannot change what a slot is for',
    !match.setLoadout('you', ['shotgun', 'medkit', 'blade', 'medkit']) &&
      you.loadout[1] === 'bazooka',
    `slot 2 still ${you.loadout[1]}`,
  );

  check(
    'the tube cannot sit in both gun slots',
    !match.setLoadout('you', ['bazooka', 'bazooka', 'blade', 'medkit']) &&
      you.loadout[0] === 'shotgun',
    `guns ${you.loadout.slice(0, 2).join(' + ')}`,
  );

  // The tube is per match: stowing it keeps whatever rockets are left.
  you.ammo[1] = 1;
  const stowed =
    match.setLoadout('you', ['shotgun', 'rifle', 'blade', 'medkit']) &&
    match.setLoadout('you', ['shotgun', 'bazooka', 'blade', 'medkit']);
  check(
    'a stowed tube keeps its rockets',
    stowed && you.ammo[1] === 1,
    `${you.ammo[1]} rockets after the round trip`,
  );
}

// --- Scenario I3: the gun ladder is earned, not given ---
{
  // The starting guns are free; every gun above them costs more than the last.
  const paid = GUN_LADDER.map((gun) => gun.unlockWins ?? 0).filter((wins) => wins > 0);
  check(
    'the gun ladder climbs: a better gun costs more wins',
    GUN_LADDER.filter((gun) => (gun.unlockWins ?? 0) === 0).length === 3 &&
      paid.length === GUN_LADDER.length - 3 &&
      paid.every((wins, i) => i === 0 || wins > paid[i - 1]!),
    GUN_LADDER.map((gun) => `${gun.id}:${gun.unlockWins ?? 0}`).join(' '),
  );

  check(
    'a fresh player owns only the starting guns',
    GUN_LADDER.filter((gun) => isUnlocked(gun, 0))
      .map((gun) => gun.id)
      .join('+') === 'rifle+bazooka+shotgun',
    GUN_LADDER.filter((gun) => isUnlocked(gun, 0)).map((gun) => gun.id).join(' + '),
  );

  check(
    'the next unlock is the cheapest gun still locked',
    nextUnlock(0)?.id === 'smg' &&
      nextUnlock(2)?.id === 'smg' &&
      nextUnlock(3)?.id === 'dmr' &&
      nextUnlock(15) === null,
    `0 → ${nextUnlock(0)?.id}, 3 → ${nextUnlock(3)?.id}, 15 → ${nextUnlock(15)?.id ?? 'all earned'}`,
  );

  /** Cycle slot 1 the way the break strip does and collect what it offers. */
  const offered = (wins: number): string[] => {
    const seen: string[] = [];
    let loadout = [...PLAYER_LOADOUT];
    for (let i = 0; i < 8; i++) {
      const next = nextGun(loadout, 0, wins);
      if (!next || seen.includes(next[0]!)) break;
      seen.push(next[0]!);
      loadout = next;
    }
    return seen;
  };
  const fresh = offered(0);
  const veteran = offered(15);
  check(
    'locked guns are never offered in the break',
    fresh.includes('rifle') &&
      fresh.includes('shotgun') &&
      !fresh.some((id) => id === 'smg' || id === 'dmr' || id === 'minigun'),
    `0 wins: ${fresh.join(' + ')}`,
  );
  check(
    'only a won duel banks a win, never practice or a walkover',
    banksWin(true, false) &&
      !banksWin(true, true) &&
      !banksWin(true, false, 'disconnect') &&
      !banksWin(false, false),
    `duel ${banksWin(true, false)}, practice ${banksWin(true, true)}, walkover ${banksWin(true, false, 'disconnect')}, loss ${banksWin(false, false)}`,
  );
  check(
    'enough wins put every gun in the cycle',
    veteran.includes('smg') && veteran.includes('dmr') && veteran.includes('minigun'),
    `15 wins: ${veteran.join(' + ')}`,
  );
}

// --- Scenario I4: every unlockable gun actually shoots in the sim ---
{
  const arena = createSandboxArena();

  /** One second of held trigger at a dummy 8 m away, reported as the sim saw it. */
  const burst = (gunId: string) => {
    const match = new Match(createSandboxArena(), 31);
    const shooter = match.addPlayer({
      id: 'shooter',
      name: 'SHOOTER',
      team: 0,
      loadout: [gunId, 'rifle', 'blade', 'medkit'],
    });
    const target = match.addPlayer({ id: 'target', name: 'TARGET', team: 1 });
    // The east lane: clear of the spawn screen, the outposts and the crates, so
    // every round measured here reached the body rather than the scenery.
    shooter.pos = { x: 21.5, y: 0, z: 18 };
    shooter.vel = { x: 0, y: 0, z: 0 };
    shooter.yaw = 0;
    target.pos = { x: 21.5, y: 0, z: 10 };
    target.vel = { x: 0, y: 0, z: 0 };
    target.yaw = Math.PI;
    match.drainEvents();

    let shots = 0;
    let firstDamage = 0;
    const hits: Array<{ zone: HitZone; damage: number }> = [];
    for (let i = 0; i < 30; i++) {
      const aim = aimAnglesAt(
        shooter,
        { x: target.pos.x, y: target.pos.y + 1.05, z: target.pos.z },
        match.arena,
      );
      match.setInput('shooter', input({ yaw: aim.yaw, pitch: aim.pitch, fire: true }));
      match.setInput('target', input({ yaw: Math.PI }));
      match.tick(DT);
      // Keep the dummy up: a kill would end the round and stop the measurement.
      target.health = 5000;
      target.alive = true;
      for (const event of match.drainEvents()) {
        if (event.type === 'shot' && event.playerId === 'shooter') shots++;
        if (event.type === 'hit' && event.playerId === 'shooter') {
          hits.push({ zone: event.zone, damage: event.damage });
          if (firstDamage === 0) firstDamage = event.damage;
        }
      }
    }
    return { shots, hits, firstDamage };
  };

  for (const gunId of ['smg', 'dmr', 'minigun']) {
    const def = WEAPONS[gunId]!;
    if (def.slotKind !== 'gun') continue;
    const { shots, hits } = burst(gunId);

    const listed = def.rpm / 60;
    check(
      `${def.name} fires at its listed ${def.rpm} rpm`,
      Math.abs(shots - listed) <= 2,
      `${shots} shots in the first 1.0 s (listed ${listed.toFixed(1)}/s)`,
    );

    // 8 m is inside every falloff window, so each hit must be the table value
    // scaled only by the zone it landed in.
    const wanted = (zone: HitZone) => Math.round(gunDamage(def, 8, zone) * 10) / 10;
    const wrong = hits.filter((hit) => hit.damage !== wanted(hit.zone));
    check(
      `${def.name} lands its listed ${def.damage} damage at 8 m`,
      hits.length > 0 && wrong.length === 0,
      `${hits.length} hits, ${wrong.length} off the table; torso ${wanted('torso')}, head ${wanted('head')}`,
    );

    const full = Math.round(gunDamage(def, 5, 'torso') * 10) / 10;
    const mid = gunDamage(def, (def.falloffStart + def.falloffEnd) / 2, 'torso');
    const midWanted = def.damage * (1 - (1 - def.minDamageScale) / 2);
    const far = Math.round(gunDamage(def, def.falloffEnd, 'torso') * 10) / 10;
    const beyond = Math.round(gunDamage(def, def.range + 40, 'torso') * 10) / 10;
    const floor = Math.round(def.damage * def.minDamageScale * 10) / 10;
    check(
      `${def.name} falls off to its listed ${def.minDamageScale * 100}% floor`,
      full === def.damage &&
        Math.abs(mid - midWanted) < 0.06 &&
        far === floor &&
        beyond === floor,
      `5 m ${full} · mid ${mid.toFixed(2)} · ${def.falloffEnd} m ${far} · past range ${beyond}`,
    );
  }

  // Range is a trace limit, not a damage curve: on an empty field the short guns
  // stop at their listed metres and the long barrel keeps going.
  const reach = (gunId: string, metres: number): boolean => {
    const def = WEAPONS[gunId]!;
    if (def.slotKind !== 'gun') return false;
    const match = new Match(createSandboxArena(), 7);
    const shooter = match.addPlayer({ id: 'shooter', name: 'SHOOTER', team: 0 });
    const target = match.addPlayer({ id: 'target', name: 'TARGET', team: 1 });
    shooter.pos = { x: 0, y: 0, z: 0 };
    target.pos = { x: 0, y: 0, z: -metres };
    const openField: Arena = { ...arena, solids: [] };
    const aim = aimAnglesAt(shooter, { x: 0, y: 1.05, z: -metres }, openField);
    const pose = cameraPose({ ...shooter, yaw: aim.yaw, pitch: aim.pitch }, openField);
    const trace = traceShot(pose.origin, pose.dir, def.range, openField, [target], 'shooter');
    return trace.targetId === 'target';
  };
  const short = ['smg', 'minigun'].filter((id) => !reach(id, 60));
  check(
    'each gun reaches its listed range and no further',
    reach('smg', 40) && reach('dmr', 40) && reach('minigun', 40) && short.length === 2 && reach('dmr', 60),
    `at 40 m all three hit; at 60 m only the LONGSHOT does (missed: ${short.join(', ')})`,
  );

  // The long barrel's reward: one headshot is a kill.
  {
    const match = new Match(createSandboxArena(), 41);
    const def = WEAPONS['dmr']!;
    const shooter = match.addPlayer({
      id: 'shooter',
      name: 'SHOOTER',
      team: 0,
      loadout: ['dmr', 'rifle', 'blade', 'medkit'],
    });
    const target = match.addPlayer({ id: 'target', name: 'TARGET', team: 1 });
    // Same clear lane, 6 m apart: one shot, straight at the head.
    shooter.pos = { x: 21.5, y: 0, z: 14 };
    shooter.vel = { x: 0, y: 0, z: 0 };
    shooter.yaw = 0;
    target.pos = { x: 21.5, y: 0, z: 8 };
    target.vel = { x: 0, y: 0, z: 0 };
    target.yaw = Math.PI;
    match.drainEvents();

    let headDamage = 0;
    let killed = false;
    for (let i = 0; i < 5 && match.phase === 'live'; i++) {
      const aim = aimAnglesAt(
        shooter,
        { x: target.pos.x, y: target.pos.y + 1.62, z: target.pos.z },
        match.arena,
      );
      match.setInput('shooter', input({ yaw: aim.yaw, pitch: aim.pitch, fire: true }));
      match.setInput('target', input({ yaw: Math.PI }));
      match.tick(DT);
      for (const event of match.drainEvents()) {
        if (event.type === 'hit' && event.playerId === 'shooter' && event.zone === 'head') {
          headDamage = event.damage;
          if (event.killed) killed = true;
        }
      }
    }

    const wanted =
      def.slotKind === 'gun' ? Math.round(gunDamage(def, 6, 'head') * 10) / 10 : 0;
    check(
      'the LONGSHOT kills with one headshot',
      killed && headDamage === wanted && wanted > 100,
      `${headDamage} head damage (listed ${wanted}), killed: ${killed}`,
    );
  }
}

// --- Scenario I5: the hub armoury shows the ladder before it is earned ---
{
  const arena = createSandboxArena();
  const board = armouryBoard(0);

  check(
    'the armoury lists every gun and what it costs',
    board.rows.length === GUN_LADDER.length &&
      board.rows.filter((row) => row.detail === 'STARTING').length === 3 &&
      board.rows.find((row) => row.id === 'smg')?.detail === '3 MORE WINS' &&
      board.rows.find((row) => row.id === 'dmr')?.detail === '8 MORE WINS' &&
      board.rows.find((row) => row.id === 'minigun')?.detail === '15 MORE WINS',
    board.rows.map((row) => `${row.name}: ${row.detail}`).join(' · '),
  );

  check(
    'a won gun reads OWNED and the headline names the next one',
    armouryBoard(3).rows.find((row) => row.id === 'smg')?.owned === true &&
      armouryBoard(3).rows.find((row) => row.id === 'smg')?.detail === 'OWNED' &&
      armouryBoard(3).rows.find((row) => row.id === 'dmr')?.detail === '5 MORE WINS' &&
      armouryBoard(3).headline.includes('LONGSHOT AT 8') &&
      armouryBoard(15).rows.every((row) => row.owned) &&
      armouryBoard(15).headline.includes('EVERY GUN EARNED'),
    `${armouryBoard(3).headline} / ${armouryBoard(15).headline}`,
  );

  // A place, not a menu: standing there is a ground-plane test like the pads,
  // and the racks have to be on open floor and off the wall rather than in it.
  const racksClear = !arena.solids.some((solid) =>
    pointInAabb({ x: ARMOURY.rack.x, y: ARMOURY.rack.height, z: ARMOURY.pos.z }, solid),
  );
  check(
    'the armoury has its own floor, clear of the queue pads and the walls',
    armouryAt(ARMOURY.pos) &&
      !armouryAt({ x: ARMOURY.pos.x + ARMOURY.radius + 0.2, y: 0, z: ARMOURY.pos.z }) &&
      QUEUE_STATIONS.every(
        (pad) =>
          Math.hypot(pad.pos.x - ARMOURY.pos.x, pad.pos.z - ARMOURY.pos.z) >
          pad.radius + ARMOURY.radius,
      ) &&
      !arena.solids.some((solid) =>
        pointInAabb({ x: ARMOURY.pos.x, y: 1, z: ARMOURY.pos.z }, solid),
      ) &&
      racksClear,
    `stand ${ARMOURY.pos.x}, ${ARMOURY.pos.z}; racks clear: ${racksClear}`,
  );
}

// --- Scenario J: destructible world and the bazooka ---
{
  const arena = createSandboxArena();
  const match = new Match(arena, 41);
  const gunner = match.addPlayer({ id: 'gunner', name: 'GUNNER', team: 0 });
  const target = match.addPlayer({ id: 'target', name: 'TARGET', team: 1 });
  const slot = gunner.loadout.indexOf('bazooka');

  check(
    'the bazooka loads two rockets for the whole match',
    slot >= 0 && gunner.ammo[slot] === 2 && gunner.reserve[slot] === 0,
    `slot ${slot}, ${gunner.ammo[slot]} rockets, ${gunner.reserve[slot]} in reserve`,
  );

  const place = (x: number, z: number): void => {
    gunner.pos = { x, y: 0, z };
    gunner.vel = { x: 0, y: 0, z: 0 };
    gunner.onGround = true;
  };

  // Rounds bite into the world: one rifle shot at the floor must leave blocks gone.
  place(0, 6);
  gunner.activeSlot = 0;
  match.setInput(gunner.id, input({ fire: true, yaw: 0, pitch: -1.2 }));
  match.tick(DT);
  check(
    'bullet impacts break voxels out of the surface',
    arena.destruction.size > 0,
    `${arena.destruction.size} cells chipped by one round`,
  );

  // The wall before the blast, for comparison after it.
  const wallRay = (): number =>
    traceShot({ x: 2, y: 1.3, z: -19 }, { x: 0, y: 0, z: -1 }, 30, arena, [], 'probe').distance;
  const wallBefore = wallRay();

  // Rocket one into the north wall.
  place(2, -19);
  target.pos = { x: 0, y: 0, z: 8 };
  match.setInput(gunner.id, input({ slot, yaw: 0, pitch: 0 }));
  match.tick(DT);
  match.setInput(gunner.id, input({ fire: true, yaw: 0, pitch: 0 }));
  match.tick(DT);
  const launched = match.projectiles.length;

  let blast: { cells: number; at: Vec3 } | null = null;
  for (let i = 0; i < 60 && !blast; i++) {
    match.tick(DT);
    for (const event of match.drainEvents()) {
      if (event.type === 'explosion') blast = { cells: event.cells, at: event.at };
    }
  }

  check(
    'a fired rocket travels and detonates',
    launched === 1 && blast !== null,
    `${launched} rocket in flight, blast ${blast ? `${blast.cells} cells at ${blast.at.z.toFixed(1)} z` : 'none'}`,
  );
  check(
    'the blast carves a crater out of solid geometry',
    (blast?.cells ?? 0) >= 80 && arena.destruction.size >= 80,
    `${arena.destruction.size} cells gone, ${blast?.cells ?? 0} in this blast`,
  );
  const wallAfter = wallRay();
  check(
    'blown-out geometry stops blocking shots',
    wallAfter > wallBefore + 3,
    `ray through the wall: ${wallBefore.toFixed(2)} m before, ${wallAfter.toFixed(2)} m after`,
  );

  const carved = arena.destruction.size;
  for (let i = 0; i < 45; i++) match.tick(DT);
  check(
    'destruction persists instead of regenerating',
    arena.destruction.size === carved,
    `${arena.destruction.size} cells still gone after 1.5 s`,
  );

  // Rocket two, landed on a player: a direct hit is always fatal. The tube sits
  // on the right shoulder, so the target goes on the actual muzzle line.
  place(2, -19);
  const muzzle = muzzlePosition(gunner);
  target.pos = { x: muzzle.x, y: 0, z: -22.5 };
  target.vel = { x: 0, y: 0, z: 0 };
  match.setInput(gunner.id, input({ fire: true, yaw: 0, pitch: 0 }));
  match.tick(DT);
  for (let i = 0; i < 40 && target.alive; i++) {
    match.tick(DT);
    match.drainEvents();
  }
  check(
    'a direct rocket hit eliminates the opponent outright',
    !target.alive && gunner.kills === 1,
    `alive ${target.alive}, gunner kills ${gunner.kills}, phase ${match.phase}`,
  );

  const afterKill = arena.destruction.size;
  for (let t = 0; t < INTERMISSION_SECONDS + 0.5; t += DT) match.tick(DT);
  check(
    'rockets are spent for the match, not refilled by the next round',
    gunner.ammo[slot] === 0 && match.round === 2,
    `round ${match.round}, ${gunner.ammo[slot]} rockets left`,
  );
  check(
    'the battlefield keeps its damage between rounds',
    arena.destruction.size === afterKill && afterKill > 0,
    `${arena.destruction.size} cells still destroyed in round ${match.round}`,
  );

  // Craters replicate: a joiner inherits the dead cells and sees the same map.
  {
    const clone = new Destruction();
    clone.load(arena.destruction.all());
    const sample = blast?.at ?? { x: 0, y: 0, z: 0 };
    check(
      'a joining client inherits the destruction that already happened',
      clone.size === arena.destruction.size &&
        clone.size > 0 &&
        clone.isOpen(sample.x, sample.y, sample.z) === arena.destruction.isOpen(sample.x, sample.y, sample.z),
      `${clone.size} cells replicated, sample open ${clone.isOpen(sample.x, sample.y, sample.z)}`,
    );
  }

  // A wall you blow open is a doorway; an intact wall is still a wall.
  {
    const wallArena = createSandboxArena();
    const wallMatch = new Match(wallArena, 53);
    const walker = wallMatch.addPlayer({ id: 'walker', name: 'WALKER', team: 0 });
    walker.pos = { x: 10, y: 0, z: -21.4 };
    walker.vel = { x: 0, y: 0, z: 0 };

    const walk = (ticks: number): number => {
      let deepest = walker.pos.z;
      for (let i = 0; i < ticks; i++) {
        wallMatch.setInput(walker.id, input({ forward: 1, yaw: 0 }));
        wallMatch.tick(DT);
        deepest = Math.min(deepest, walker.pos.z);
      }
      return deepest;
    };

    const blocked = walk(30);
    wallArena.destruction.carve({ x: 10, y: 1, z: -23.5 }, 1.5, 340);
    const through = walk(45);
    check(
      'a wall blown open is a doorway, an intact wall is not',
      blocked > -22.9 && through < -23.4,
      `stopped at z ${blocked.toFixed(2)} intact, reached z ${through.toFixed(2)} after the blast`,
    );
  }

  // Depth: a hole only lets a shot through as far as it has been dug out.
  {
    const deep = createSandboxArena();
    const d = deep.destruction;
    const from: Vec3 = { x: 0, y: 1.3, z: 20 };
    const at: Vec3 = { x: 0, y: 0, z: -1 };
    const probe = (): number => traceShot(from, at, 40, deep, [], 'probe').distance;

    const intact = probe();
    check(
      'an intact spawn screen stops a shot',
      intact > 5 && intact < 8,
      `ray stopped at ${intact.toFixed(2)} m`,
    );

    // One round bites the near course only; the screen is 0.9 m thick.
    const chipped = d.carve({ x: 0, y: 1.3, z: 20 - intact }, CHIP_RADIUS, CHIP_CELLS);
    const afterOne = probe();
    check(
      'one chip does not open a wall',
      chipped.length > 0 && afterOne < 9,
      `${chipped.length} cells chipped, ray still stopped at ${afterOne.toFixed(2)} m`,
    );

    // A shot that lands exactly on a cell corner still has to bite.
    const corner = createSandboxArena();
    const cornerCells = corner.destruction.carve({ x: 0.5, y: 1.5, z: 13.0 }, CHIP_RADIUS, CHIP_CELLS);
    check(
      'a shot on a cell corner still takes a chip',
      cornerCells.length > 0,
      `${cornerCells.length} cells chipped at the corner`,
    );

    // Keep shooting the same spot: the channel has to reach the far face.
    let through = afterOne;
    let shots = 1;
    while (shots < 8 && through < 9) {
      d.carve({ x: 0, y: 1.3, z: 20 - through }, CHIP_RADIUS, CHIP_CELLS);
      through = probe();
      shots++;
    }
    check(
      'shooting out the whole thickness opens the screen',
      through > 9 && shots >= 2,
      `${shots} shots drilled through, ray now ${through.toFixed(2)} m`,
    );
  }

  // Collapse: shoot out an obstacle's footing and what is above it comes down.
  {
    const ground = createSandboxArena();
    const d = ground.destruction;
    const base = d.carve({ x: 8.5, y: 0.25, z: 8.5 }, 1.4, 60);
    const fallen = d.collapse(base);
    check(
      'a crate whose footing is shot out collapses',
      base.length > 0 && fallen.length > 0,
      `${base.length} cells carved, ${fallen.length} lost their support`,
    );
    check(
      'collapsed cells are gone from the field',
      fallen.every((key) => d.isDeadKey(key)) && d.size === base.length + fallen.length,
      `${d.size} cells dead in total`,
    );

    const twin = createSandboxArena();
    const twinBase = twin.destruction.carve({ x: 8.5, y: 0.25, z: 8.5 }, 1.4, 60);
    const twinFallen = twin.destruction.collapse(twinBase);
    check(
      'a collapse lands the same way on every client',
      twinFallen.length === fallen.length && twinFallen.every((key, i) => key === fallen[i]),
      `${twinFallen.length} cells, identical list`,
    );

    const nick = createSandboxArena();
    const side = nick.destruction.carve({ x: 7.65, y: 0.9, z: 8.5 }, CHIP_RADIUS, CHIP_CELLS);
    check(
      'a chip in the side of a crate drops nothing',
      side.length > 0 && nick.destruction.collapse(side).length === 0,
      `${side.length} cells chipped, nothing fell`,
    );

    const anchored = createSandboxArena();
    const floorCells = anchored.destruction.carve({ x: 20, y: -0.1, z: 20 }, 1.2, 80);
    check(
      'the floor and the map walls never collapse',
      floorCells.length > 0 && anchored.destruction.collapse(floorCells).length === 0,
      `${floorCells.length} cells shot out of the floor, nothing fell`,
    );
  }

  // A brand new match is fought on an intact map.
  new Match(arena, 41);
  check(
    'a new match starts on an intact map',
    arena.destruction.size === 0,
    `${arena.destruction.size} cells destroyed after the reset`,
  );
}

// --- Scenario S: the sights are first person, and they steady the gun ---
{
  const arena = createSandboxArena();
  const match = new Match(arena, 97);
  const shooter = match.addPlayer({ id: 'scope', name: 'SCOPE', team: 0 });
  match.addPlayer({ id: 'far', name: 'FAR', team: 1 });
  shooter.pos = { x: 0, y: 0, z: 18 };
  shooter.vel = { x: 0, y: 0, z: 0 };
  shooter.yaw = 0;
  shooter.pitch = 0;
  match.drainEvents();

  let seq = 0;
  const tick = (aimHeld: boolean, fire = false): void => {
    match.setInput('scope', input({ seq: ++seq, yaw: shooter.yaw, pitch: shooter.pitch, aim: aimHeld, fire }));
    match.tick(DT);
  };

  tick(true);
  check('holding aim raises the sights', shooter.scoped, `scoped ${shooter.scoped}`);

  const eye = eyePosition(shooter);
  const scopedPose = cameraPose(shooter, arena);
  const eyeGap = Math.hypot(
    scopedPose.origin.x - eye.x,
    scopedPose.origin.y - eye.y,
    scopedPose.origin.z - eye.z,
  );
  check('the scoped lens sits in the eye', eyeGap < 1e-9, `${eyeGap.toFixed(4)} m from the eye`);

  const hipPose = cameraPose({ ...shooter, scoped: false }, arena);
  const boom = Math.hypot(hipPose.origin.x - eye.x, hipPose.origin.y - eye.y, hipPose.origin.z - eye.z);
  check('hip fire keeps the shoulder boom', boom > 2, `${boom.toFixed(2)} m behind the eye`);

  match.drainEvents();
  tick(true, true);
  const shot = match.drainEvents().find((event) => event.type === 'shot');
  const ray = shot && shot.type === 'shot' ? shot.rays[0] : undefined;
  const rayGap = ray
    ? Math.hypot(ray.origin.x - eye.x, ray.origin.y - eye.y, ray.origin.z - eye.z)
    : Infinity;
  check('a scoped round leaves from the eye', rayGap < 1e-9, `${rayGap.toFixed(4)} m from the eye`);

  const rifle = WEAPONS.rifle;
  const hipCone = rifle && rifle.slotKind === 'gun' ? rifle.spreadDeg : 0;
  const sightCone = spreadDegFor(hipCone, true);
  check(
    'the sights tighten the cone',
    hipCone > 0 && sightCone < hipCone,
    `${hipCone.toFixed(2)}° down to ${sightCone.toFixed(2)}°`,
  );

  tick(false);
  check('letting go drops the sights', !shooter.scoped, `scoped ${shooter.scoped}`);

  // The blade and the kit come up to the eye too, but right mouse must not
  // sight them in: no zoom, no tighter cone.
  const blade = WEAPONS.blade;
  const medkit = WEAPONS.medkit;
  check(
    'blade and medkit raise the sights without a lens',
    !aimsDownSights(blade) && !aimsDownSights(medkit),
    `blade ${aimsDownSights(blade)} medkit ${aimsDownSights(medkit)}`,
  );
  check('a gun still sights in', aimsDownSights(rifle), `rifle ${aimsDownSights(rifle)}`);

  const held = shooter.loadout[shooter.activeSlot] ?? '';
  shooter.loadout = ['blade', 'medkit', held, held];
  for (const [slot, named] of [[0, 'blade'], [1, 'medkit']] as const) {
    shooter.activeSlot = slot;
    tick(true);
    const here = eyePosition(shooter);
    const pose = cameraPose(shooter, arena);
    const gap = Math.hypot(pose.origin.x - here.x, pose.origin.y - here.y, pose.origin.z - here.z);
    check(
      `the raised ${named} is first person from the eye`,
      shooter.scoped && gap < 1e-9,
      `scoped ${shooter.scoped}, ${gap.toFixed(4)} m from the eye`,
    );  }
}

// --- Shop: pricing, grandfathering, skins and the mirrored stations ---
{
  const empty = {
    kills: 0,
    ownedPoses: [] as string[],
    ownedSkins: [] as string[],
    equippedPose: 'ready',
    equippedSkin: 'standard',
  };
  const stock = shopStock(empty);
  const row = (id: string) => stock.find((entry) => entry.id === id);
  check(
    'the shop lists every pose and skin',
    stock.length === POSES.length + SKINS.length && stock.filter((r) => r.kind === 'skin').length === SKINS.length,
    `${stock.length} rows`,
  );
  check(
    'ready is free, owned and equipped from the first visit',
    row('ready')?.price === 0 && row('ready')?.owned === true && row('ready')?.detail === 'EQUIPPED',
    `${row('ready')?.detail ?? 'missing'}`,
  );
  check(
    'a pose is locked until its scrap price is paid',
    row('crossed')?.owned === false &&
      row('crossed')?.price === POSE_PRICES.crossed &&
      row('crossed')?.detail === `${POSE_PRICES.crossed} SCRAP`,
    `${row('crossed')?.detail ?? 'missing'}`,
  );
  check(
    'kills already earned still own their pose after the shop arrives',
    poseOwned(POSES.find((p) => p.id === 'crossed')!, 5, []) === true &&
      shopStock({ ...empty, kills: 5 }).find((r) => r.id === 'crossed')?.owned === true,
    '5 kills keeps CROSSED',
  );
  check(
    'a bought pose is owned and selling it again is not possible',
    shopStock({ ...empty, ownedPoses: ['flex'] }).find((r) => r.id === 'flex')?.owned === true &&
      shopStock({ ...empty, ownedPoses: ['flex'] }).find((r) => r.id === 'flex')?.price === POSE_PRICES.flex,
    'FLEX owned at 0 kills',
  );
  check(
    'an owned skin can be equipped and says so',
    shopStock({ ...empty, ownedSkins: ['gold'], equippedSkin: 'gold' }).find((r) => r.id === 'gold')?.detail ===
      'EQUIPPED',
    `${shopStock({ ...empty, ownedSkins: ['gold'], equippedSkin: 'gold' }).find((r) => r.id === 'gold')?.detail}`,
  );
  check(
    'the skin catalogue refuses invented ids and keeps standard free',
    knownSkin('gold') && !knownSkin('plasma') && SKINS[0]!.id === 'standard' && SKINS[0]!.price === 0,
    `known ${knownSkin('gold')}, invented ${knownSkin('plasma')}`,
  );
  check(
    'the starter skin is the cheap, marked first buy',
    row(STARTER_SKIN_ID)?.price === STARTER_SKIN_PRICE &&
      row(STARTER_SKIN_ID)?.starter === true &&
      row(STARTER_SKIN_ID)?.detail === `${STARTER_SKIN_PRICE} SCRAP · STARTER`,
    `${row(STARTER_SKIN_ID)?.detail ?? 'missing'}`,
  );
  check(
    'scrap pays per kill and pays a win bonus on top',
    SCRAP_PER_KILL === 10 && SCRAP_PER_WIN === 40,
    `${SCRAP_PER_KILL} a kill, ${SCRAP_PER_WIN} a win`,
  );
  check(
    'the shop is mirrored across the hall from the armoury, nearer spawn',
    SHOP.pos.x === -ARMOURY.pos.x &&
      SHOP.pos.z === ARMOURY.pos.z &&
      SHOP.pos.z === 10 &&
      Math.abs(18.5 - ARMOURY.pos.z) === 8.5 &&
      Math.hypot(ARMOURY.pos.x, ARMOURY.pos.z - 18.5) <
        Math.hypot(ARMOURY.pos.x, -6 - 18.5),
    `shop ${SHOP.pos.x},${SHOP.pos.z} vs armoury ${ARMOURY.pos.x},${ARMOURY.pos.z}`,
  );
  check(
    'the two station radii do not overlap and neither covers a queue pad',
    !armouryAt(SHOP.pos) &&
      !shopAt(ARMOURY.pos) &&
      !shopAt({ x: 1.9, y: 0, z: 15.4 }) &&
      !armouryAt({ x: -1.9, y: 0, z: 15.4 }),
    'stations are 41.8 m apart',
  );
  const floorArena = createSandboxArena();
  const clear = (x: number, z: number, y = 1) =>
    !floorArena.solids.some((solid) => pointInAabb({ x, y, z }, solid));
  check(
    'both stations stand on open floor with their racks against the wall',
    clear(ARMOURY.pos.x, ARMOURY.pos.z) &&
      clear(SHOP.pos.x, SHOP.pos.z) &&
      clear(ARMOURY.rack.x, ARMOURY.pos.z, ARMOURY.rack.height) &&
      clear(SHOP.rack.x, SHOP.pos.z, SHOP.rack.height),
    'armoury and shop stands and racks are outside every solid',
  );
}

// --- Browser profile: one shared balance across tabs, nothing lost to a blocked store ---
{
  const store = new Map<string, string>();
  const fake = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, String(value)),
    removeItem: (key: string) => store.delete(key),
    clear: () => store.clear(),
    key: () => null,
    length: 0,
  } as Storage;
  (globalThis as unknown as { localStorage: Storage }).localStorage = fake;
  store.set('neon-sandbox.scrap', '200');
  check(
    'scrap is read from storage instead of a stale tab cache',
    readScrap() === 200,
    `balance ${readScrap()}`,
  );
  const firstSpend = spendScrap(120);
  const secondSpend = spendScrap(120);
  check(
    'a second 120-scrap buy cannot spend the same balance twice',
    firstSpend && !secondSpend && readScrap() === 80,
    `first ${firstSpend}, second ${secondSpend}, balance ${readScrap()}`,
  );
  addOwnedPose('flex');
  const owned = readOwnedPoses();
  check(
    'a bought pose is owned once, with no duplicate entry',
    owned.includes('flex') && owned.filter((id) => id === 'flex').length === 1,
    owned.join(', ') || 'nothing owned',
  );

  // The welcome kit is a one-time top-up, paid on the first shop visit.
  store.set('neon-sandbox.scrap', '0');
  const welcome = claimWelcomeScrap(WELCOME_SCRAP);
  const welcomeAgain = claimWelcomeScrap(WELCOME_SCRAP);
  check(
    'the welcome kit pays once and covers the starter',
    welcome === WELCOME_SCRAP && welcomeAgain === 0 && readScrap() === WELCOME_SCRAP,
    `granted ${welcome}, then ${welcomeAgain}, balance ${readScrap()}`,
  );
  store.set('neon-sandbox.scrap', '80');
  check('the welcome kit does not disturb the rest of the profile', readScrap() === 80, `balance ${readScrap()}`);

  // A browser that refuses storage must still grant what it charges for; the
  // memory copy is the only thing left to keep the session honest.
  const blocked = {
    getItem: () => {
      throw new Error('blocked');
    },
    setItem: () => {
      throw new Error('blocked');
    },
    removeItem: () => undefined,
    clear: () => undefined,
    key: () => null,
    length: 0,
  } as Storage;
  (globalThis as unknown as { localStorage: Storage }).localStorage = blocked;
  bankScrap(50);
  addOwnedPose('salute');
  const charged = readScrap();
  const kept = spendScrap(50);
  check(
    'with storage blocked a purchase keeps the item and the balance it charged',
    charged === 130 && kept && readScrap() === 80 && readOwnedPoses().includes('salute'),
    `balance ${charged} -> ${readScrap()}, salute owned ${readOwnedPoses().includes('salute')}`,
  );
}

let failed = 0;
console.log('Neon Sandbox - simulation smoke checks (30 Hz, headless)\n');
console.log('------------------------------------------------------------------');
for (const [name, ok, detail] of results) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  [${detail}]`);
  if (!ok) failed++;
}
console.log('------------------------------------------------------------------');
console.log(failed === 0 ? `All ${results.length} checks passed.` : `${failed} of ${results.length} checks failed.`);
if (failed > 0) process.exitCode = 1;
