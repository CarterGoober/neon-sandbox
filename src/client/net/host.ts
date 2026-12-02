import type { Arena } from '../../shared/arena';
import { Match, TICK_RATE } from '../../shared/match';
import type { InputFrame, PlayerState, SimEvent, Snapshot } from '../../shared/types';
import { bracketSnapshots, interpolatePlayer } from './interpolation';
import { sanitiseFrame, type Link } from './link';
import type { MatchResult, Transport } from './transport';

export interface HostOptions {
  arena: Arena;
  name: string;
  opponent: string;
  link: Link;
  onOver?(result: MatchResult): void;
  onStatus?(text: string): void;
}

/** How often the authority ships a snapshot; the guest interpolates between. */
const SEND_HZ = 15;

/**
 * Online duel, hosted by one of the two browsers.
 *
 * The host runs the same authoritative `Match` the Node server runs, applies
 * the guest's input frames exactly as it applies its own, and streams snapshots
 * back. Damage, kills, respawns and score exist only here, so the guest cannot
 * invent a hit; the guest also cannot move faster than the shared physics
 * allows, because the host is the one stepping it.
 */
export class HostTransport implements Transport {
  readonly mode = 'duel' as const;
  readonly localId = 'host';
  readonly inWarmup = false;

  private readonly match: Match;
  private readonly link: Link;
  private readonly options: HostOptions;
  private accumulator = 0;
  private snapshots: Snapshot[] = [];
  private pendingEvents: SimEvent[] = [];
  private guestInput: InputFrame | null = null;
  private guestFresh = false;
  private lastGuestSeq = 0;
  private nextSendAt = 0;
  private finished = false;
  /** The guest has no world of its own, so its first snapshot carries it. */
  private sentDestruction = false;

  constructor(options: HostOptions) {
    this.options = options;
    this.link = options.link;
    this.match = new Match(options.arena, 0x9e3779b9);
    this.match.addPlayer({ id: this.localId, name: options.name, team: 0 });
    this.match.addPlayer({ id: 'guest', name: options.opponent, team: 1 });
    // A hosted duel opens on the same count-in as a server room.
    this.match.beginCountdown();
    this.match.drainEvents();
    this.snapshots.push(this.match.snapshot());

    this.link.onMessage = (message) => {
      if (message.t === 'hello' && typeof message.name === 'string') {
        const guest = this.match.getPlayer('guest');
        const name = message.name.trim().slice(0, 12);
        if (guest && name) guest.name = name;
        return;
      }
      if (message.t === 'input' && message.frame) {
        this.guestInput = sanitiseFrame(message.frame);
        this.guestFresh = true;
        this.lastGuestSeq = Math.max(this.lastGuestSeq, this.guestInput.seq);
        return;
      }
      if (message.t === 'loadout' && Array.isArray(message.loadout)) {
        this.match.setLoadout('guest', message.loadout);
        return;
      }
      if (message.t === 'pose' && typeof message.pose === 'string') {
        this.match.setPose('guest', message.pose);
        return;
      }
      if (message.t === 'bye') this.end('disconnect');
    };
    this.link.onClose = () => this.end('disconnect');
    this.link.send({ t: 'start', opponent: options.name });
    options.onStatus?.('OPPONENT CONNECTED');
  }

  get simTime(): number {
    return this.match.now;
  }

  latest(): Snapshot {
    return this.snapshots[this.snapshots.length - 1] ?? this.match.snapshot();
  }

  getPlayer(id: string): PlayerState | undefined {
    return this.match.getPlayer(id);
  }

  eventLog(): SimEvent[] {
    const out = this.pendingEvents;
    this.pendingEvents = [];
    return out;
  }

  renderStates(delay = 0.07): PlayerState[] {
    const latest = this.latest();
    const bracket = bracketSnapshots(this.snapshots, latest.time - delay);
    if (!bracket) return latest.players;
    const { older, newer, t } = bracket;
    return latest.players.map((current) => {
      if (current.id === this.localId) return current;
      const a = older.players.find((p) => p.id === current.id);
      const b = newer.players.find((p) => p.id === current.id);
      if (!a || !b) return current;
      return interpolatePlayer(a, b, t);
    });
  }

  advance(seconds: number, provideInput: () => InputFrame): void {
    if (this.finished) return;
    const step = 1 / TICK_RATE;
    this.accumulator = Math.min(this.accumulator + seconds, 0.25);
    let ticks = 0;
    while (this.accumulator >= step && ticks < 6) {
      this.accumulator -= step;
      this.match.setInput(this.localId, provideInput());
      // One input message per guest frame: re-applying a stale frame every tick
      // would refresh its timestamp and let a dead connection keep walking.
      if (this.guestInput && this.guestFresh) {
        this.match.setInput('guest', this.guestInput);
        this.guestFresh = false;
      }
      this.match.tick(step);
      this.snapshots.push(this.match.snapshot());
      this.pendingEvents.push(...this.match.drainEvents());
      ticks++;
    }
    while (this.snapshots.length > 32) this.snapshots.shift();

    if (this.match.now >= this.nextSendAt) {
      this.nextSendAt = this.match.now + 1 / SEND_HZ;
      const events = this.pendingEvents;
      this.pendingEvents = [];
      const base = this.snapshots[this.snapshots.length - 1] ?? this.match.snapshot();
      const snapshot = this.sentDestruction
        ? base
        : { ...base, destroyed: this.match.arena.destruction.all() };
      this.sentDestruction = true;
      this.link.send({ t: 'snapshot', snapshot, ack: this.lastGuestSeq, events });
    }

    if (this.match.phase === 'over') this.end('rounds');
  }

  releaseInput(): void {
    // Pausing only stops this tab's loop; the match itself keeps its clock.
  }

  setLoadout(loadout: string[]): void {
    this.match.setLoadout(this.localId, loadout);
  }

  setPose(pose: string): void {
    this.match.setPose(this.localId, pose);
  }

  dispose(): void {
    if (this.finished) return;
    this.finished = true;
    this.link.send({ t: 'bye' });
    this.link.close();
  }

  private end(reason: 'rounds' | 'disconnect'): void {
    if (this.finished) return;
    this.finished = true;
    const rounds: [number, number] = [this.match.roundWins[0], this.match.roundWins[1]];
    const winner =
      reason === 'disconnect'
        ? (this.match.getPlayer(this.localId)?.team ?? 0)
        : rounds[0] === rounds[1]
          ? -1
          : rounds[0] > rounds[1]
            ? 0
            : 1;
    this.link.send({ t: 'over', winner, rounds, reason });
    this.options.onOver?.({ winner, rounds, reason });
  }
}
