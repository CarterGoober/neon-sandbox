import type { Arena } from '../../shared/arena';
import { stepMovement } from '../../shared/movement';
import { add, length, scale, sub, v3 } from '../../shared/math';
import {
  PROTOCOL_VERSION,
  TICK_HZ,
  nextSeq,
  type ClientMessage,
  type LobbyPlayer,
  type MatchFormat,
  type MatchInfo,
  type ServerMessage,
} from '../../shared/protocol';
import type { InputFrame, PlayerState, SimEvent, Snapshot, Vec3 } from '../../shared/types';
import { bracketSnapshots, clonePlayerState, interpolatePlayer } from './interpolation';
import type { MatchResult, Transport } from './transport';

export interface DuelEvents {
  onStatus?(text: string): void;
  onWelcome?(token: string): void;
  onQueue?(waitedMs: number): void;
  onLobby?(players: LobbyPlayer[]): void;
  onMatch?(info: MatchInfo): void;
  onOver?(result: MatchResult): void;
  onOpponent?(state: 'left' | 'back', name: string): void;
  onError?(message: string): void;
}

export interface SocketTransportOptions {
  arena: Arena;
  name: string;
  /** Equipped skin id; sent with hello so the first lobby body already has it. */
  styleId?: string;
  token: string | null;
  /** True for a load-time dial whose only job is to find a duel to resume. */
  resume?: boolean;
  events: DuelEvents;
}

/** Largest visual error we are willing to smooth; anything bigger snaps. */
const MAX_SMOOTH_ERROR = 2.5;

/**
 * Authoritative online transport.
 *
 * Input frames are sent at the simulation rate and the local player is predicted
 * by running the *same* `stepMovement` the server runs. Snapshots carry the last
 * input sequence the server applied, so the client re-bases on the authoritative
 * state and replays only the unacknowledged frames. A decaying offset smooths
 * the remaining error instead of teleporting the camera.
 *
 * Damage, kills, respawns and scores are never predicted: they only ever come
 * from the server, so a tampered client cannot invent a hit.
 */
export class SocketTransport implements Transport {
  readonly mode = 'duel' as const;
  localId = '';
  /** True while the server's lobby warmup owns us: a body, not a duel. */
  inWarmup = false;
  /** Equipped pose, re-sent when a socket or a duel appears. */
  private pose = 'ready';
  /** Equipped skin; kept here so it can be re-sent with hello. */
  private styleId: string;
  /** Roster id from the welcome, known before a match gives us a player id. */
  selfId = '';
  /**
   * Set once the server answers with another protocol version. Its messages are
   * then not safe to interpret, so nothing else is sent - queueing would only
   * earn ticks that repaint the mismatch error as an ordinary search.
   */
  incompatible = false;

  private readonly arena: Arena;
  private ws: WebSocket | null = null;
  private token: string | null;
  private name: string;
  /** Format sent with every queue (and re-sent after a reconnect). */
  private format: MatchFormat = '1v1';
  private readonly events: DuelEvents;
  /** Set when the page asks to queue; flushed once the socket is greeted. */
  private wantQueue = false;
  /** Readiness intent, flushed with the queue after a reconnect drops it. */
  private wantReady = false;
  /** Cleared by the first welcome: the load-time dial has done its job. */
  private resuming: boolean;

  private snapshots: Snapshot[] = [];
  private pendingEvents: SimEvent[] = [];
  private pending: InputFrame[] = [];
  private predicted: PlayerState | null = null;
  private correction: Vec3 = v3();
  private ack = 0;
  private clock = 0;
  private accumulator = 0;
  /** Highest input sequence handed to the server, so every frame is newer. */
  private lastSeq = 0;
  private retryTimer: number | null = null;
  private disposed = false;

  constructor(options: SocketTransportOptions) {
    this.arena = options.arena;
    this.name = options.name;
    this.styleId = options.styleId ?? 'standard';
    this.token = options.token;
    this.resuming = options.resume === true;
    this.events = options.events;
    this.connect();
  }

  get simTime(): number {
    return this.predicted ? this.clock : this.latest().time;
  }

