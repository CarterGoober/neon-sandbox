import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { get as httpGet } from 'node:http';
import { connect as netConnect, createServer as netServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { WebSocket } from 'ws';
import { startServer } from '../server/index';
import { createSandboxArena } from '../src/shared/arena';
import { aimAnglesAt, cameraPose, traceShot } from '../src/shared/combat';
import {
  PROTOCOL_VERSION,
  TICK_HZ,
  nextSeq,
  type ClientMessage,
  type LobbyPlayer,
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
// `null` records a check this platform cannot make, so it prints SKIP instead
// of claiming a pass or failing the suite for something Windows does not have.
const results: Array<[string, boolean | null, string]> = [];

function check(name: string, ok: boolean | null, detail: string): void {
  results.push([name, ok, detail]);
}

/** Windows terminates on SIGTERM instead of delivering it, so no handler runs. */
const GRACEFUL_STOP = process.platform !== 'win32';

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
  opponentName: string | null;
  errors: string[];
  /** Last roster broadcast received, if any. */
  lobby: LobbyPlayer[] | null;
  /** Last shared-lobby snapshot, which is where name tags and skins come from. */
  warmup: Snapshot | null;
  /** The warmup id message, which tells a reconnecting socket which body is its own. */
  warmupId: string | null;
  seq: number;
  /** Dead cells as sent with a resume snapshot, if one has arrived. */
  destroyed: number[] | null;
}

function connect(
  port: number,
  name: string,
  token?: string,
  ip?: string,
  options: { queue?: boolean; ready?: boolean; styleId?: string } = {},
): Promise<TestClient> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/ws`,
      ip ? { headers: { 'x-forwarded-for': ip } } : undefined,
    );
    const client: TestClient = {
      name,
      ws,
      token: token ?? null,
      playerId: '',
      info: null,
      snapshot: null,
      events: [],
      opponent: null,
      opponentName: null,
      errors: [],
      lobby: null,
      warmup: null,
      warmupId: null,
      seq: 0,
      destroyed: null,
    };
    let welcomed = false;

    ws.on('open', () => {
      const hello: ClientMessage = {
        t: 'hello',
        name,
        ...(token ? { token } : {}),
        ...(options.styleId ? { styleId: options.styleId } : {}),
      };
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
          client.playerId = message.id;
          if (!welcomed) {
            welcomed = true;
            // A watcher only says hello, so it can observe the roster without
            // being paired into a duel.
            if (options.queue !== false) {
              ws.send(JSON.stringify({ t: 'queue' } satisfies ClientMessage));
              // Pairing needs two ready players, so a plain client opts in too.
              if (options.ready !== false) {
                ws.send(JSON.stringify({ t: 'ready', ready: true } satisfies ClientMessage));
              }
            }
            resolve(client);
          }
          break;
        case 'match':
          client.playerId = message.info.playerId;
          client.info = message.info;
          break;
        case 'snapshot':
          client.snapshot = message.snapshot;
          if (message.snapshot.destroyed) client.destroyed = message.snapshot.destroyed;
          client.events.push(...message.events);
          if (client.events.length > 600) client.events.splice(0, 300);
          break;
        case 'opponent':
          client.opponent = message.state;
          client.opponentName = message.name;
          break;
        case 'lobby':
          client.lobby = message.players;
          break;
        case 'warmup':
          client.warmupId = message.playerId;
          break;
        case 'warmupSnapshot':
          client.warmup = message.snapshot;
          break;
        case 'error':
          client.errors.push(message.message);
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
  const room = new Room('rounds', arena, 1, () => undefined);
  const messages: ServerMessage[] = [];
  const peer = (playerId: string, name: string) => ({
    playerId,
    name,
    pose: 'ready',
    send: (message: ServerMessage) => messages.push(message),
  });
  room.join(peer('a', 'ALPHA'), 0);
  room.join(peer('b', 'BRAVO'), 1);
  room.start();

  // A room opens on a count-in; hand it to live play before testing the round.
  const startRound = (): void => {
    room.match.phaseEndsAt = room.match.now;
    room.tick(0.1);
  };
  startRound();

  const wipe = (team: number): void => {
    for (const p of room.match.players) {
      if (p.team !== team) continue;
      p.alive = false;
      p.health = 0;
    }
  };

  wipe(1);
  room.tick(0.1);
  check(
    'one round does not end the duel',
    !room.isEnded && room.match.phase === 'intermission' && room.match.roundWins[0] === 1,
    room.isEnded
      ? 'room closed after one round'
      : `rounds ${room.match.roundWins.join('-')}, phase ${room.match.phase}`,
  );

  // Skip the intermission and the count-in that follows it, then take the round.
  startRound();
  startRound();
  wipe(1);
  room.tick(0.1);
  const over = messages.find((message) => message.t === 'over');
  check(
    'two rounds end the duel with a winner',
    room.isEnded &&
      over?.t === 'over' &&
      over.winner === 0 &&
      over.reason === 'rounds' &&
      over.rounds[0] === 2,
    over?.t === 'over'
      ? `winner ${over.winner}, ${over.rounds.join('-')} rounds, ${over.reason}`
      : 'no result sent',
  );
}

{
  const room = new Room('forfeit', arena, 2, () => undefined);
  const messages: ServerMessage[] = [];
  const peer = (playerId: string, name: string) => ({
    playerId,
    name,
    pose: 'ready',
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

// --- A 2v2 side forfeits only when both of its players are gone ---
{
  const room = new Room('squads', arena, 3, () => undefined);
  const messages: ServerMessage[] = [];
  const peer = (playerId: string, name: string) => ({
    playerId,
    name,
    pose: 'ready',
    send: (message: ServerMessage) => messages.push(message),
  });
  room.join(peer('r1', 'RED-1'), 0);
  room.join(peer('r2', 'RED-2'), 0);
  room.join(peer('c1', 'CYAN-1'), 1);
  room.join(peer('c2', 'CYAN-2'), 1);
  room.start();

  const first = messages.find((message) => message.t === 'match');
  const info = first?.t === 'match' ? first.info : null;
  const names = (list: { name: string }[] | undefined): string =>
    (list ?? []).map((p) => p.name).sort().join('+');
  check(
    'a 2v2 room names both opponents and the teammate',
    names(info?.opponents) === 'CYAN-1+CYAN-2' && names(info?.teammates) === 'RED-2',
    info ? `vs ${names(info.opponents)} with ${names(info.teammates)}` : 'no match message',
  );

  room.disconnect('r2');
  for (let i = 0; i < 50 && !room.isEnded; i++) room.tick(0.5);
  check(
    'one player down does not forfeit the 2v2 side',
    !room.isEnded && room.match.phase === 'live',
    room.isEnded ? 'room closed with a teammate still playing' : `phase ${room.match.phase}`,
  );

  room.disconnect('r1');
  for (let i = 0; i < 50 && !room.isEnded; i++) room.tick(0.5);
  const over = messages.find((message) => message.t === 'over');
  check(
    'a 2v2 side with nobody left forfeits',
    room.isEnded && over?.t === 'over' && over.winner === 1 && over.reason === 'disconnect',
    over?.t === 'over' ? `winner ${over.winner}, ${over.reason}` : 'no result sent',
  );
}

const server = await startServer(0);
try {
  // --- Presence: names, renames and skins reach the lobby without a duel ---
  {
    const watcherA = await connect(server.port, 'WATCH-A', undefined, undefined, { queue: false });
    const watcherB = await connect(server.port, 'WATCH-B', undefined, undefined, { queue: false });
    const listed = await until(
      () =>
        watcherA.lobby?.some((p) => p.name === 'WATCH-B') === true &&
        watcherB.lobby?.some((p) => p.name === 'WATCH-A') === true,
      4000,
    );
    check(
      'the online list carries the callsigns clients actually sent',
      listed,
      (watcherA.lobby ?? []).map((p) => p.name).join(', ') || 'no roster',
    );

    send(watcherB, { t: 'name', name: '  RENAMED\u0000  ' });
    const renamed = await until(() => watcherA.lobby?.some((p) => p.name === 'RENAMED') === true, 3000);
    check(
      'renaming cleans the name and updates the roster without requeueing',
      renamed && watcherA.lobby?.some((p) => p.name === 'WATCH-B') !== true,
      (watcherA.lobby ?? []).map((p) => p.name).join(', ') || 'no roster',
    );

    // The shared lobby body is what other clients read the name tag from.
    const bodyNamed = await until(
      () =>
        watcherA.warmup?.players.some((p) => p.id === watcherB.playerId && p.name === 'RENAMED') ===
        true,
      3000,
    );
    check('a rename reaches the shared lobby body', bodyNamed, 'warmup body renamed');

    send(watcherB, { t: 'name', name: ' \t  ' });
    const blank = await until(() => watcherA.lobby?.some((p) => p.name === 'PLAYER') === true, 3000);
    const bodyBlank = await until(
      () =>
        watcherA.warmup?.players.some((p) => p.id === watcherB.playerId && p.name === 'PLAYER') ===
        true,
      3000,
    );
    check(
      'a blank rename falls back to PLAYER on the roster and the body',
      blank && bodyBlank,
      `roster ${blank}, body ${bodyBlank}`,
    );

    send(watcherA, { t: 'skin', styleId: 'plasma' });
    await wait(250);
    const refused = watcherA.warmup?.players.find((p) => p.id === watcherA.playerId)?.styleId;
    check(
      'an invented skin is refused',
      refused === 'standard',
      `styleId ${refused ?? 'missing'}`,
    );

    send(watcherA, { t: 'skin', styleId: 'gold' });
    const painted = await until(
      () => watcherA.warmup?.players.find((p) => p.id === watcherA.playerId)?.styleId === 'gold',
      3000,
    );
    check('a catalogue skin reaches the lobby snapshot', painted, 'styleId gold');

    // A queue message can also carry a fresh name (the client may have typed
    // while the socket was still dialling); the body must follow the roster.
    const queued = await connect(server.port, 'QUEUER', undefined, undefined, { queue: false });
    send(queued, { t: 'queue', name: 'QUEUED' });
    const bodyRenamed = await until(
      () => queued.warmup?.players.some((p) => p.id === queued.playerId && p.name === 'QUEUED') === true,
      3000,
    );
    check(
      'a queue-time rename reaches the shared body and the roster',
      bodyRenamed &&
        queued.lobby?.find((p) => p.id === queued.playerId)?.status === 'searching',
      `body ${queued.warmup?.players.find((p) => p.id === queued.playerId)?.name ?? '?'}, ` +
        `status ${queued.lobby?.find((p) => p.id === queued.playerId)?.status ?? '?'}`,
    );
    queued.ws.close();

    // Refreshing or opening a second tab with the same token takes the session
    // over: it must get its body id back and pick up the name it just sent.
    const resumed = await connect(server.port, 'TAKEN', watcherA.token ?? undefined, undefined, {
      queue: false,
    });
    const takenOver = await until(
      () =>
        resumed.warmupId === resumed.playerId &&
        resumed.warmup?.players.some((p) => p.id === resumed.playerId && p.name === 'TAKEN') === true,
      3000,
    );
    check(
      'a token takeover restores the warmup id and the new name',
      takenOver,
      `warmup ${resumed.warmupId ?? 'none'}, ` +
        `body ${resumed.warmup?.players.find((p) => p.id === resumed.playerId)?.name ?? '?'}`,
    );
    resumed.ws.close();
    watcherA.ws.close();
    watcherB.ws.close();
    await wait(200);
  }

  const alpha = await connect(server.port, 'ALPHA', undefined, undefined, { styleId: 'gold' });
  const bravo = await connect(server.port, 'BRAVO', undefined, undefined, { styleId: 'ice' });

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
    alpha.info?.opponents[0]?.name === 'BRAVO' &&
      bravo.info?.opponents[0]?.name === 'ALPHA' &&
      alpha.info?.teammates.length === 0,
    `${alpha.info?.opponents[0]?.name} vs ${bravo.info?.opponents[0]?.name}`,
  );

  await until(() => alpha.snapshot !== null && bravo.snapshot !== null, 3000);
  check(
    'both clients receive snapshots',
    alpha.snapshot !== null && bravo.snapshot !== null,
    `tick ${alpha.snapshot?.tick ?? '?'}`,
  );

  // --- Count-in ---
  const counted = await until(() => alpha.snapshot?.phase === 'countdown', 4000);
  check(
    'a paired duel opens on a count-in',
    counted && alpha.snapshot?.phase === 'countdown',
    `phase ${alpha.snapshot?.phase ?? 'none'}`,
  );
  // A loadout swap is a break-time message: bravo trades the tube for a rifle
  // and alpha sees the pick in the snapshots the server sends on. 1v1, so the
  // body alpha is not driving is bravo.
  const other = () => alpha.snapshot?.players.find((p) => p.id !== alpha.playerId);
  check(
    'match snapshots carry every callsign, pose and skin',
    other()?.name === 'BRAVO' && other()?.styleId === 'ice' && other()?.pose === 'ready',
    `alpha sees ${other()?.name ?? '?'} in ${other()?.styleId ?? '?'}, pose ${other()?.pose ?? '?'}`,
  );
  const bravoLoadout = other()?.loadout;
  if (bravoLoadout && bravoLoadout.length === 4) {
    const swapped = [...bravoLoadout];
    swapped[1] = 'rifle';
    send(bravo, { t: 'loadout', loadout: swapped });
  }
  const swapSeen = await until(() => other()?.loadout[1] === 'rifle', 3000);
  check(
    'a break-time loadout swap reaches the server and the other client',
    swapSeen && other()?.loadout[1] === 'rifle',
    `alpha sees bravo carrying ${other()?.loadout[1] ?? '?'} in slot 2`,
  );

  const handedOver = await until(() => alpha.snapshot?.phase === 'live', 12_000);
  check(
    'the count-in hands the duel to a live round',
    handedOver && alpha.snapshot?.phase === 'live',
    `phase ${alpha.snapshot?.phase ?? 'none'}`,
  );

  send(bravo, { t: 'loadout', loadout: ['shotgun', 'rifle', 'blade', 'medkit'] });
  await wait(300);
  check(
    'a live round refuses the swap',
    other()?.loadout[0] === 'rifle',
    `slot 1 still ${other()?.loadout[0] ?? '?'} once the round is live`,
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

  // --- A rocket's crater is replicated to both players ---
  {
    alpha.events.length = 0;
    bravo.events.length = 0;
    // Aim at the floor so the blast always lands, wherever the spawns put them.
    for (let i = 0; i < 6; i++) {
      send(alpha, { t: 'input', frame: localFrame({ seq: ++alpha.seq, slot: 1, pitch: -0.75 }) });
      await wait(1000 / TICK_HZ);
    }
    for (let i = 0; i < 4; i++) {
      send(alpha, {
        t: 'input',
        frame: localFrame({ seq: ++alpha.seq, slot: 1, pitch: -0.75, fire: true }),
      });
      await wait(1000 / TICK_HZ);
    }
    send(alpha, { t: 'input', frame: localFrame({ seq: ++alpha.seq, pitch: -0.75 }) });

    const blasted = await until(
      () =>
        alpha.events.some((event) => event.type === 'explosion') &&
        bravo.events.some((event) => event.type === 'explosion'),
      6000,
    );
    const seen = bravo.events.find((event) => event.type === 'explosion');
    check(
      'a rocket blast reaches both players as an event',
      blasted && seen?.type === 'explosion' && seen.cells > 0,
      seen?.type === 'explosion'
        ? `${seen.cells} cells carved, radius ${seen.radius}`
        : 'no explosion reached the opponent',
    );
  }

  // --- Damage actually crosses the wire, computed by the server ---
  {
    alpha.events.length = 0;
    // Both players walk out of their spawn pockets and down the open east lane,
    // where they have a clear line on each other. The spawn screen has to be
    // walked around and a flank step stepped past, so each body follows a short
    // waypoint list before it takes its shot.
    const routes = new Map<string, Array<{ x: number; z: number }>>([
      [alpha.playerId, [{ x: 0, z: 20.5 }, { x: 21.5, z: 20.5 }, { x: 21.5, z: 6 }]],
      [bravo.playerId, [{ x: 0, z: -21.5 }, { x: 21.5, z: -21.5 }, { x: 21.5, z: -2 }]],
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
      const route = routes.get(client.playerId) ?? [];
      while (route.length > 0 && Math.hypot(self.pos.x - route[0]!.x, self.pos.z - route[0]!.z) < 1) {
        route.shift();
      }
      const goal = route[0] ?? null;
      send(client, {
        t: 'input',
        frame: localFrame({
          seq: ++client.seq,
          forward: clear || goal === null ? 0 : 1,
          sprint: true,
          yaw: clear ? aim.yaw : goal ? Math.atan2(-(goal.x - self.pos.x), -(goal.z - self.pos.z)) : self.yaw,
          pitch: clear ? aim.pitch : 0,
          // Back to the rifle: the rocket check before this one spends the tube,
          // so aiming with whatever is still selected can leave nothing to fire.
          slot: 0,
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
  check(
    'a dropped opponent is announced by name',
    announced && alpha.opponentName === 'BRAVO',
    `alpha saw "${alpha.opponent}" from ${alpha.opponentName}`,
  );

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
    'a reconnecting client is sent the battlefield it missed',
    (bravo2.destroyed?.length ?? 0) > 0,
    `${bravo2.destroyed?.length ?? 0} dead cells on the resume snapshot`,
  );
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

// --- Hardening: health, static containment, per-address caps, heartbeat, SIGTERM ---

interface RawSocket {
  ws: WebSocket;
  opened: boolean;
  closed: { code: number; reason: string } | null;
}

/** A socket with no game protocol on top, used to test transport-level behaviour. */
function openRaw(port: number, headers: Record<string, string> = {}): Promise<RawSocket> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers });
    const conn: RawSocket = { ws, opened: false, closed: null };
    ws.on('open', () => {
      conn.opened = true;
      resolve(conn);
    });
    ws.on('close', (code, reason) => {
      conn.closed = { code, reason: String(reason) };
      resolve(conn);
    });
    ws.on('error', () => resolve(conn));
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true;
    await wait(20);
  }
  return predicate();
}

/** Runs a block with temporary environment settings, then restores them. */
async function withEnv<T>(vars: Record<string, string>, run: () => Promise<T>): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(vars)) {
    saved.set(key, process.env[key]);
    process.env[key] = value;
  }
  try {
    return await run();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** An HTTP request with the exact path given, bypassing client-side URL cleanup. */
function rawGet(
  port: number,
  path: string,
): Promise<{ status: number; body: string; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolve, reject) => {
    const req = httpGet(
      { host: '127.0.0.1', port, path, headers: { connection: 'close' } },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          body += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
      },
    );
    req.on('error', reject);
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = netServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

// --- Health endpoint and static containment ---
{
  const root = await mkdtemp(join(tmpdir(), 'neon-static-'));
  await writeFile(join(root, 'index.html'), '<!doctype html><title>SHELL</title>');
  await writeFile(join(root, 'app.js'), 'console.log("app");');
  const secret = `neon-secret-${randomBytes(4).toString('hex')}.txt`;
  await writeFile(join(dirname(root), secret), 'TOP SECRET outside the static root');

  const server = await startServer(0, { staticDir: root });
  try {
    const health = await rawGet(server.port, '/health');
    const body = JSON.parse(health.body) as Record<string, unknown>;
    check(
      'health endpoint reports a live protocol',
      health.status === 200 &&
        body.status === 'ok' &&
        body.protocol === PROTOCOL_VERSION &&
        typeof body.uptimeSec === 'number',
      `${health.status} ${health.body}`,
    );
    check(
      'health response is never cached',
      health.headers['cache-control'] === 'no-store',
      `cache-control ${String(health.headers['cache-control'])}`,
    );
    // The keepalive can only claim protection when it read a user table. A
    // regression that reported `ok` for the Storage heartbeat would pass every
    // other check in this file, so pin the vocabulary here.
    const keepalive = body.keepalive as { state?: string } | undefined;
    check(
      'health reports a keepalive state that means one thing',
      typeof keepalive?.state === 'string' &&
        ['off', 'pending', 'ok', 'weak', 'failing'].includes(keepalive.state),
      JSON.stringify(keepalive),
    );
    if (!process.env.SUPABASE_URL) {
      check(
        'a server with no relay credentials reports the keepalive as off',
        keepalive?.state === 'off',
        String(keepalive?.state),
      );
    }

    const shell = await rawGet(server.port, '/');
    const route = await rawGet(server.port, '/practice/somewhere?x=1');
    const asset = await rawGet(server.port, '/app.js');
    check(
      'the client shell is served with an SPA fallback',
      shell.status === 200 &&
        shell.body.includes('SHELL') &&
        route.status === 200 &&
        route.body.includes('SHELL'),
      `root ${shell.status}, route ${route.status}`,
    );
    check(
      'built assets keep their content type',
      asset.status === 200 &&
        String(asset.headers['content-type']).startsWith('text/javascript'),
      `${asset.status} ${String(asset.headers['content-type'])}`,
    );

    const attempts = [
      `/../${secret}`,
      `/%2e%2e/${secret}`,
      `/..%2f${secret}`,
      `/%2e%2e%2f${secret}`,
      `/%2e%2e%2f%2e%2e%2f${secret}`,
    ];
    const escapes: Array<{ path: string; status: number; body: string }> = [];
    for (const path of attempts) {
      const res = await rawGet(server.port, path);
      escapes.push({ path, status: res.status, body: res.body });
    }
    check(
      'static paths cannot escape the client build',
      escapes.every((r) => !r.body.includes('TOP SECRET') && !r.body.includes('root:')),
      escapes.map((r) => `${r.path} -> ${r.status}`).join(', '),
    );

    const live = await openRaw(server.port);
    await wait(150);
    const counted = JSON.parse((await rawGet(server.port, '/health')).body) as Record<string, number>;
    check(
      'health counts live connections',
      counted.connections === 1 && counted.sessions === 0,
      `connections ${counted.connections}, sessions ${counted.sessions}`,
    );
    live.ws.close();
  } finally {
    await server.close();
  }
}

// --- Leaving the queue frees the slot ---
{
  const server = await startServer(0);
  try {
    const waiter = await connect(server.port, 'LEAVER');
    const queuedNow = async (): Promise<number> => {
      const body = JSON.parse((await rawGet(server.port, '/health')).body) as { queued?: number };
      return body.queued ?? 0;
    };
    let before = 0;
    for (let i = 0; i < 40 && before !== 1; i++) {
      before = await queuedNow();
      if (before !== 1) await wait(50);
    }
    send(waiter, { t: 'leave' });
    await wait(200);
    const after = await queuedNow();
    // The next player to queue must not be paired with the one who left.
    const partner = await connect(server.port, 'PARTNER');
    await wait(700);
    check(
      'leaving the queue frees the slot',
      before === 1 && after === 0 && partner.info === null,
      `queued ${before} -> ${after}, partner ${partner.info ? 'matched' : 'still waiting'}`,
    );
    waiter.ws.close();
    partner.ws.close();
  } finally {
    await server.close();
  }
}

// --- Presence roster: who is online and who is waiting ---
{
  const server = await startServer(0);
  try {
    const watcher = await connect(server.port, 'WATCHER', undefined, undefined, { queue: false });
    const sawSelf = await until(() => (watcher.lobby?.length ?? 0) === 1, 3000);
    const self = watcher.lobby?.[0];
    check(
      'a connected client sees itself in the lobby roster',
      sawSelf && self?.name === 'WATCHER' && self?.status === 'idle',
      `${watcher.lobby?.length ?? 0} online, self ${self?.name ?? 'absent'} ${self?.status ?? ''}`,
    );

    const seeker = await connect(server.port, 'SEEKER', undefined, undefined, { queue: false });
    send(seeker, { t: 'queue', name: 'SEEKER' });
    const searchingForOthers = await until(
      () => (watcher.lobby ?? []).some((p) => p.name === 'SEEKER' && p.status === 'searching'),
      3000,
    );
    check(
      'queueing shows up in the roster for everyone else',
      searchingForOthers && (watcher.lobby?.length ?? 0) === 2,
      `${watcher.lobby?.length ?? 0} online, SEEKER ${
        (watcher.lobby ?? []).find((p) => p.name === 'SEEKER')?.status ?? 'missing'
      }`,
    );

    send(seeker, { t: 'leave' });
    const backToIdle = await until(
      () => (watcher.lobby ?? []).some((p) => p.name === 'SEEKER' && p.status === 'idle'),
      3000,
    );
    check(
      'leaving the queue returns the roster entry to idle',
      backToIdle,
      `SEEKER ${(watcher.lobby ?? []).find((p) => p.name === 'SEEKER')?.status ?? 'missing'}`,
    );

    seeker.ws.close();
    const leftRoster = await until(
      () =>
        (watcher.lobby?.length ?? 0) === 1 &&
        !(watcher.lobby ?? []).some((p) => p.name === 'SEEKER'),
      3000,
    );
    check(
      'a closed socket leaves the roster',
      leftRoster,
      `${watcher.lobby?.length ?? 0} online after the drop`,
    );

    watcher.ws.close();
  } finally {
    await server.close();
  }
}

// --- A reconnecting socket always gets the roster ---
{
  const server = await startServer(0);
  try {
    const first = await connect(server.port, 'SOLO', undefined, undefined, { queue: false });
    const sawFirst = await until(() => (first.lobby?.length ?? 0) === 1, 3000);

    // Same token, same session, same name: the roster is byte-identical to the
    // last broadcast, so only a direct send can reach this new socket.
    const resumed = await connect(
      server.port,
      'SOLO',
      first.token ?? undefined,
      undefined,
      { queue: false },
    );
    const sawResumed = await until(() => (resumed.lobby?.length ?? 0) === 1, 3000);
    check(
      'a socket that reconnects with its token still receives the roster',
      sawFirst && sawResumed && resumed.lobby?.[0]?.name === 'SOLO',
      `first socket ${first.lobby?.length ?? 0} online, resumed ${resumed.lobby?.length ?? 0}`,
    );

    resumed.ws.close();
  } finally {
    await server.close();
  }
}

// --- Ready-up: a match needs both players to opt in ---
{
  const server = await startServer(0);
  try {
    const watcher = await connect(server.port, 'WATCHER', undefined, undefined, { queue: false });
    const alpha = await connect(server.port, 'ALPHA', undefined, undefined, { queue: false });
    const bravo = await connect(server.port, 'BRAVO', undefined, undefined, { queue: false });

    send(alpha, { t: 'queue', name: 'ALPHA' });
    send(bravo, { t: 'queue', name: 'BRAVO' });
    await wait(600);
    check(
      'queued players are not paired before they are ready',
      alpha.info === null && bravo.info === null,
      `alpha ${alpha.info ? 'matched' : 'waiting'}, bravo ${bravo.info ? 'matched' : 'waiting'}`,
    );

    send(alpha, { t: 'ready', ready: true });
    await wait(600);
    const rosterSaysReady = await until(
      () => (watcher.lobby ?? []).some((p) => p.name === 'ALPHA' && p.ready),
      2000,
    );
    check(
      'one ready player still waits, and the roster says ready',
      alpha.info === null && bravo.info === null && rosterSaysReady,
      `alpha ${alpha.info ? 'matched' : 'waiting'}, roster ready ${rosterSaysReady}`,
    );

    send(bravo, { t: 'ready', ready: true });
    const paired = await until(() => alpha.info !== null && bravo.info !== null, 3000);
    check(
      'both ready players are paired',
      paired && alpha.info?.roomId === bravo.info?.roomId && !!alpha.info?.roomId,
      `room ${alpha.info?.roomId ?? 'none'}`,
    );

    alpha.ws.close();
    bravo.ws.close();

    // Readiness belongs to one search: leaving drops it, so the next queue is
    // a fresh, unready entry rather than a silent instant match.
    const charlie = await connect(server.port, 'CHARLIE', undefined, undefined, { queue: false });
    send(charlie, { t: 'queue', name: 'CHARLIE' });
    send(charlie, { t: 'ready', ready: true });
    const readySeen = await until(
      () => (watcher.lobby ?? []).some((p) => p.name === 'CHARLIE' && p.ready),
      2000,
    );
    send(charlie, { t: 'leave' });
    const cleared = await until(
      () =>
        (watcher.lobby ?? []).some(
          (p) => p.name === 'CHARLIE' && !p.ready && p.status === 'idle',
        ),
      2000,
    );
    check(
      'leaving the queue clears readiness',
      readySeen && cleared,
      `ready seen ${readySeen}, back to idle and not ready ${cleared}`,
    );

    charlie.ws.close();
    watcher.ws.close();
  } finally {
    await server.close();
  }
}

// --- Readiness survives a reconnect while queued ---
{
  const server = await startServer(0);
  try {
    const alpha = await connect(server.port, 'ALPHA', undefined, undefined, { queue: false });
    const bravo = await connect(server.port, 'BRAVO', undefined, undefined, { queue: false });
    send(alpha, { t: 'queue', name: 'ALPHA', format: '1v1' });
    send(alpha, { t: 'ready', ready: true });
    send(bravo, { t: 'queue', name: 'BRAVO', format: '1v1' });
    const readyBefore = await until(
      () => (bravo.lobby ?? []).some((p) => p.name === 'ALPHA' && p.ready),
      2000,
    );
    const token = alpha.token ?? '';

    // The socket dies mid-search. The page dials again with its token and
    // re-sends the queue and the readiness it still intends to hold; without
    // that the player would silently fall back to plain waiting.
    alpha.ws.close();
    await wait(300);
    const again = await connect(server.port, 'ALPHA', token, undefined, { queue: false });
    send(again, { t: 'queue', name: 'ALPHA', format: '1v1' });
    send(again, { t: 'ready', ready: true });

    const readyAfter = await until(
      () => (bravo.lobby ?? []).some((p) => p.name === 'ALPHA' && p.ready),
      3000,
    );
    const stillWaiting = again.info === null && bravo.info === null;
    send(bravo, { t: 'ready', ready: true });
    const paired = await until(() => again.info !== null && bravo.info !== null, 3000);
    check(
      'readiness survives a reconnect while queued',
      readyBefore &&
        readyAfter &&
        stillWaiting &&
        paired &&
        again.info?.roomId === bravo.info?.roomId,
      `ready before ${readyBefore}, after ${readyAfter}, still waiting ${stillWaiting}, matched ${paired}`,
    );

    again.ws.close();
    bravo.ws.close();
  } finally {
    await server.close();
  }
}

// --- Format reaches the server and opens its own queue ---
{
  const server = await startServer(0);
  try {
    const watcher = await connect(server.port, 'WATCHER', undefined, undefined, { queue: false });
    const solo = await connect(server.port, 'SOLO', undefined, undefined, { queue: false });
    send(solo, { t: 'queue', name: 'SOLO', format: '1v1' });
    const carried = await until(
      () => (watcher.lobby ?? []).some((p) => p.name === 'SOLO' && p.format === '1v1'),
      3000,
    );
    check(
      'the queued format reaches the roster',
      carried,
      `SOLO ${(watcher.lobby ?? []).find((p) => p.name === 'SOLO')?.format ?? 'missing'}`,
    );

    const duo = await connect(server.port, 'DUO', undefined, undefined, { queue: false });
    send(duo, { t: 'queue', name: 'DUO', format: '2v2' });
    const accepted = await until(
      () =>
        (watcher.lobby ?? []).some(
          (p) => p.name === 'DUO' && p.format === '2v2' && p.status === 'searching',
        ),
      3000,
    );
    await wait(200);
    check(
      'a 2v2 queue is accepted and waits with no error',
      accepted && duo.errors.length === 0 && duo.info === null,
      duo.errors.join(' | ') || 'DUO searching 2v2',
    );

    solo.ws.close();
    duo.ws.close();
    watcher.ws.close();
  } finally {
    await server.close();
  }
}

// --- 2v2: four ready peers in one room; each format drains on its own ---
// No raised queue cap here: four sessions from one address have to fit under
// the default, or a 2v2 group on one network can never form. The addresses are
// named through TRUST_PROXY so the 1v1 pair can queue from its own.
await withEnv({ TRUST_PROXY: '1' }, async () => {
  const server = await startServer(0);
  try {
    const group = '198.51.100.30';
    const pair = '198.51.100.31';
    const redA = await connect(server.port, 'RED-A', undefined, group, { queue: false });
    const redB = await connect(server.port, 'RED-B', undefined, group, { queue: false });
    const cyanA = await connect(server.port, 'CYAN-A', undefined, group, { queue: false });
    const cyanB = await connect(server.port, 'CYAN-B', undefined, group, { queue: false });

    // Staggered so the queue order - and so the sides - are the ones named here.
    const duo = async (client: TestClient): Promise<void> => {
      send(client, { t: 'queue', name: client.name, format: '2v2' });
      send(client, { t: 'ready', ready: true });
      await wait(80);
    };
    await duo(redA);
    await duo(redB);
    await duo(cyanA);
    check(
      'a 2v2 group waits for its fourth player',
      [redA, redB, cyanA].every((client) => client.info === null) && redA.errors.length === 0,
      `red ${redA.info ? 'matched' : 'waiting'}, ${redA.errors.join(' | ') || 'no errors'}`,
    );

    // The fourth queues without readying, so all four are waiting at once.
    send(cyanB, { t: 'queue', name: 'CYAN-B', format: '2v2' });
    await wait(150);
    check(
      'a full 2v2 group queues from one address',
      [redA, redB, cyanA, cyanB].every(
        (client) => client.errors.length === 0 && client.info === null,
      ),
      [redA, redB, cyanA, cyanB].flatMap((client) => client.errors).join(' | ') ||
        'four waiting, no errors',
    );

    // A ready 1v1 pair queued behind the forming group must not wait for it.
    const alpha = await connect(server.port, 'ALPHA', undefined, pair, { queue: false });
    const bravo = await connect(server.port, 'BRAVO', undefined, pair, { queue: false });
    send(alpha, { t: 'queue', name: 'ALPHA', format: '1v1' });
    send(alpha, { t: 'ready', ready: true });
    send(bravo, { t: 'queue', name: 'BRAVO', format: '1v1' });
    send(bravo, { t: 'ready', ready: true });
    const pairThrough = await until(
      () => alpha.info !== null && alpha.info.roomId === bravo.info?.roomId,
      3000,
    );
    check(
      'a forming 2v2 group does not hold up a ready 1v1 pair',
      pairThrough && redA.info === null && cyanA.info === null,
      `1v1 room ${alpha.info?.roomId ?? 'none'}, 2v2 still waiting ${redA.info === null && cyanB.info === null}`,
    );

        // The fourth is already queued from the check above; readying it finishes
    // the group.
    send(cyanB, { t: 'ready', ready: true });

    const formed = await until(
      () => [redA, redB, cyanA, cyanB].every((client) => client.info !== null),
      3000,
    );
    const roomId = redA.info?.roomId ?? '';
    check(
      'four ready 2v2 players share one room, two a side',
      formed &&
        roomId !== '' &&
        [redB, cyanA, cyanB].every((client) => client.info?.roomId === roomId) &&
        redA.info?.team === redB.info?.team &&
        cyanA.info?.team === cyanB.info?.team &&
        redA.info?.team !== cyanA.info?.team,
      `room ${roomId || 'none'}, red ${redA.info?.team}/${redB.info?.team}, cyan ${cyanA.info?.team}/${cyanB.info?.team}`,
    );

    const named = (list: { name: string }[] | undefined): string =>
      (list ?? []).map((p) => p.name).sort().join('+');
    check(
      'a 2v2 player is told both opponents and the teammate',
      named(redA.info?.opponents) === 'CYAN-A+CYAN-B' &&
        named(redA.info?.teammates) === 'RED-B',
      `vs ${named(redA.info?.opponents)} with ${named(redA.info?.teammates)}`,
    );

    await until(
      () => [redA, redB, cyanA, cyanB].every((client) => client.snapshot !== null),
      2000,
    );
    check(
      'the 2v2 snapshot carries all four players',
      redA.snapshot?.players.length === 4,
      `${redA.snapshot?.players.length ?? 0} players in the snapshot`,
    );

    // Two teammates on one pad would start inside each other; the spawn draw
    // has to hand each player on a side its own.
    const spot = (client: TestClient): string => {
      const me = client.snapshot?.players.find((p) => p.id === client.info?.playerId);
      return me ? `${me.pos.x.toFixed(2)},${me.pos.z.toFixed(2)}` : 'none';
    };
    check(
      '2v2 teammates start on different pads',
      spot(redA) !== 'none' && spot(redA) !== spot(redB) && spot(cyanA) !== spot(cyanB),
      `red ${spot(redA)} / ${spot(redB)}, cyan ${spot(cyanA)} / ${spot(cyanB)}`,
    );

    for (const client of [redA, redB, cyanA, cyanB, alpha, bravo]) client.ws.close();
  } finally {
    await server.close();
  }
});

// --- Per-address connection and queue caps (behind a proxy) ---
await withEnv(
  {
    TRUST_PROXY: '1',
    MAX_CONNECTIONS_PER_IP: '2',
    MAX_QUEUED_PER_IP: '1',
    MAX_QUEUE: '50',
    HEARTBEAT_MS: '60000',
  },
  async () => {
    const server = await startServer(0);
    try {
      const one = await openRaw(server.port, { 'x-forwarded-for': '203.0.113.7' });
      const two = await openRaw(server.port, { 'x-forwarded-for': '203.0.113.7' });
      const three = await openRaw(server.port, { 'x-forwarded-for': '203.0.113.7' });
      await waitFor(() => three.closed !== null || !three.opened, 1500);
      const other = await openRaw(server.port, { 'x-forwarded-for': '198.51.100.9' });
      const otherOpen = await waitFor(() => other.opened && other.closed === null, 400);
      check(
        'per-address connection cap rejects the surplus socket',
        three.closed?.code === 1008 && two.closed === null && one.closed === null,
        `surplus ${three.closed ? `closed ${three.closed.code}` : 'still open'}, kept ${one.closed ? 'closed' : 'open'}`,
      );
      check(
        'a different address still gets in',
        otherOpen,
        other.closed ? `closed ${other.closed.code}` : other.opened ? 'open' : 'blocked',
      );

      const queuedA = await connect(server.port, 'QUEUEA', undefined, '192.0.2.11');
      const queuedB = await connect(server.port, 'QUEUEB', undefined, '192.0.2.11');
      send(queuedA, { t: 'queue' });
      await wait(150);
      send(queuedB, { t: 'queue' });
      const rejected = await waitFor(() => queuedB.errors.length > 0, 1500);
      const queuedC = await connect(server.port, 'QUEUEC', undefined, '192.0.2.12');
      send(queuedC, { t: 'queue' });
      await wait(250);
      check(
        'per-address queue cap rejects a second waiting session',
        rejected && queuedB.errors.some((e) => /queued connections/i.test(e)) && queuedA.errors.length === 0,
        queuedB.errors.join(' | ') || 'no error',
      );
      check(
        'another address can still queue and pair',
        queuedC.errors.length === 0 && queuedC.info !== null,
        queuedC.info ? `paired as ${queuedC.info.opponents[0]?.name}` : 'never matched',
      );

      for (const client of [one, two, other]) client.ws.close();
      queuedA.ws.close();
      queuedB.ws.close();
      queuedC.ws.close();
    } finally {
      await server.close();
    }
  },
);

// --- Without TRUST_PROXY the header is ignored, so it cannot be spoofed ---
await withEnv({ TRUST_PROXY: '', MAX_CONNECTIONS_PER_IP: '1', HEARTBEAT_MS: '60000' }, async () => {
  const server = await startServer(0);
  try {
    const first = await openRaw(server.port, { 'x-forwarded-for': '203.0.113.50' });
    const second = await openRaw(server.port, { 'x-forwarded-for': '203.0.113.51' });
    await waitFor(() => second.closed !== null || !second.opened, 1500);
    check(
      'a spoofed X-Forwarded-For cannot lift the cap',
      second.closed?.code === 1008 && first.closed === null,
      second.closed ? `second closed ${second.closed.code}` : 'second stayed open',
    );
    first.ws.close();
    second.ws.close();
  } finally {
    await server.close();
  }
});

// --- Ping timeout: a peer that stops answering pings is dropped ---
await withEnv({ HEARTBEAT_MS: '150', SHUTDOWN_GRACE_MS: '200' }, async () => {
  const server = await startServer(0);
  try {
    // Raw TCP that completes the upgrade and then never answers a ping frame.
    const silent = netConnect(server.port, '127.0.0.1');
    silent.setEncoding('utf8');
    // Consume frames without answering: a paused stream never reports the close.
    silent.on('data', () => undefined);
    silent.on('error', () => undefined);
    let silentClosed = false;
    silent.on('close', () => {
      silentClosed = true;
    });
    silent.write(
      'GET /ws HTTP/1.1\r\n' +
        `Host: 127.0.0.1:${server.port}\r\n` +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
        'Sec-WebSocket-Version: 13\r\n\r\n',
    );
    const dropped = await waitFor(() => silentClosed, 4000);
    silent.destroy();

    const healthy = await openRaw(server.port);
    await wait(600);
    check(
      'a peer that never answers a ping is dropped',
      dropped,
      dropped ? 'silent socket closed' : 'silent socket survived 4s',
    );
    check(
      'a peer that answers pings stays connected',
      healthy.opened && healthy.closed === null,
      healthy.closed ? `closed ${healthy.closed.code}` : 'open after 4 heartbeats',
    );
    healthy.ws.close();
  } finally {
    await server.close();
  }
});

// --- SIGTERM: a spawned server drains, says goodbye, and exits 0 ---
{
  const port = await freePort();
  const child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: String(port), HEARTBEAT_MS: '60000', TRUST_PROXY: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    output += chunk;
  });
  child.stderr.on('data', (chunk: string) => {
    output += chunk;
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on('exit', (code, signal) => resolve({ code, signal }));
  });

  const started = await waitFor(() => output.includes('Neon Sandbox server on'), 20_000);
  let healthOk = false;
  if (started) {
    try {
      const res = await rawGet(port, '/health');
      healthOk = res.status === 200 && res.body.includes('"status":"ok"');
    } catch {
      healthOk = false;
    }
  }
  const client = started ? await openRaw(port) : null;
  const player = started ? await connect(port, 'SIGTERM') : null;
  if (player) send(player, { t: 'queue' });

  child.kill('SIGTERM');
  const closed = client ? await waitFor(() => client.closed !== null, 6000) : false;
  const stop = await Promise.race([exited, wait(8000).then(() => null)]);
  if (stop === null) child.kill('SIGKILL');

  check(
    'a spawned server answers health before shutdown',
    started && healthOk,
    started ? `health ${healthOk ? 'ok' : 'unreachable'}` : 'never logged a listening port',
  );
  check(
    'SIGTERM sends a going-away close to clients',
    GRACEFUL_STOP ? closed && client?.closed?.code === 1001 : null,
    GRACEFUL_STOP
      ? client?.closed
        ? `close ${client.closed.code} ${client.closed.reason}`
        : 'client left hanging'
      : 'skipped: Windows cannot deliver SIGTERM (checked on Linux hosts)',
  );
  check(
    'SIGTERM exits cleanly',
    GRACEFUL_STOP ? stop !== null && stop.code === 0 : null,
    GRACEFUL_STOP
      ? stop === null
        ? 'no exit within 8s'
        : `exit ${String(stop.code)} (${String(stop.signal)})`
      : 'skipped: Windows cannot deliver SIGTERM (checked on Linux hosts)',
  );
}

// --- Pose replication: cosmetic, validated, and carried in every snapshot ---
{
  const room = new Room('poses', arena, 1, () => undefined);
  const peer = (playerId: string) => ({
    playerId,
    name: playerId.toUpperCase(),
    pose: 'ready',
    send: () => undefined,
  });
  room.join(peer('a'), 0);
  room.join(peer('b'), 1);
  room.start();
  const a = room.match.players.find((p) => p.id === 'a');
  check(
    'a room starts players in the ready pose',
    a?.pose === 'ready',
    `pose=${String(a?.pose)}`,
  );
  check(
    'the match accepts a pose from the ladder',
    room.match.setPose('a', 'salute') && a?.pose === 'salute',
    `pose=${String(a?.pose)}`,
  );
  check(
    'the match refuses a pose it does not know',
    !room.match.setPose('a', 'moonwalk') && a?.pose === 'salute',
    `pose=${String(a?.pose)}`,
  );
  const snap = room.match.snapshot();
  check(
    'the equipped pose rides in snapshots',
    snap.players.find((p) => p.id === 'a')?.pose === 'salute',
    `snapshot pose=${String(snap.players.find((p) => p.id === 'a')?.pose)}`,
  );
}

let failed = 0;
let skipped = 0;
console.log('Neon Sandbox - network checks (real WebSocket server, headless clients)\n');
console.log('-------------------------------------------------------------------------');
for (const [name, ok, detail] of results) {
  if (ok === null) {
    skipped++;
    console.log(`SKIP  ${name}  [${detail}]`);
    continue;
  }
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  [${detail}]`);
  if (!ok) failed++;
}
console.log('-------------------------------------------------------------------------');
const passed = results.length - failed - skipped;
console.log(
  failed === 0
    ? `All ${passed} checks passed${skipped > 0 ? `, ${skipped} skipped on this platform` : ''}.`
    : `${failed} of ${results.length} checks failed.`,
);
if (failed > 0) process.exitCode = 1;
