import type { Arena } from '../../shared/arena';
import { stepMovement } from '../../shared/movement';
import { nextSeq, TICK_HZ } from '../../shared/protocol';
import { add, length, scale, sub, v3 } from '../../shared/math';
import type { InputFrame, PlayerState, SimEvent, Snapshot, Vec3 } from '../../shared/types';
import { bracketSnapshots, clonePlayerState, interpolatePlayer } from './interpolation';
import type { Link } from './link';
import type { MatchResult, Transport } from './transport';

export interface GuestOptions {
  arena: Arena;
  name: string;
  link: Link;
  onOver?(result: MatchResult): void;
  onStatus?(text: string): void;
}

/** Largest visual error that is smoothed rather than snapped away. */
const MAX_SMOOTH_ERROR = 2.5;

/**
 * Online duel, guest side.
 *
 * The guest sends input and predicts its own movement with the same
 * `stepMovement` the host uses. Snapshots carry the last guest sequence the
 * host applied, so the guest re-bases on the authoritative state and replays
 * only the frames that are still in flight. Everything else - damage, kills,
 * score - comes from the host and is never predicted.
 */
export class GuestTransport implements Transport {
  readonly mode = 'duel' as const;
  readonly localId = 'guest';
  readonly inWarmup = false;

  private readonly arena: Arena;
  private readonly link: Link;
  private readonly options: GuestOptions;

  private snapshots: Snapshot[] = [];
  private pendingEvents: SimEvent[] = [];
  private pending: InputFrame[] = [];
  private predicted: PlayerState | null = null;
  private correction: Vec3 = v3();
  private ack = 0;
  private clock = 0;
  private accumulator = 0;
  private lastSeq = 0;
  private finished = false;

  constructor(options: GuestOptions) {
    this.arena = options.arena;
    this.link = options.link;
    this.options = options;

    this.link.onMessage = (message) => {
      if (message.t === 'snapshot' && message.snapshot) {
        this.ingest(message.snapshot, message.ack ?? 0, message.events ?? []);
        return;
      }
      if (message.t === 'start') {
        this.options.onStatus?.(`CONNECTED · VS ${message.opponent}`);
        return;
      }
      if (message.t === 'over') {
        this.finished = true;
        this.options.onOver?.({ winner: message.winner, rounds: message.rounds, reason: message.reason });
        return;
      }
      if (message.t === 'bye') this.loseConnection();
    };
    this.link.onClose = () => this.loseConnection();
    this.link.send({ t: 'hello', name: options.name.slice(0, 12) });
    options.onStatus?.('WAITING FOR HOST');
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

  renderStates(delay = 0.1): PlayerState[] {
    const latest = this.latest();
    if (latest.players.length === 0) return [];
    const bracket = bracketSnapshots(this.snapshots, latest.time - delay);
    if (!bracket) return latest.players;
    const { older, newer, t } = bracket;

    return latest.players.map((current) => {
      if (current.id === this.localId && this.predicted) {
        return { ...this.predicted, pos: add(this.predicted.pos, this.correction) };
      }
      const a = older.players.find((p) => p.id === current.id);
      const b = newer.players.find((p) => p.id === current.id);
      return a && b ? interpolatePlayer(a, b, t) : current;
    });
  }

  advance(dt: number, sample: () => InputFrame): void {
    if (this.predicted) {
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
        this.link.send({ t: 'input', frame });
      }
    }

    this.correction = scale(this.correction, Math.exp(-dt * 13));
    if (length(this.correction) < 0.002) this.correction = v3();
  }

  setLoadout(loadout: string[]): void {
    this.link.send({ t: 'loadout', loadout });
  }

  setPose(pose: string): void {
    this.link.send({ t: 'pose', pose });
  }

  releaseInput(): void {
    if (!this.predicted) return;
    this.accumulator = 0;
    const seq = nextSeq(0, this.lastSeq, this.ack);
    this.lastSeq = seq;
    this.link.send({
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

  dispose(): void {
    if (this.finished) return;
    this.finished = true;
    this.link.send({ t: 'bye' });
    this.link.close();
  }

  private loseConnection(): void {
    if (this.finished) return;
    this.finished = true;
    const [red, cyan] = this.latest().roundWins;
    // The board stands, but nobody won this one: `reason` keeps it off the ladder.
    this.options.onOver?.({
      winner: red === cyan ? -1 : red > cyan ? 0 : 1,
      rounds: [red, cyan],
      reason: 'disconnect',
    });
    this.options.onStatus?.('OPPONENT LEFT');
  }

  private ingest(snapshot: Snapshot, ack: number, events: SimEvent[]): void {
    // The host's first snapshot carries the battlefield it has already damaged.
    if (snapshot.destroyed) this.arena.destruction.load(snapshot.destroyed);
    this.snapshots.push(snapshot);
    if (this.snapshots.length > 40) this.snapshots.shift();
    if (events.length > 0) this.pendingEvents.push(...events);
    this.ack = Math.max(this.ack, ack);

    const authoritative = snapshot.players.find((p) => p.id === this.localId);
    if (!authoritative) {
      this.predicted = null;
      return;
    }
    this.reconcile(authoritative, snapshot.time);
    if (snapshot.phase === 'over') {
      this.finished = true;
      const [red, cyan] = snapshot.roundWins;
      // A snapshot only reaches 'over' by playing the rounds out.
      this.options.onOver?.({
        winner: red === cyan ? -1 : red > cyan ? 0 : 1,
        rounds: [red, cyan],
        reason: 'rounds',
      });
    }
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
        const len = length(offset);
        this.correction = len > MAX_SMOOTH_ERROR ? scale(offset, MAX_SMOOTH_ERROR / len) : offset;
      }
    } else {
      this.correction = v3();
    }

    this.predicted = next;
  }
}