  latest(): Snapshot {
    return (
      this.snapshots[this.snapshots.length - 1] ?? {
        time: 0,
        tick: 0,
        players: [],
        projectiles: [],
        score: [0, 0],
        round: 1,
        roundWins: [0, 0],
        phase: 'live',
        phaseEndsAt: 0,
      }
    );
  }

  getPlayer(id: string): PlayerState | undefined {
    return this.latest().players.find((p) => p.id === id);
  }

  eventLog(): SimEvent[] {
    const out = this.pendingEvents;
    this.pendingEvents = [];
    return out;
  }

  renderStates(delay = 0.08): PlayerState[] {
    const latest = this.latest();
    if (latest.players.length === 0) return [];
    const bracket = bracketSnapshots(this.snapshots, latest.time - delay);
    if (!bracket) return [];
    const { older, newer, t } = bracket;

    const states: PlayerState[] = [];
    for (const current of latest.players) {
      if (current.id === this.localId && this.predicted) {
        states.push({ ...this.predicted, pos: add(this.predicted.pos, this.correction) });
        continue;
      }
      const a = older.players.find((p) => p.id === current.id);
      const b = newer.players.find((p) => p.id === current.id);
      states.push(a && b ? interpolatePlayer(a, b, t) : current);
    }
    return states;
  }

  advance(dt: number, sample: () => InputFrame): void {
    const online = this.ws !== null && this.ws.readyState === WebSocket.OPEN;

    if (this.predicted && online) {
      this.accumulator = Math.min(this.accumulator + dt, 0.2);
      const step = 1 / TICK_HZ;
      let guard = 0;
      while (this.accumulator >= step && guard < 5) {
        guard++;
        this.accumulator -= step;
        const frame = sample();
        frame.seq = nextSeq(frame.seq, this.lastSeq, this.ack);
        this.lastSeq = frame.seq;
        this.clock += step;
        this.pending.push(frame);
        if (this.pending.length > 90) this.pending.shift();
        stepMovement(this.predicted, frame, this.arena, step, this.clock);
        this.send({ t: 'input', frame });
      }
    }

    // Decay the reconciliation offset so corrections are invisible.
    const decay = Math.exp(-dt * 13);
    this.correction = scale(this.correction, decay);
    if (length(this.correction) < 0.002) this.correction = v3();
  }

  setLoadout(loadout: string[]): void {
    this.send({ t: 'loadout', loadout });
  }

  /**
   * Kept here, not just sent: the pose has to reach a socket that is not open
   * yet, and the duel player the server creates when a room starts.
   */
  setPose(pose: string): void {
    this.pose = pose;
    this.send({ t: 'pose', pose });
  }

  /** Rename in the lobby: the roster and the shared body both follow. */
  setName(name: string): void {
    this.name = name;
    this.send({ t: 'name', name });
  }

  /** Equip a shop skin; the server keeps it for the next duel body too. */
  setSkin(styleId: string): void {
    this.styleId = styleId;
    this.send({ t: 'skin', styleId });
  }

  /**
   * Pointer lock was lost (Esc, alt-tab). The server keeps the last input it
   * received, so without this the player would keep walking and firing. One
   * neutral frame clears movement, sprint and the trigger.
   */
  releaseInput(): void {
    if (!this.predicted) return;
    this.accumulator = 0;
    const seq = nextSeq(0, this.lastSeq, this.ack);
    this.lastSeq = seq;
    this.send({
      t: 'input',
      frame: {
        seq,
        forward: 0,
        right: 0,
        yaw: this.predicted.yaw,
        pitch: this.predicted.pitch,
        sprint: false,
        jump: false,
        slide: false,
        fire: false,
        aim: false,
        reload: false,
        slot: null,
      },
    });
  }

