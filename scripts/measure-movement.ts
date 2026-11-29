import { createSandboxArena } from '../src/shared/arena';
import { MOVE, stepMovement } from '../src/shared/movement';
import { Match } from '../src/shared/match';
import type { Arena } from '../src/shared/arena';
import type { InputFrame, PlayerState } from '../src/shared/types';

const DT = 1 / 30;

const flat: Arena = {
  ...createSandboxArena(),
  solids: [{ min: { x: -80, y: -2, z: -80 }, max: { x: 80, y: 0, z: 80 } }],
};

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

function freshPlayer(): PlayerState {
  const match = new Match(flat, 1);
  const p = match.addPlayer({ id: 'p', name: 'P', team: 0 });
  p.pos = { x: 0, y: 0, z: 0 };
  p.vel = { x: 0, y: 0, z: 0 };
  p.yaw = 0;
  return p;
}

/** Run ticks, calling makeInput each tick, and return horizontal distance. */
function run(p: PlayerState, seconds: number, makeInput: (tick: number) => InputFrame, startTime = 0): number {
  const start = { x: p.pos.x, z: p.pos.z };
  let t = startTime;
  const ticks = Math.round(seconds / DT);
  for (let i = 0; i < ticks; i++) {
    t += DT;
    stepMovement(p, makeInput(i), flat, DT, t);
  }
  return Math.hypot(p.pos.x - start.x, p.pos.z - start.z);
}

function fmt(n: number): string {
  return n.toFixed(3);
}

// --- Slide vs sprint over the same 0.6s, both from an identical run-up ---
const WARMUP = 0.3;

const sprintPlayer = freshPlayer();
run(sprintPlayer, WARMUP, () => input({ forward: 1, sprint: true }));
const sprintStartTime = WARMUP;
const sprintDistance = run(sprintPlayer, MOVE.slideDuration, () => input({ forward: 1, sprint: true }), sprintStartTime);

const slidePlayer = freshPlayer();
run(slidePlayer, WARMUP, () => input({ forward: 1, sprint: true }));
const slideStartTime = WARMUP;
const slideDistance = run(
  slidePlayer,
  MOVE.slideDuration,
  (tick) => input({ forward: 1, sprint: true, slide: tick === 0 }),
  slideStartTime,
);

const slideHero = freshPlayer();
const slideTravelled = run(slideHero, MOVE.slideDuration, (tick) => input({ forward: 1, sprint: true, slide: tick === 0 }));

// --- Cooldown: slide again immediately after the first ends ---
const cooldownPlayer = freshPlayer();
let secondSlideAccepted = false;
let t = 0;
for (let tick = 0; tick < 40; tick++) {
  t += DT;
  const wantsSlide = tick === 5 || tick === 25;
  const before = cooldownPlayer.sliding;
  stepMovement(cooldownPlayer, input({ forward: 1, sprint: true, slide: wantsSlide }), flat, DT, t);
  if (tick === 25 && cooldownPlayer.sliding && !before) secondSlideAccepted = true;
}

// --- Jump arc ---
const jumper = freshPlayer();
let peak = 0;
let airtime = 0;
let jt = 0;
let left = false;
for (let tick = 0; tick < 90; tick++) {
  jt += DT;
  stepMovement(jumper, input({ forward: 1, jump: tick === 0 }), flat, DT, jt);
  if (jumper.pos.y > peak) peak = jumper.pos.y;
  if (!jumper.onGround) {
    left = true;
    airtime += DT;
  } else if (left) {
    break;
  }
}

// --- Sprint top speed on flat ground ---
const speedPlayer = freshPlayer();
run(speedPlayer, 1.2, () => input({ forward: 1, sprint: true }));
const topSpeed = Math.hypot(speedPlayer.vel.x, speedPlayer.vel.z);

const walkPlayer = freshPlayer();
run(walkPlayer, 1.2, () => input({ forward: 1 }));
const walkSpeed = Math.hypot(walkPlayer.vel.x, walkPlayer.vel.z);

console.log('Neon Sandbox - movement measurements (shared sim, 30 Hz, flat ground)');
console.log('------------------------------------------------------------------');
console.log(`sprint distance over ${MOVE.slideDuration}s (from ${WARMUP}s run-up): ${fmt(sprintDistance)} m`);
console.log(`slide  distance over ${MOVE.slideDuration}s (from ${WARMUP}s run-up): ${fmt(slideDistance)} m  (from standstill: ${fmt(slideTravelled)} m)`);
console.log(`slide / sprint ratio: ${fmt(slideDistance / sprintDistance)}x`);
console.log(`sprint top speed: ${fmt(topSpeed)} m/s   walk top speed: ${fmt(walkSpeed)} m/s`);
console.log(`jump peak height: ${fmt(peak)} m   airtime: ${fmt(airtime)} s`);
console.log(`slide cooldown blocks immediate re-slide: ${secondSlideAccepted ? 'NO' : 'yes'}`);
console.log(`player heights: standing ${MOVE.standHeight} m, sliding ${MOVE.slideHeight} m`);

if (slideDistance <= sprintDistance) {
  console.error('FAIL: slide did not out-travel sprint');
  process.exitCode = 1;
} else if (secondSlideAccepted) {
  console.error('FAIL: slide cooldown not enforced');
  process.exitCode = 1;
} else {
  console.log('PASS: slide out-travels sprint over the same time and cannot be chained.');
}
