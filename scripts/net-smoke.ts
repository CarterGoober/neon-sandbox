import { WebSocket } from 'ws';
import { startServer } from '../server/index';
import { createSandboxArena } from '../src/shared/arena';
import { aimAnglesAt, cameraPose, traceShot } from '../src/shared/combat';
import {
  SCORE_LIMIT,
  TICK_HZ,
  nextSeq,
  type ClientMessage,
  type MatchInfo,
  type ServerMessage,
} from '../src/shared/protocol';
import type { InputFrame, SimEvent, Snapshot } from '../src/shared/types';
import { Room } from '../server/room';

/**
 * Headless checks against the real WebSocket server: 1v1 matchmaking, input
 * validation, server-computed damage, forged-message rejection and reconnect.
 * Two genuine ws clients, no browser.
 */
const arena = createSandboxArena();
const results: Array<[string, boolean, string]> = [];

function check(name: string, ok: boolean, detail: string): void {
  results.push([name, ok, detail]);
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(predicate: () => boolean, timeoutMs = 4000): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true;
    await wait(20);
  }
  return predicate();
}

function localFrame(partial: Partial<InputFrame>): InputFrame {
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

interface TestClient {
  name: string;
  ws: WebSocket;
  token: string | null;
  playerId: string;
  info: MatchInfo | null;
  snapshot: Snapshot | null;
  events: SimEvent[];
  opponent: 'left' | 'back' | null;
  seq: number;
}

function connect(port: number, name: string, token?: string): Promise<TestClient> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const client: TestClient = {
      name,
      ws,
      token: token ?? null,
      playerId: '',
      info: null,
      snapshot: null,
      events: [],
      opponent: null,
      seq: 0,
    };
    let welcomed = false;

    ws.on('open', () => {
      const hello: ClientMessage = { t: 'hello', name, ...(token ? { token } : {}) };
      ws.send(JSON.stringify(hello));
    });

    ws.on('message', (raw) => {
      let message: ServerMessage;
      try {
        message = JSON.parse(String(raw)) as ServerMessage;
      } catch {
        return;
      }
      switch (message.t) {
        case 'welcome':
          client.token = message.token;
          if (!welcomed) {
            welcomed = true;
            ws.send(JSON.stringify({ t: 'queue' } satisfies ClientMessage));
            resolve(client);
          }
          break;
        case 'match':
          client.playerId = message.info.playerId;
          client.info = message.info;
          break;
        case 'snapshot':
          client.snapshot = message.snapshot;
          client.events.push(...message.events);
          if (client.events.length > 600) client.events.splice(0, 300);
          break;
        case 'opponent':
          client.opponent = message.state;
          break;
        default:
          break;
      }
    });

    ws.on('error', (error) => {
      if (!welcomed) reject(error);
    });
  });
}

function send(client: TestClient, message: ClientMessage): void {
  if (client.ws.readyState === WebSocket.OPEN) client.ws.send(JSON.stringify(message));
}

function me(client: TestClient): import('../src/shared/types').PlayerState | undefined {
  return client.snapshot?.players.find((p) => p.id === client.playerId);
}

// --- Input sequencing contract (why a resumed client can still move) ---
{
  check(
    'a resumed client rebases its sequence above the server ack',
    nextSeq(1, 0, 500) === 501 && nextSeq(9, 12, 3) === 13 && nextSeq(4, 0, 0) === 4,
    `nextSeq(1,0,500)=${nextSeq(1, 0, 500)}, nextSeq(9,12,3)=${nextSeq(9, 12, 3)}`,
  );
}

// --- End-of-match rules, driven directly on a room (no wall-clock waiting) ---
{
  const room = new Room('limit', arena, 1, () => undefined);
  const messages: ServerMessage[] = [];
  const peer = (playerId: string, name: string) => ({
    playerId,
    name,
    send: (message: ServerMessage) => messages.push(message),
  });
  room.join(peer('a', 'ALPHA'), 0);
  room.join(peer('b', 'BRAVO'), 1);
  room.start();
  room.match.score = [SCORE_LIMIT, 2];
  room.tick(0.1);
  const over = messages.find((message) => message.t === 'over');
  check(
    'score limit ends the duel with a winner',
    room.isEnded && over?.t === 'over' && over.winner === 0 && over.reason === 'score',
    over?.t === 'over' ? `winner ${over.winner}, ${over.score.join('-')}, ${over.reason}` : 'no result sent',
  );
}