  /**
   * Ask to be matched. The page keeps one socket open from load so a refresh can
   * resume, so queueing reuses it instead of opening a second connection.
   */
  queue(name?: string, format?: MatchFormat): void {
    if (this.incompatible) {
      this.events.onError?.('Server protocol mismatch - reload the page.');
      return;
    }
    if (name) this.name = name;
    if (format) this.format = format;
    this.wantQueue = true;
    // A fresh search starts unready: readiness is a separate, deliberate choice.
    this.wantReady = false;
    if (!this.connected) {
      // A cancelled search can leave the socket down, so dial again - but only
      // when there is no socket at all. A socket that is still connecting, or a
      // retry already on the clock, owns the next attempt: starting a second
      // one here would orphan the first and leave two open connections. The
      // welcome handler flushes the queue request once it is greeted.
      if (this.ws === null && this.retryTimer === null) this.connect();
      return;
    }
    this.send({ t: 'queue', name: this.name, format: this.format });
  }

  /** Opt in to (or out of) being paired. The server drops readiness on any re-queue. */
  setReady(ready: boolean): void {
    this.wantReady = ready;
    this.send({ t: 'ready', ready });
  }

  private get connected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  /**
   * True while the connection serves a purpose: a queued search, a load-time
   * resume attempt, or a duel already under way. An idle lobby socket is not
   * wanted, so it is allowed to stay down instead of reconnecting forever.
   */
  private get wanted(): boolean {
    return this.wantQueue || this.resuming || this.localId !== '';
  }

