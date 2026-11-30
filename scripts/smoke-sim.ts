import { createSandboxArena } from '../src/shared/arena';
import { aimAnglesAt, cameraPose, pointInAabb, traceShot } from '../src/shared/combat';
import { Match } from '../src/shared/match';
import { MOVE, stepMovement } from '../src/shared/movement';
import type { Arena } from '../src/shared/arena';
import type { InputFrame, PlayerState, Vec3 } from '../src/shared/types';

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
  let kills = 0;
  let reloadStarted = false;

  // 4.5 s is long enough to empty a 30-round magazine and start the reload.
  for (let i = 0; i < 30 * 4.5; i++) {
    // Aim the crosshair at the target's chest, exactly as a player would.
    const aim = aimAnglesAt(shooter, { x: target.pos.x, y: target.pos.y + 1.05, z: target.pos.z }, arena);
    match.setInput('shooter', input({ yaw: aim.yaw, pitch: aim.pitch, fire: true }));
    match.setInput('target', input({ yaw: Math.PI }));
    match.tick(DT);
    for (const event of match.drainEvents()) {
      if (event.type === 'shot' && event.playerId === 'shooter') {
        totalShots++;
        if (i < 30) shotsInFirstSecond++;
      }
      if (event.type === 'hit' && event.playerId === 'shooter') {
        hits++;
        damage += event.damage;
        if (event.killed) kills++;
      }
      if (event.type === 'reload' && event.playerId === 'shooter') reloadStarted = true;
    }
  }

  // 640 rpm over one second is ~10.7 rounds; a client spamming fire every tick
  // (30/s) must not get more than that.
  check('fire rate limited to weapon rpm', shotsInFirstSecond >= 8 && shotsInFirstSecond <= 12, `${shotsInFirstSecond} shots in the first 1.0s (rifle 640 rpm)`);
  check('hitscan registers damage', hits > 0 && damage > 0, `${hits} hits, ${damage} damage at 8 m`);
  check('kill awards score', kills >= 1 && match.score[0] >= 1, `${kills} kills, score ${match.score[0]}-${match.score[1]}`);
  check('magazine empties and auto-reloads', reloadStarted, `${totalShots} shots fired, reload started: ${reloadStarted}`);
  check('shooter unharmed by own shots', shooter.health === 100, `shooter health ${shooter.health}`);
}

// --- Scenario B: bot behaviour, movement and damage ---
{
  const arena = createSandboxArena();
  const match = new Match(arena, 23);
  const human = match.addPlayer({ id: 'human', name: 'HUMAN', team: 0 });
  const bot = match.addPlayer({ id: 'bot', name: 'BOT', team: 1, isBot: true });

  human.pos = { x: 0, y: 0, z: 18 };
  human.vel = { x: 0, y: 0, z: 0 };
  bot.pos = { x: 0, y: 0, z: 12 };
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
