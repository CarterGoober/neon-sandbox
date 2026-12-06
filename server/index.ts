import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import type { AddressInfo } from 'node:net';
import { createSandboxArena } from '../src/shared/arena';
import { BUILD_ID } from '../src/shared/build';
import {
  MAX_NAME_LENGTH,
  PROTOCOL_VERSION,
  parseClientMessage,
  type ClientMessage,
  type LobbyPlayer,
  type MatchFormat,
  type ServerMessage,
} from '../src/shared/protocol';
import type { InputFrame } from '../src/shared/types';
import { keepaliveStatus, startKeepalive, type KeepaliveStatus } from './keepalive';
import { Room, type RoomPeer } from './room';
import { Warmup } from './warmup';
import { knownSkin } from '../src/shared/shop';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

interface Session extends RoomPeer {
  readonly token: string;
  readonly playerId: string;
  /** Address the session arrived from, used for the per-address queue cap. */
  readonly ip: string;
  name: string;
  ws: WebSocket | null;
  room: Room | null;
  queued: boolean;
  queuedAt: number;
  /** Opted in to being paired; reset by every fresh queue join. */
  ready: boolean;
  /** What this session wants to play; it is only paired with the same format. */
  format: MatchFormat;
  /** Equipped lobby pose: kept here so it survives a rejoin and a new duel. */
  pose: string;
  /** Equipped skin id: also kept for the next duel's body. */
  styleId: string;
}

/** Players one room holds for each format. */
const FORMAT_SIZE: Record<MatchFormat, number> = { '1v1': 2, '2v2': 4 };

/**
 * The release the built client was stamped with. The build leaves its id in
 * dist/build-id.txt (vite.config.ts) because this process runs the TypeScript
 * sources, which never saw the bundler's constant: without the file a server
 * from source would report `dev` while the page it serves says otherwise.
 */
function builtRelease(): string {
  try {
    return readFileSync(new URL('../dist/build-id.txt', import.meta.url), 'utf8').trim() || BUILD_ID;
  } catch {
    return BUILD_ID;
  }
}
const RELEASE = builtRelease();

/** What a load balancer or uptime probe needs to decide the process is healthy. */
export interface ServerHealth {
  status: 'ok' | 'shutting_down';
  uptimeSec: number;
  protocol: number;
  /** The release this process was built from: the same id the client bundle carries. */
  build: string;
  connections: number;
  sessions: number;
  rooms: number;
  queued: number;
  /**
   * Whether the Supabase keepalive is really reading a row. A missing table or
   * a rejected key shows here, instead of only in the log, so an operator sees
   * it before the free project is paused for inactivity.
   */
  keepalive: KeepaliveStatus;
}

export interface ServerHandle {
  readonly port: number;
  /** Stops immediately: sockets are terminated. Safe to call more than once. */
  close(): Promise<void>;
  /** Stops politely: close frames first, a short drain, then force. */
  shutdown(reason: string): Promise<void>;
}

export interface StartServerOptions {
  /** Client build to serve; defaults to `<cwd>/dist`. */
  staticDir?: string;
}

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

function wrapAngle(value: number): number {
  const twoPi = Math.PI * 2;
  let a = value % twoPi;
  if (a > Math.PI) a -= twoPi;
  if (a < -Math.PI) a += twoPi;
  return a;
}

function cleanFormat(raw: unknown): MatchFormat | null {
  return raw === '1v1' || raw === '2v2' ? raw : null;
}

function cleanName(raw: unknown): string {
  if (typeof raw !== 'string') return 'PLAYER';
  const stripped = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_NAME_LENGTH);
  return stripped.length > 0 ? stripped : 'PLAYER';
}

/** Reads a positive integer from the environment, falling back on nonsense. */
function envInt(name: string, fallback: number, min = 1): number {
  const raw = process.env[name];
  const value = raw ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isFinite(value) && value >= min ? value : fallback;
}

function envFlag(name: string): boolean {
  const raw = (process.env[name] ?? '').toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

/**
 * The address a connection is attributed to.
 *
 * Behind a proxy every socket comes from the proxy, so per-address caps would
 * either be useless (one shared bucket) or, if the header were trusted blindly,
 * trivially bypassed by inventing addresses. The header is therefore only read
 * when TRUST_PROXY is set, which is a deployment decision, never a guess.
 */
function clientIp(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const header = req.headers['x-forwarded-for'];
    const raw = Array.isArray(header) ? header[0] : header;
    const first = raw?.split(',')[0]?.trim();
    if (first && first.length <= 64) return first;
  }
  return req.socket.remoteAddress ?? 'unknown';
}