  /**
   * Leave matchmaking without closing a live socket: the session, and the token
   * a refresh would use to resume, stay put - the player is just done waiting.
   * With no live socket there is nothing to keep, so any pending retry is
   * dropped and the chip reports what is actually true: offline.
   */
  cancelQueue(): void {
    this.wantQueue = false;
    this.wantReady = false;
    this.send({ t: 'leave' });
    if (this.wanted) return; // A duel still owns this socket.
    if (this.retryTimer !== null) {
      window.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    // A socket that is still connecting is kept: it reports itself when it opens.
    if (this.ws === null) this.events.onStatus?.('OFFLINE');
  }

  dispose(): void {
    this.disposed = true;
    if (this.retryTimer !== null) window.clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.ws?.close();
    this.ws = null;
  }

  private connect(): void {
    if (this.disposed || this.ws !== null) return;
    // A split deployment (static client, match server elsewhere) sets this to
    // the server's public origin; an empty tag keeps the usual same-origin
    // socket. The origin can be http(s) or ws(s); /ws is appended once.
    const configured = document.querySelector<HTMLMetaElement>('meta[name="game-server"]')?.content?.trim();
    let url: string;
    if (configured) {
      const base = configured.replace(/^http/, 'ws').replace(/\/+$/, '');
      url = base.endsWith('/ws') ? base : `${base}/ws`;
    } else {
      const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      url = `${protocol}//${location.host}/ws`;
    }
    const socket = new WebSocket(url);
    this.ws = socket;

    socket.addEventListener('open', () => {
      if (this.ws !== socket) return;
      this.events.onStatus?.('ONLINE');
      this.send({
        t: 'hello',
        name: this.name,
        styleId: this.styleId,
        ...(this.token ? { token: this.token } : {}),
      });
    });

    socket.addEventListener('message', (event) => {
      let message: ServerMessage;
      try {
        message = JSON.parse(String(event.data)) as ServerMessage;
      } catch {
        return;
      }
      if (this.ws === socket) this.handle(message);
    });

    socket.addEventListener('close', () => {
      if (this.ws !== socket) return;
      this.ws = null;
      // Nobody is stepping the lobby body any more; stop predicting it.
      if (this.inWarmup) {
        this.inWarmup = false;
        this.localId = '';
        this.resetSession();
      }
      if (this.disposed) return;
      if (!this.wanted) {
        // Idle in the lobby: nobody is waiting on this socket, so do not
        // announce a reconnect - and do not fight another tab over the session.
        this.events.onStatus?.('OFFLINE');
        return;
      }
      this.events.onStatus?.('CONNECTION LOST · RECONNECTING');
      this.scheduleReconnect();
    });

    socket.addEventListener('error', () => {
      // The close event that follows drives the reconnect.
    });
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.retryTimer !== null) return;
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, 1200);
  }

  private send(message: ClientMessage): void {
    const socket = this.ws;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify(message));
  }

  private handle(message: ServerMessage): void {
    switch (message.t) {
      case 'welcome':
        this.token = message.token;
        this.selfId = message.id;
        // The lobby body and any duel it starts should be posed from the start.
        this.send({ t: 'pose', pose: this.pose });
        this.resuming = false;
        this.events.onWelcome?.(message.token);
        if (message.version !== PROTOCOL_VERSION) {
          this.incompatible = true;
          this.events.onError?.('Server protocol mismatch - reload the page.');
          return;
        }
        // A reload only observes here: it resumes a live duel, or waits for the
        // player to ask for one. Never queue without being asked.
        if (this.wantQueue) {
          this.send({ t: 'queue', name: this.name, format: this.format });
          if (this.wantReady) this.send({ t: 'ready', ready: true });
        }
        return;
      case 'queue':
        this.events.onQueue?.(message.waitedMs);
        return;
      case 'lobby':
        this.events.onLobby?.(message.players);
        return;
      case 'warmup':
        // The lobby world owns us: predict from its snapshots and send input
        // frames, exactly as in a duel, until a match message takes over.
        this.inWarmup = true;
        this.localId = message.playerId;
        this.lastSeq = 0;
        this.resetSession();
        return;
      case 'match':
        this.inWarmup = false;
        this.localId = message.info.playerId;
        this.wantQueue = false;
        this.resetSession();
        this.send({ t: 'pose', pose: this.pose });
        this.events.onMatch?.(message.info);
        return;
      case 'snapshot':
      case 'warmupSnapshot':
        this.ingest(message);
        return;
      case 'opponent':
        this.events.onOpponent?.(message.state, message.name);
        return;
      case 'over':
        this.events.onOver?.({
          winner: message.winner,
          rounds: message.rounds,
          reason: message.reason,
        });
        return;
      case 'error':
        this.events.onError?.(message.message);
        return;
      default:
        return;
    }
  }

  /** A new world owns the local player: drop everything the last one taught us. */
  private resetSession(): void {
    this.predicted = null;
    this.snapshots = [];
    this.pending = [];
    this.pendingEvents = [];
    this.correction = v3();
    this.ack = 0;
  }

  private ingest(message: { snapshot: Snapshot; ack: number; events?: SimEvent[] }): void {
    const snapshot = message.snapshot;
    // First snapshot after joining or reconnecting: adopt the battlefield.
    if (snapshot.destroyed) this.arena.destruction.load(snapshot.destroyed);
    this.snapshots.push(snapshot);
    if (this.snapshots.length > 40) this.snapshots.shift();
    if (message.events && message.events.length > 0) this.pendingEvents.push(...message.events);
    this.ack = Math.max(this.ack, message.ack);

    const authoritative = snapshot.players.find((p) => p.id === this.localId);
    if (!authoritative) {
      this.predicted = null;
      return;
    }
    this.reconcile(authoritative, snapshot.time);
  }

  private reconcile(authoritative: PlayerState, serverTime: number): void {
    this.pending = this.pending.filter((frame) => frame.seq > this.ack);

    const next = clonePlayerState(authoritative);
    const step = 1 / TICK_HZ;
    let time = serverTime;
    for (const frame of this.pending) {
      time += step;
      stepMovement(next, frame, this.arena, step, time);
    }
    this.clock = time;

    const previous = this.predicted;
    if (previous && previous.alive && next.alive) {
      const error = Math.hypot(
        previous.pos.x - next.pos.x,
        previous.pos.y - next.pos.y,
        previous.pos.z - next.pos.z,
      );
      if (error > MAX_SMOOTH_ERROR) {
        this.correction = v3();
      } else {
        const offset = add(sub(previous.pos, next.pos), this.correction);
        const lengthOfError = length(offset);
        this.correction = lengthOfError > MAX_SMOOTH_ERROR ? scale(offset, MAX_SMOOTH_ERROR / lengthOfError) : offset;
      }
    } else {
      this.correction = v3();
    }

    this.predicted = next;
  }
}