{
  const room = new Room('forfeit', arena, 2, () => undefined);
  const messages: ServerMessage[] = [];
  const peer = (playerId: string, name: string) => ({
    playerId,
    name,
    send: (message: ServerMessage) => messages.push(message),
  });
  room.join(peer('a', 'ALPHA'), 0);
  room.join(peer('b', 'BRAVO'), 1);
  room.start();
  room.disconnect('b');
  // 30 s of simulated time, well past the 20 s reconnect grace.
  for (let i = 0; i < 60 && !room.isEnded; i++) room.tick(0.5);
  const over = messages.find((message) => message.t === 'over');
  check(
    'an expired reconnect grace forfeits to the player still there',
    room.isEnded && over?.t === 'over' && over.winner === 0 && over.reason === 'disconnect',
    over?.t === 'over' ? `winner ${over.winner}, ${over.reason}` : 'no result sent',
  );
}

const server = await startServer(0);
try {
  const alpha = await connect(server.port, 'ALPHA');
  const bravo = await connect(server.port, 'BRAVO');

  const paired = await until(() => alpha.info !== null && bravo.info !== null, 4000);
  check(
    'two clients are paired into one duel',
    paired && alpha.info?.roomId === bravo.info?.roomId && !!alpha.info?.roomId,
    `room ${alpha.info?.roomId ?? 'none'}`,
  );
  check(
    'duel teams are opposite',
    alpha.info?.team !== bravo.info?.team,
    `alpha team ${alpha.info?.team}, bravo team ${bravo.info?.team}`,
  );
  check(
    'roster names the opponent',
    alpha.info?.opponent.name === 'BRAVO' && bravo.info?.opponent.name === 'ALPHA',
    `${alpha.info?.opponent.name} vs ${bravo.info?.opponent.name}`,
  );

  await until(() => alpha.snapshot !== null && bravo.snapshot !== null, 3000);
  check(
    'both clients receive snapshots',
    alpha.snapshot !== null && bravo.snapshot !== null,
    `tick ${alpha.snapshot?.tick ?? '?'}`,
  );

  // --- Authoritative movement ---
  const start = me(alpha);
  for (let i = 0; i < TICK_HZ; i++) {
    send(alpha, {
      t: 'input',
      frame: localFrame({ seq: ++alpha.seq, forward: 1, yaw: start?.yaw ?? 0 }),
    });
    await wait(1000 / TICK_HZ);
  }
  const moved = me(alpha);
  const travelled =
    start && moved ? Math.hypot(moved.pos.x - start.pos.x, moved.pos.z - start.pos.z) : 0;
  check('input drives authoritative movement', travelled > 1.5, `${travelled.toFixed(2)} m travelled in 1 s`);

  // --- Forgery: the protocol has no client damage, and extra fields are stripped ---
  const healthBefore = me(bravo)?.health ?? 0;
  alpha.ws.send(JSON.stringify({ t: 'hit', targetId: bravo.playerId, damage: 9999, zone: 'head' }));
  alpha.ws.send(JSON.stringify({ t: 'kill', killerId: alpha.playerId, victimId: bravo.playerId }));
  send(alpha, {
    t: 'input',
    frame: {
      ...localFrame({ seq: ++alpha.seq, yaw: start?.yaw ?? 0 }),
      targetId: bravo.playerId,
      damage: 9999,
    } as InputFrame,
  });
  await wait(500);
  check(
    'forged damage messages are ignored',
    (me(bravo)?.health ?? 0) === healthBefore,
    `health ${healthBefore} -> ${me(bravo)?.health ?? 0}`,
  );

  // --- Nonsense input is clamped, not fatal ---
  send(alpha, {
    t: 'input',
    frame: localFrame({
      seq: ++alpha.seq,
      forward: Number.NaN,
      right: 40,
      yaw: Number.POSITIVE_INFINITY,
      pitch: -40,
    }),
  });
  await wait(300);
  const clamped = me(alpha);
  check(
    'nonsense input is clamped',
    clamped !== undefined && Number.isFinite(clamped.pos.x) && Math.abs(clamped.pitch) <= 1.351,
    `pitch ${clamped?.pitch.toFixed(2)}, pos finite: ${clamped ? Number.isFinite(clamped.pos.x) : false}`,
  );

  const tickBefore = alpha.snapshot?.tick ?? 0;
  alpha.ws.send('not json at all');
  alpha.ws.send(JSON.stringify({ t: 'rm', path: '/' }));
  await wait(300);
  check(
    'malformed messages do not kill the session',
    alpha.ws.readyState === WebSocket.OPEN && (alpha.snapshot?.tick ?? 0) > tickBefore,
    `tick ${tickBefore} -> ${alpha.snapshot?.tick ?? 0}`,
  );

  // --- Damage actually crosses the wire, computed by the server ---
  {
    alpha.events.length = 0;
    // Both players walk to fixed open spots on either side of the dais, so this
    // check never depends on where the random spawns happened to put them.
    const spots = new Map<string, { x: number; z: number }>([
      [alpha.playerId, { x: 0, z: -8 }],
      [bravo.playerId, { x: 0, z: 8 }],
    ]);

    const drive = (client: TestClient, targetId: string): boolean => {
      const snapshot = client.snapshot;
      const self = snapshot?.players.find((p) => p.id === client.playerId);
      const other = snapshot?.players.find((p) => p.id === targetId);
      if (!snapshot || !self || !other) return false;

      const aim = aimAnglesAt(self, { x: other.pos.x, y: other.pos.y + 1.1, z: other.pos.z }, arena);
      const pose = cameraPose({ ...self, yaw: aim.yaw, pitch: aim.pitch }, arena);
      const sight = traceShot(pose.origin, pose.dir, 60, arena, snapshot.players, client.playerId);
      const clear = sight.targetId === targetId;
      const spot = spots.get(client.playerId) ?? { x: 0, z: 0 };
      const toSpot = Math.hypot(self.pos.x - spot.x, self.pos.z - spot.z);
      const strafe = Math.floor(Date.now() / 900) % 2 === 0 ? 0.35 : -0.35;

      send(client, {
        t: 'input',
        frame: localFrame({
          seq: ++client.seq,
          forward: clear || toSpot < 0.8 ? 0 : 1,
          right: clear ? 0 : toSpot < 0.8 ? strafe : 0,
          sprint: true,
          yaw: clear ? aim.yaw : Math.atan2(-(spot.x - self.pos.x), -(spot.z - self.pos.z)),
          pitch: clear ? aim.pitch : 0,
          fire: clear,
        }),
      });
      return clear;
    };

    const deadline = Date.now() + 18_000;
    let hits = 0;
    let clearTicks = 0;

    while (Date.now() < deadline && hits === 0) {
      if (drive(alpha, bravo.playerId)) clearTicks++;
      drive(bravo, alpha.playerId);
      hits = alpha.events.filter(
        (event) =>
          event.type === 'hit' && event.playerId === alpha.playerId && event.targetId === bravo.playerId,
      ).length;
      await wait(1000 / TICK_HZ);
    }

    check('hits over the wire are server-computed', hits > 0, `${hits} hits, ${clearTicks} clear-shot ticks`);

    // Release the trigger and let both snapshot streams settle before comparing
    // scores, so the check is not racing a lagging snapshot.
    send(alpha, { t: 'input', frame: localFrame({ seq: ++alpha.seq, yaw: me(alpha)?.yaw ?? 0 }) });
    await wait(350);
  }

  // --- Reconnect inside the 20 s grace window ---
  const bravoId = bravo.playerId;
  const bravoToken = bravo.token ?? '';
  const settledScore = alpha.snapshot?.score.join('-') ?? '';
  bravo.ws.close();

  const announced = await until(() => alpha.opponent === 'left', 3000);
  check('a dropped opponent is announced', announced, `alpha saw "${alpha.opponent}"`);

  await wait(400);
  const bravo2 = await connect(server.port, 'BRAVO', bravoToken);
  const resumed = await until(() => bravo2.info !== null, 3000);
  check(
    'reconnect resumes the same player',
    resumed && bravo2.info?.playerId === bravoId && bravo2.info?.resumed === true,
    `player ${bravo2.info?.playerId === bravoId ? 'preserved' : 'changed'}, resumed ${bravo2.info?.resumed}`,
  );

  const back = await until(() => alpha.opponent === 'back', 3000);
  check('the returning opponent is announced', back, `alpha saw "${alpha.opponent}"`);

  await until(() => bravo2.snapshot !== null, 2000);
  check(
    'the match keeps its score through a reconnect',
    (bravo2.snapshot?.score.join('-') ?? '') === settledScore,
    `${settledScore} -> ${bravo2.snapshot?.score.join('-') ?? ''}`,
  );

  const tickAfterReconnect = bravo2.snapshot?.tick ?? 0;
  await wait(600);
  check(
    'the room keeps ticking after a reconnect',
    (bravo2.snapshot?.tick ?? 0) > tickAfterReconnect,
    `tick ${tickAfterReconnect} -> ${bravo2.snapshot?.tick ?? 0}`,
  );

  bravo2.ws.close();
} finally {
  await server.close();
}

let failed = 0;
console.log('Neon Sandbox - network checks (real WebSocket server, headless clients)\n');
console.log('-------------------------------------------------------------------------');
for (const [name, ok, detail] of results) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  [${detail}]`);
  if (!ok) failed++;
}
console.log('-------------------------------------------------------------------------');
console.log(failed === 0 ? `All ${results.length} checks passed.` : `${failed} of ${results.length} checks failed.`);
if (failed > 0) process.exitCode = 1;