/**
 * Server-side input validation. The client may send whatever it likes; only a
 * plausible intent frame survives this. Position, health and hits never arrive
 * from the client, so they cannot be forged.
 */
function sanitizeInput(raw: unknown): InputFrame | null {
  if (!raw || typeof raw !== 'object') return null;
  const f = raw as Record<string, unknown>;
  const num = (v: unknown, fallback: number): number =>
    typeof v === 'number' && Number.isFinite(v) ? v : fallback;

  // Ordering is enforced against the room's last applied sequence.
  const seq = num(f.seq, Number.NaN);
  if (!Number.isInteger(seq)) return null;

  const slotRaw = f.slot;
  const slot =
    typeof slotRaw === 'number' && Number.isInteger(slotRaw) && slotRaw >= 0 && slotRaw <= 3
      ? slotRaw
      : null;

  return {
    seq,
    forward: clamp(num(f.forward, 0), -1, 1),
    right: clamp(num(f.right, 0), -1, 1),
    yaw: wrapAngle(num(f.yaw, 0)),
    pitch: clamp(num(f.pitch, 0), -1.35, 1.35),
    sprint: f.sprint === true,
    jump: f.jump === true,
    slide: f.slide === true,
    fire: f.fire === true,
    aim: f.aim === true,
    reload: f.reload === true,
    slot,
  };
}

