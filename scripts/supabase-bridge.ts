import { randomBytes } from 'node:crypto';
import { createClient, type RealtimeChannel } from '@supabase/supabase-js';
import WebSocket from 'ws';
import {
  RELAY_BYE,
  RELAY_HELLO,
  RELAY_IN,
  RELAY_OUT,
  RELAY_READY,
  clientTopic,
  helloTopic,
} from '../src/shared/relay';

/**
 * Relays each browser to its own WebSocket on the authoritative server that
 * stays on the host machine, using Supabase Realtime as the transport.
 *
 * The school filter only lets sockets out on port 443, so the public MQTT
 * brokers (all on 8081/8084/8884) are unreachable there. Supabase's realtime
 * endpoint is a 443 WebSocket on a host the filter passes, and its broadcast
 * channels are plain pub/sub - no relay code to deploy anywhere.
 *
 * Each page announces itself on the room's `hello` topic and then talks on its
 * own `c-<room>-<id>` topic, which only it and this bridge join. A shared topic
 * would deliver every browser's traffic to every other browser, and a free
 * project bills a broadcast once per subscriber against a 100-per-second cap.
 *
 * Joining is a handshake. A page's messages sent before this bridge has joined
 * its topic are dropped, so once the join lands the bridge answers `ready`; the
 * page only reports itself open after that, and repeats its announcement until
 * it hears back. The session id in `ready` lets a page notice a bridge restart
 * (and re-handshake) instead of talking into a server session that is gone.
 *
 * One local WebSocket per browser client, so matchmaking still sees separate
 * connections and player ids.
 */
const SUPABASE_URL = process.env.SUPABASE_URL ?? '';
const SUPABASE_KEY = process.env.SUPABASE_KEY ?? '';
const ROOM = process.env.GAME_ROOM ?? 'neon-school-9f4c2a7d';
const SERVER = process.env.GAME_SERVER ?? 'ws://127.0.0.1:8080/ws';
/**
 * How long a page may go silent before its topic is released. A connected page
 * announces every 12 s, and a background tab is throttled to about once a
 * minute, so 90 s keeps a hidden player counted while a closed tab frees its
 * room in about a minute and a half instead of five.
 */
const IDLE_MS = 90_000;

