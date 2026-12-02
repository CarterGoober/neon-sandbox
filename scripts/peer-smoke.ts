import { createSandboxArena } from '../src/shared/arena';
import { HostTransport } from '../src/client/net/host';
import { GuestTransport } from '../src/client/net/guest';
import { memoryLinkPair, sanitiseFrame } from '../src/client/net/link';
import { aimAnglesAt } from '../src/shared/combat';
import { COUNTDOWN_SECONDS } from '../src/shared/protocol';
import type { InputFrame } from '../src/shared/types';

/**
 * Headless checks for the peer-to-peer duel: the host authority, the guest's
 * prediction and reconciliation, damage flowing one way only, and a clean
 * disconnect. The WebRTC layer is not exercised here - this is the netcode it
 * carries.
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

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

const arena = createSandboxArena();
const [hostLink, guestLink] = memoryLinkPair();
let hostOver: { winner: number; rounds: [number, number] } | null = null;

const host = new HostTransport({
  arena,
  name: 'HOST',
  opponent: 'GUEST',
  link: hostLink,
  onOver: (result) => (hostOver = result),
});
const guest = new GuestTransport({ arena, name: 'GUEST', link: guestLink });

await flush();

check(
  'a hosted duel opens on a count-in',
  host.latest().phase === 'countdown',
  `phase ${host.latest().phase}`,
);

// The guest picks its own guns; the host owns the match, so the swap has to land
// there before the count-in ends.
guest.setLoadout(['rifle', 'rifle', 'blade', 'medkit']);
await flush();
check(
  'a guest loadout swap lands on the host authority',
  host.getPlayer('guest')?.loadout[1] === 'rifle',
  `guest slot 2 ${host.getPlayer('guest')?.loadout[1] ?? '?'}`,
);

// Run the count-in out before driving bodies: the round is frozen until it ends.
for (let i = 0; i < Math.ceil((COUNTDOWN_SECONDS + 0.2) / DT); i++) {
  host.advance(DT, () => input({}));
  guest.advance(DT, () => input({}));
  await flush();
}
check('the count-in hands the hosted duel to live play', host.latest().phase === 'live', `phase ${host.latest().phase}`);

const hostPlayer = host.getPlayer('host');
const guestPlayer = host.getPlayer('guest');
const guestStart = guestPlayer ? { x: guestPlayer.pos.x, z: guestPlayer.pos.z } : { x: 0, z: 0 };

// Both sides walk forward for two seconds.
for (let i = 0; i < 60; i++) {
  host.advance(DT, () => input({ forward: 1, sprint: true }));
  guest.advance(DT, () => input({ forward: 1, sprint: true }));
  await flush();
}

const guestMoved = guestPlayer
  ? Math.hypot(guestPlayer.pos.x - guestStart.x, guestPlayer.pos.z - guestStart.z)
  : 0;
check('guest input drives the host authority', guestMoved > 2, `guest travelled ${guestMoved.toFixed(2)} m on the host`);

const snapshot = guest.latest();
check(
  'guest receives both players in snapshots',
  snapshot.players.length === 2 && snapshot.time > 0,
  `${snapshot.players.length} players, sim time ${snapshot.time.toFixed(2)}s`,
);

const guestStates = guest.renderStates(0);
const predicted = guestStates.find((p) => p.id === 'guest');
const authority = host.getPlayer('guest');
const error =
  predicted && authority
    ? Math.hypot(predicted.pos.x - authority.pos.x, predicted.pos.y - authority.pos.y, predicted.pos.z - authority.pos.z)
    : Infinity;
check(
  'guest prediction stays close to the authority',
  error < 0.6,
  `prediction differs by ${error.toFixed(3)} m after 2s of sprinting`,
);

check(
  'host and guest agree on the score',
  host.latest().score[0] === guest.latest().score[0] && host.latest().score[1] === guest.latest().score[1],
  `${host.latest().score.join('-')} vs ${guest.latest().score.join('-')}`,
);

// Host shoots the guest: damage has to originate on the authority and reach the
// guest, never the other way round.
if (hostPlayer && guestPlayer) {
  hostPlayer.pos = { x: 0, y: 0, z: 0 };
  hostPlayer.vel = { x: 0, y: 0, z: 0 };
  hostPlayer.yaw = Math.PI;
  hostPlayer.pitch = 0;
  guestPlayer.pos = { x: 0, y: 0, z: 4 };
  guestPlayer.vel = { x: 0, y: 0, z: 0 };
  guest.advance(DT, () => input({}));
  await flush();
  guest.eventLog();
  for (let i = 0; i < 30; i++) {
    host.advance(DT, () => {
      const me = host.getPlayer('host');
      const target = host.getPlayer('guest');
      if (!me || !target) return input({ fire: true });
      const aim = aimAnglesAt(me, { x: target.pos.x, y: target.pos.y + 1.15, z: target.pos.z }, arena);
      return input({ yaw: aim.yaw, pitch: aim.pitch, fire: true });
    });
    guest.advance(DT, () => input({}));
    await flush();
  }
  const events = guest.eventLog();
  const hits = events.filter((event) => event.type === 'hit' && event.targetId === 'guest').length;
  check(
    'host damage reaches the guest',
    hits > 0 && (guest.getPlayer('guest')?.health ?? 100) < 100,
    `${hits} hits, guest health ${(guest.getPlayer('guest')?.health ?? 100).toFixed(0)}`,
  );
}

// A tampered frame must be clamped before it reaches the simulation.
const tampered = sanitiseFrame({ ...input({}), forward: 99, right: -99, pitch: 9, slot: 12, aim: true });
check(
  'a tampered input frame is clamped',
  tampered.forward === 1 && tampered.right === -1 && Math.abs(tampered.pitch) <= 1.35 && tampered.slot === 3,
  `forward ${tampered.forward}, right ${tampered.right}, pitch ${tampered.pitch.toFixed(2)}, slot ${tampered.slot}`,
);
// The sights are a held flag, not a one-shot: if the clamp dropped it, aiming
// would work in practice and silently do nothing in a peer duel.
check('the sights survive the input clamp', tampered.aim === true, `aim ${tampered.aim}`);

// Leaving ends the duel for the other side instead of leaving it hanging.
guest.dispose();
await flush();
check('leaving the duel ends it for the host', hostOver !== null, hostOver ? `host saw ${JSON.stringify(hostOver)}` : 'host never ended');

let failed = 0;
console.log('Neon Sandbox - peer duel checks (headless)\n');
console.log('------------------------------------------------------------------');
for (const [name, ok, detail] of results) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  [${detail}]`);
  if (!ok) failed++;
}
console.log('------------------------------------------------------------------');
console.log(failed === 0 ? `All ${results.length} checks passed.` : `${failed} of ${results.length} checks failed.`);
if (failed > 0) process.exitCode = 1;