export function startServer(
  port = Number(process.env.PORT ?? 8080),
  options: StartServerOptions = {},
): Promise<ServerHandle> {
  const trustProxy = envFlag('TRUST_PROXY');
  const maxConnectionsPerIp = envInt('MAX_CONNECTIONS_PER_IP', 8);
  // Four by default: a full 2v2 group can queue from one address, which is what
  // four tabs on one machine - or four players on one network - look like.
  const maxQueuedPerIp = envInt('MAX_QUEUED_PER_IP', 4);
  const maxQueue = envInt('MAX_QUEUE', 100, 2);
  const heartbeatMs = envInt('HEARTBEAT_MS', 15_000, 50);
  const shutdownGraceMs = envInt('SHUTDOWN_GRACE_MS', 3_000, 0);
  const staticDir = options.staticDir ?? resolve(process.cwd(), 'dist');

  const byToken = new Map<string, Session>();
  const byPlayer = new Map<string, Session>();
  const queue: Session[] = [];
  const rooms = new Map<string, Room>();
  /** The shared lobby world everyone outside a duel walks around in. */
  const warmup = new Warmup(
    createSandboxArena(),
    Number.parseInt(randomBytes(3).toString('hex'), 16),
  );
  /** Live sockets per address, so one client cannot open unbounded sessions. */
  const connectionsByIp = new Map<string, number>();
  let closing = false;
  let closingPromise: Promise<void> | null = null;
  /** Set when the keepalive timer starts, so closing the server stops it. */
  let stopKeepalive: () => void = () => {};

  const send = (ws: WebSocket | null, message: ServerMessage): void => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify(message));
  };

  const makeSession = (token: string, name: string, ip: string, styleId: string): Session => {
    const playerId = `p_${randomBytes(6).toString('hex')}`;
    const session: Session = {
      token,
      playerId,
      ip,
      name,
      ws: null,
      room: null,
      queued: false,
      queuedAt: 0,
      ready: false,
      format: '1v1',
      pose: 'ready',
      styleId: knownSkin(styleId) ? styleId : 'standard',
      send: (message: ServerMessage) => send(session.ws, message),
    };
    byToken.set(token, session);
    byPlayer.set(playerId, session);
    return session;
  };

  const isLive = (session: Session): boolean =>
    session.ws !== null && session.ws.readyState === WebSocket.OPEN;

  const health = (): ServerHealth => ({
    status: closing ? 'shutting_down' : 'ok',
    uptimeSec: Math.round(process.uptime()),
    protocol: PROTOCOL_VERSION,
    build: RELEASE,
    connections: wss.clients.size,
    sessions: byPlayer.size,
    rooms: rooms.size,
    queued: queue.filter((session) => !session.room && session.queued).length,
    keepalive: keepaliveStatus(),
  });

  /** Most roster lines one broadcast will ever carry. */
  const MAX_LOBBY_ROSTER = 64;

  /**
   * The roster as it stands now: who is in the lobby, and who is waiting. A
   * session inside a duel is left out rather than listed as idle - it cannot be
   * matched, so reporting it as available would be a lie.
   */
  const roster = (): LobbyPlayer[] => {
    const players: LobbyPlayer[] = [];
    for (const session of byPlayer.values()) {
      if (!isLive(session) || session.room || players.length >= MAX_LOBBY_ROSTER) continue;
      players.push({
        id: session.playerId,
        name: session.name,
        status: session.queued ? 'searching' : 'idle',
        ready: session.queued && session.ready,
        format: session.format,
      });
    }
    players.sort((a, b) => a.name.localeCompare(b.name));
    return players;
  };

  /** Sends the roster to one socket, whatever was broadcast last. */
  const sendRoster = (session: Session): void => {
    if (isLive(session)) session.send({ t: 'lobby', players: roster() });
  };

  let lastRoster = '';
  /**
   * Broadcasts only when the roster changed, and reports whether it sent.
   *
   * A socket that has just arrived has missed every earlier broadcast, and its
   * roster is often identical to the last one - a refresh that takes over its
   * own session changes nothing at all - so the caller sends it one directly
   * when this returns false.
   */
  const broadcastLobby = (): boolean => {
    const players = roster();
    const key = JSON.stringify(players);
    if (key === lastRoster) return false;
    lastRoster = key;
    for (const session of byPlayer.values()) {
      if (isLive(session)) session.send({ t: 'lobby', players });
    }
    return true;
  };

  const roomClosed = (room: Room): void => {
    for (const id of room.playerIds()) {
      const session = byPlayer.get(id);
      if (!session || session.room !== room) continue;
      session.room = null;
      // A player who never reconnected should not stay in memory forever.
      if (session.ws === null) {
        byToken.delete(session.token);
        byPlayer.delete(session.playerId);
      } else {
        // Back in the lobby, back in the shared world.
        warmup.add(session);
      }
    }
    rooms.delete(room.id);
    console.log(`[room ${room.id}] closed (${room.match.score[0]}-${room.match.score[1]})`);
    // Room end can outlive a session that never reconnected, so the roster has
    // to be rebuilt after those are forgotten.
    broadcastLobby();
  };

  const startRoom = (sessions: Session[]): void => {
    const id = randomBytes(4).toString('hex');
    const seed = Number.parseInt(randomBytes(3).toString('hex'), 16);
    // Every duel gets its own arena: destruction is per-match state, so rooms
    // must not share (or reset) each other's craters.
    const room = new Room(id, createSandboxArena(), seed, roomClosed);
    rooms.set(id, room);
    // The first half of the group takes red, the rest cyan: one each in 1v1,
    // two a side in 2v2.
    const perTeam = sessions.length / 2;
    sessions.forEach((session, index) => {
      // The duel owns them now; the lobby world must let go of their body.
      warmup.remove(session.playerId);
      session.room = room;
      session.queued = false;
      room.join(session, index < perTeam ? 0 : 1);
    });
    room.start();
    const red = sessions.slice(0, perTeam).map((session) => session.name).join(' + ');
    const cyan = sessions.slice(perTeam).map((session) => session.name).join(' + ');
    console.log(`[room ${id}] ${red} (red) vs ${cyan} (cyan)`);
  };

  /** Drops sessions that queued but are no longer connected. */
  const pruneQueue = (): void => {
    for (let i = queue.length - 1; i >= 0; i--) {
      const session = queue[i];
      if (!session || !isLive(session) || session.room) queue.splice(i, 1);
    }
  };

  /**
   * The next complete group of ready players, if one is waiting. Formats are
   * drained independently: a 2v2 group still looking for its fourth must not
   * hold up a 1v1 pair queued behind it.
   */
  const nextGroup = (): Session[] | null => {
    for (const format of ['1v1', '2v2'] as const) {
      const waiting = queue.filter((session) => session.ready && session.format === format);
      if (waiting.length >= FORMAT_SIZE[format]) return waiting.slice(0, FORMAT_SIZE[format]);
    }
    return null;
  };

  /**
   * Pairs ready groups until none is complete. A session that is queued but not
   * ready keeps its place without blocking anyone else.
   */
  const pumpQueue = (): void => {
    pruneQueue();
    for (;;) {
      const group = nextGroup();
      if (!group) return;
      for (const session of group) {
        const index = queue.indexOf(session);
        if (index >= 0) queue.splice(index, 1);
      }
      startRoom(group);
    }
  };

  const queuedFrom = (ip: string): number =>
    queue.filter((session) => !session.room && session.queued && session.ip === ip).length;

  const joinQueue = (session: Session): void => {
    if (closing) {
      session.send({ t: 'error', message: 'Server is shutting down.' });
      return;
    }
    if (session.room || session.queued) return;
    pruneQueue();
    if (queue.length >= maxQueue) {
      session.send({ t: 'error', message: 'Queue is full; try again in a moment.' });
      return;
    }
    if (queuedFrom(session.ip) >= maxQueuedPerIp) {
      session.send({ t: 'error', message: 'Too many queued connections from this address.' });
      return;
    }
    session.queued = true;
    session.queuedAt = Date.now();
    // Queueing is an intent to wait, not an intent to play: readiness is opt-in.
    session.ready = false;
    queue.push(session);
    pumpQueue();
  };

  /**
   * Takes a session out of matchmaking. A session already inside a room is left
   * alone: the duel owns it now, and leaving mid-match is a disconnect, not a
   * queue change.
   */
  const leaveQueue = (session: Session): void => {
    if (!session.queued || session.room) return;
    session.queued = false;
    session.ready = false;
    const index = queue.indexOf(session);
    if (index >= 0) queue.splice(index, 1);
    console.log(`[queue] ${session.name} left`);
  };

  const headers = (contentType: string, cache: string): Record<string, string> => ({
    'content-type': contentType,
    'cache-control': cache,
    'x-content-type-options': 'nosniff',
  });

  const serveStatic = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    let pathname: string;
    try {
      pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname);
    } catch {
      res.writeHead(400, headers('text/plain; charset=utf-8', 'no-store'));
      res.end('bad path');
      return;
    }
    if (pathname.includes('\u0000')) {
      res.writeHead(400, headers('text/plain; charset=utf-8', 'no-store'));
      res.end('bad path');
      return;
    }

    if (pathname === '/health' || pathname === '/healthz') {
      res.writeHead(closing ? 503 : 200, headers('application/json; charset=utf-8', 'no-store'));
      res.end(JSON.stringify(health()));
      return;
    }

    if (pathname === '/') pathname = '/index.html';
    // Everything is resolved inside the client build. `..`, encoded separators
    // and absolute paths all fail this check, so no request can read the server
    // source or anything else above dist/.
    const file = resolve(staticDir, `.${pathname}`);
    if (file !== staticDir && !file.startsWith(staticDir + sep)) {
      res.writeHead(403, headers('text/plain; charset=utf-8', 'no-store'));
      res.end('forbidden');
      return;
    }
    try {
      const body = await readFile(file);
      res.writeHead(
        200,
        headers(
          MIME[extname(file)] ?? 'application/octet-stream',
          pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
        ),
      );
      res.end(body);
    } catch {
      // Single-page fallback: every unknown route gets the client shell.
      try {
        const shell = await readFile(resolve(staticDir, 'index.html'));
        res.writeHead(200, headers(MIME['.html'] ?? 'text/html; charset=utf-8', 'no-cache'));
        res.end(shell);
      } catch {
        res.writeHead(503, headers('text/plain; charset=utf-8', 'no-store'));
        res.end('Client build missing. Run "npm run build", or use the Vite dev server on :3000.');
      }
    }
  };

  const http = createServer((req, res) => {
    void serveStatic(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });

  const wss = new WebSocketServer({ server: http, path: '/ws', maxPayload: 8 * 1024 });
  const alive = new WeakMap<WebSocket, boolean>();

  wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
    const ip = clientIp(req, trustProxy);
    const open = connectionsByIp.get(ip) ?? 0;
    if (closing || open >= maxConnectionsPerIp) {
      ws.close(1008, closing ? 'server shutting down' : 'too many connections from this address');
      return;
    }
    connectionsByIp.set(ip, open + 1);
    ws.on('close', () => {
      const left = (connectionsByIp.get(ip) ?? 1) - 1;
      if (left > 0) connectionsByIp.set(ip, left);
      else connectionsByIp.delete(ip);
    });

    alive.set(ws, true);
    ws.on('pong', () => alive.set(ws, true));

    let session: Session | null = null;
    let budget = 240;
    const refill = setInterval(() => {
      budget = 240;
    }, 1000);
    refill.unref();

    ws.on('message', (raw) => {
      budget -= 1;
      if (budget <= 0) {
        ws.close(1008, 'message flood');
        return;
      }
      const message = parseClientMessage(String(raw));
      if (!message) return;
      handleMessage(message);
    });

    const handleMessage = (message: ClientMessage): void => {
      if (message.t === 'hello') {
        if (session) return;
        const token = typeof message.token === 'string' ? message.token.slice(0, 64) : null;
        const existing = token ? byToken.get(token) : undefined;

        if (existing && existing.ws !== ws) {
          // A refresh reconnects before the old socket's close is processed, so
          // take the session over instead of orphaning its duel.
          existing.ws?.close(4000, 'session resumed elsewhere');
          session = existing;
          session.ws = ws;
          session.name = cleanName(message.name);
          if (knownSkin(message.styleId)) session.styleId = message.styleId;
          else warmup.setStyle(session.playerId, session.styleId);
          session.send({
            t: 'welcome',
            version: PROTOCOL_VERSION,
            token: session.token,
            id: session.playerId,
            // Unless the duel is still live there is nothing to resume.
            resumed: session.room !== null,
          });
          if (session.room) session.room.connect(session);
          else warmup.add(session);
          // The roster may be byte-identical to the last broadcast (same session,
          // same name), so the deduplicated broadcast stays quiet - but this
          // socket is new and has never seen one.
          if (!broadcastLobby()) sendRoster(session);
          return;
        }

        session = makeSession(
          randomBytes(16).toString('hex'),
          cleanName(message.name),
          ip,
          typeof message.styleId === 'string' ? message.styleId : 'standard',
        );
        session.ws = ws;
        session.send({
          t: 'welcome',
          version: PROTOCOL_VERSION,
          token: session.token,
          id: session.playerId,
          resumed: false,
        });
        warmup.add(session);
        if (!broadcastLobby()) sendRoster(session);
        return;
      }

      if (!session) {
        send(ws, { t: 'error', message: 'Send hello first.' });
        return;
      }

      switch (message.t) {
        case 'queue': {
          // The page may have opened the socket on load to resume, then the
          // player typed a callsign before queueing.
          session.name = cleanName(message.name ?? session.name);
          // The roster and the shared body must not disagree about who is who.
          if (!session.room) warmup.setName(session.playerId, session.name);
          const format = cleanFormat(message.format);
          // Switching format mid-wait must not leave a 1v1 entry asking for 2v2:
          // drop out first, then join again under the new format.
          if (format && session.queued && format !== session.format) leaveQueue(session);
          if (format) session.format = format;
          joinQueue(session);
          // Also covers a callsign that changed on the way into the queue.
          broadcastLobby();
          break;
        }
        case 'leave':
          leaveQueue(session);
          broadcastLobby();
          break;
        case 'name': {
          // Renaming is a lobby act: a duel's roster is fixed for the match, so a
          // live room keeps the name it started with.
          if (session.room) break;
          const next = cleanName(message.name);
          if (next === session.name) break;
          session.name = next;
          warmup.setName(session.playerId, next);
          broadcastLobby();
          break;
        }
        case 'skin': {
          // Cosmetic and validated here, not in the browser: only catalogue ids
          // ever reach a snapshot other players render.
          if (!knownSkin(message.styleId)) break;
          session.styleId = message.styleId;
          if (session.room) session.room.match.setStyle(session.playerId, message.styleId);
          else warmup.setStyle(session.playerId, session.styleId);
          break;
        }
        case 'ready':
          // Readiness only means something while waiting: a session already in a
          // room is playing, and one that never queued has nothing to be ready for.
          if (!session.queued || session.room) break;
          session.ready = message.ready === true;
          pumpQueue();
          broadcastLobby();
          break;
        case 'input': {
          const frame = sanitizeInput(message.frame);
          if (!frame) break;
          if (session.room) session.room.acceptInput(session.playerId, frame);
          else warmup.acceptInput(session.playerId, frame);
          break;
        }
        case 'loadout':
          // The match validates the pick and the phase; the lobby has no loadout.
          // Wins live in the browser, so the server cannot check what is earned.
          if (session.room) session.room.match.setLoadout(session.playerId, message.loadout);
          break;
        case 'pose':
          // Cosmetic. The match checks the id against the ladder, and the
          // session keeps it so the next room starts with the same stance.
          session.pose = message.pose;
          if (session.room) session.room.match.setPose(session.playerId, message.pose);
          else warmup.setPose(session.playerId, message.pose);
          break;
        default:
          break;
      }
    };

    ws.on('close', () => {
      clearInterval(refill);
      if (!session || session.ws !== ws) return;
      if (session.room && !session.room.isEnded) {
        session.room.disconnect(session.playerId);
        session.ws = null;
        console.log(`[room ${session.room.id}] ${session.name} lost connection (grace 20s)`);
      } else {
        session.ws = null;
        if (session.queued) {
          session.queued = false;
          const index = queue.indexOf(session);
          if (index >= 0) queue.splice(index, 1);
        }
        byToken.delete(session.token);
        byPlayer.delete(session.playerId);
      }
      warmup.remove(session.playerId);
      broadcastLobby();
    });

    ws.on('error', () => {
      // A failed socket is handled by its close event.
    });
  });

  // A peer that stops answering pings is dropped: half-open TCP connections
  // (a laptop lid, a dead proxy) would otherwise hold a session forever.
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (alive.get(ws) === false) {
        ws.terminate();
        continue;
      }
      alive.set(ws, false);
      ws.ping();
    }
  }, heartbeatMs);
  heartbeat.unref();

  const roomClock = setInterval(() => {
    for (const room of rooms.values()) room.tick(1 / 60);
    warmup.tick(1 / 60);
  }, 1000 / 60);
  roomClock.unref();

  const queueClock = setInterval(() => {
    const now = Date.now();
    for (const session of queue) {
      if (session.room) continue;
      session.send({ t: 'queue', waitedMs: now - session.queuedAt });
    }
  }, 1000);
  queueClock.unref();

  /**
   * One shutdown path for both embedding (tests) and signals. `graceful` sends
   * a going-away frame so clients can show "server restarting" instead of a
   * silent drop; either way the timers stop, sockets are forced closed after
   * the grace window, and the port is released.
   */
  const stop = (graceful: boolean): Promise<void> => {
    if (closingPromise) return closingPromise;
    closing = true;
    stopKeepalive();
    clearInterval(heartbeat);
    clearInterval(roomClock);
    clearInterval(queueClock);
    closingPromise = new Promise<void>((done) => {
      for (const ws of wss.clients) {
        if (graceful) ws.close(1001, 'server shutting down');
        else ws.terminate();
      }
      http.close();
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        if (typeof http.closeAllConnections === 'function') http.closeAllConnections();
        byToken.clear();
        byPlayer.clear();
        queue.length = 0;
        rooms.clear();
        connectionsByIp.clear();
        done();
      };
      wss.close(finish);
      const force = setTimeout(() => {
        for (const ws of wss.clients) ws.terminate();
        finish();
      }, graceful ? shutdownGraceMs : 250);
      force.unref();
    });
    return closingPromise;
  };

  return new Promise((resolvePort) => {
    http.listen(port, '0.0.0.0', () => {
      const address = http.address() as AddressInfo;
      console.log(
        `Neon Sandbox server on :${address.port} (ws /ws, protocol v${PROTOCOL_VERSION}, build ${RELEASE})`,
      );
      // The supervisor loads .relay.env into its own environment before spawning
      // this process, so the credentials are already here when it is hosting.
      stopKeepalive = startKeepalive();
      resolvePort({
        port: address.port,
        close: () => stop(false),
        shutdown: (reason: string) => {
          if (!closingPromise) console.log(`[server] shutting down (${reason})`);
          return stop(true);
        },
      });
    });
  });
}

const entry = process.argv[1] ? resolve(process.argv[1]) : '';
if (entry === fileURLToPath(import.meta.url)) {
  startServer()
    .then((handle) => {
      const stopOnSignal = (signal: string): void => {
        void handle.shutdown(signal).then(() => {
          console.log('[server] stopped');
          process.exit(0);
        });
      };
      process.once('SIGTERM', () => stopOnSignal('SIGTERM'));
      process.once('SIGINT', () => stopOnSignal('SIGINT'));
    })
    .catch((error: unknown) => {
      console.error(error);
      process.exitCode = 1;
    });
}