if (!SUPABASE_URL || !SUPABASE_KEY) {
  console.error('[bridge] set SUPABASE_URL and SUPABASE_KEY (project URL + anon key)');
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

interface Session {
  channel: RealtimeChannel;
  sid: string;
  socket: WebSocket | null;
  /** Inputs that arrived before the local socket finished opening. */
  queued: string[];
  lastSeen: number;
}

const sessions = new Map<string, Session>();
/** Joins in progress, so two announcements cannot make two topics. */
const joining = new Map<string, Promise<Session | null>>();

function log(message: string): void {
  console.log(`[bridge] ${message}`);
}

/**
 * RELAY_DEBUG=1 logs a sample of the traffic the relay carries - the input
 * frames the page sends and the snapshots the server sends back - so a match
 * that pairs but never lands a shot can be read rather than guessed at. Off
 * unless the file asks for it.
 */
const DEBUG = process.env.RELAY_DEBUG === '1';
let debugCount = 0;
function debugLog(kind: string, text: string): void {
  if (!DEBUG) return;
  if (++debugCount % 12 !== 0) return;
  log(`${kind} ${text.slice(0, 500)}`);
}

function handleInput(id: string, session: Session, data: string): void {
  session.lastSeen = Date.now();
  debugLog(`in ${id.slice(0, 8)}`, data);
  // The page sends its handshake as several messages in one burst, so anything
  // that lands while the local socket is still dialling has to be held, not
  // dropped: losing `queue` or `ready` would leave the player in the lobby.
  if (session.socket) {
    if (session.socket.readyState === WebSocket.OPEN) session.socket.send(data);
    else if (session.queued.length < 20) session.queued.push(data);
    return;
  }

  session.queued.push(data);
  const socket = new WebSocket(SERVER, { maxPayload: 8 * 1024 });
  session.socket = socket;
  socket.on('open', () => {
    log(`client ${id.slice(0, 8)} connected`);
    for (const pending of session.queued.splice(0)) socket.send(pending);
  });
  socket.on('message', (message) => {
    const live = sessions.get(id);
    if (!live) return;
    debugLog(`out ${id.slice(0, 8)}`, String(message));
    // Deliberately does not touch lastSeen. The server ticks this socket at 30 Hz
    // whether or not a page is behind it, so counting that as liveness kept five
    // closed pages holding a room for nineteen hours. Only the page proves the
    // page is still there; server traffic proves only that the server is.
    void live.channel
      .send({ type: 'broadcast', event: RELAY_OUT, payload: { data: String(message) } })
      .catch((error: Error) => log(`send failed: ${error.message}`));
  });
  socket.on('close', () => {
    const live = sessions.get(id);
    if (!live || live.socket !== socket) return;
    live.socket = null;
    live.queued.length = 0;
    // The server session behind this page is gone (the server restarted, or the
    // page idled out). Tell the page so it says hello again on a fresh one
    // instead of talking into a socket the server has already forgotten.
    void live.channel
      .send({ type: 'broadcast', event: RELAY_BYE, payload: {} })
      .catch(() => undefined);
  });
  socket.on('error', () => socket.terminate());
}

function answerReady(session: Session): void {
  void session.channel
    .send({ type: 'broadcast', event: RELAY_READY, payload: { sid: session.sid } })
    .catch((error: Error) => log(`ready failed: ${error.message}`));
}

async function joinSession(id: string): Promise<Session | null> {
  const channel = supabase.channel(clientTopic(ROOM, id), {
    config: { broadcast: { self: false, ack: false } },
  });
  channel.on('broadcast', { event: RELAY_IN }, ({ payload }) => {
    const session = sessions.get(id);
    const envelope = payload as { data?: string } | undefined;
    if (!session || !envelope || typeof envelope.data !== 'string') return;
    handleInput(id, session, envelope.data);
  });

  // `subscribe()` hands back the channel, not the status, so wait for the
  // callback to settle before deciding whether the topic was joined - with a
  // deadline, because a socket that never connects would leave this id holding
  // a channel and a pending join forever.
  const status = await Promise.race([
    new Promise<string>((resolve) => {
      channel.subscribe((state) => {
        if (state === 'SUBSCRIBED' || state === 'CHANNEL_ERROR' || state === 'TIMED_OUT' || state === 'CLOSED') {
          resolve(state);
        }
      });
    }),
    new Promise<string>((resolve) => setTimeout(() => resolve('TIMEOUT'), 10_000)),
  ]);
  if (status !== 'SUBSCRIBED') {
    log(`could not join the topic for ${id.slice(0, 8)} (${status})`);
    void supabase.removeChannel(channel);
    return null;
  }

  const session: Session = {
    channel,
    sid: randomBytes(4).toString('hex'),
    socket: null,
    queued: [],
    lastSeen: Date.now(),
  };
  sessions.set(id, session);
  log(`client ${id.slice(0, 8)} joined`);
  // The page has been waiting for this: it only starts the game protocol now.
  answerReady(session);
  return session;
}

/** Joins a page's private topic the first time it says hello. */
function ensureSession(id: string): Promise<Session | null> {
  const existing = sessions.get(id);
  if (existing) {
    existing.lastSeen = Date.now();
    // Re-answer every announcement, so a page whose `ready` was lost - or whose
    // bridge restarted - is told the session it is talking to.
    answerReady(existing);
    return Promise.resolve(existing);
  }
  const inFlight = joining.get(id);
  if (inFlight) return inFlight;

  const task = joinSession(id).finally(() => joining.delete(id));
  joining.set(id, task);
  return task;
}

const hello = supabase.channel(helloTopic(ROOM), {
  config: { broadcast: { self: false, ack: false } },
});

hello.on('broadcast', { event: RELAY_HELLO }, ({ payload }) => {
  const announced = payload as { id?: string; room?: string } | undefined;
  if (!announced || typeof announced.id !== 'string' || announced.room !== ROOM) return;
  void ensureSession(announced.id);
});

hello.subscribe((status) => {
  if (status === 'SUBSCRIBED') {
    log(`room ${ROOM} on ${SUPABASE_URL}, relaying to ${SERVER}`);
  } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
    log(`${status} - check the URL, the key and that the project is running`);
  }
});

// A tab that closes without saying goodbye leaves a topic behind; drop it once
// it has gone quiet. Announcements keep a hidden tab (timers still run, throttled)
// counted as alive. Checked every 10 s, so a session goes within 10 s of IDLE_MS.
setInterval(() => {
  const now = Date.now();
  for (const [id, session] of sessions) {
    if (now - session.lastSeen < IDLE_MS) continue;
    log(`client ${id.slice(0, 8)} idle, closing`);
    sessions.delete(id);
    session.socket?.terminate();
    void supabase.removeChannel(session.channel);
  }
}, 10_000);

process.once('SIGINT', () => {
  for (const session of sessions.values()) session.socket?.terminate();
  void supabase.removeChannel(hello).finally(() => process.exit(0));
});
