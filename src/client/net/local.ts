import type { Arena } from '../../shared/arena';
import type { BotDifficulty } from '../../shared/bots';
import { Match, TICK_RATE } from '../../shared/match';
import type { InputFrame, PlayerState, SimEvent, Snapshot } from '../../shared/types';
import { bracketSnapshots, interpolatePlayer } from './interpolation';
import type { MatchResult, Transport } from './transport';

export interface LocalTransportOptions {
  id: string;
  name: string;
  team: number;
  bots: Array<{ id: string; name: string; team: number }>;
  /** Tier every bot in this practice match plays at. */
  difficulty?: BotDifficulty;
  /** The armoury's four-slot pick; the starting loadout when omitted. */
  loadout?: string[];
  /** The equipped shop skin, painted on the local body. */
  styleId?: string;
  /** Practice restarts a lost round quickly instead of waiting the full 6 s. */
  intermissionSeconds?: number;
  /**
   * Open in the shared lobby warmup instead of a duel: one body, no round, no
   * bots. This is the offline lobby, for a page that reached no server.
   */
  warmup?: boolean;
  onOver?(result: MatchResult): void;
}

/**
 * Milestone-1 practice mode: the authoritative Match runs in this tab, stepped
 * at a fixed 30 Hz from the same input frames the online transport sends. It
 * exposes exactly the same surface as `SocketTransport`.
 */
export class LocalTransport implements Transport {
  readonly localId: string;
  readonly mode = 'practice' as const;
  readonly inWarmup: boolean;

  private readonly match: Match;
  private readonly onOver?: (result: MatchResult) => void;
  private accumulator = 0;
  private snapshots: Snapshot[] = [];
  private finished = false;

  constructor(arena: Arena, options: LocalTransportOptions) {
    this.match = new Match(arena, 0x5a4db0, options.intermissionSeconds);
    this.localId = options.id;
    this.onOver = options.onOver;
    this.inWarmup = options.warmup === true;
    this.match.addPlayer({
      id: options.id,
      name: options.name,
      team: options.team,
      loadout: options.loadout,
      styleId: options.styleId,
    });
    for (const bot of options.bots) {
      this.match.addPlayer({
        id: bot.id,
        name: bot.name,
        team: bot.team,
        isBot: true,
        difficulty: options.difficulty,
      });
    }
    // Practice opens the same way a duel does, on the count-in; the offline
    // lobby opens as the warmup, where nothing can be damaged or won.
    if (this.inWarmup) this.match.beginWarmup();
    else this.match.beginCountdown();
    this.match.drainEvents();
    this.snapshots.push(this.match.snapshot());
  }

  get simTime(): number {
    return this.match.now;
  }

  getPlayer(id: string): PlayerState | undefined {
    return this.match.getPlayer(id);
  }

  releaseInput(): void {
    // Practice is paused with the pointer lock, so there is nothing to neutralise.
  }

  setLoadout(loadout: string[]): void {
    this.match.setLoadout(this.localId, loadout);
  }

  setPose(pose: string): void {
    this.match.setPose(this.localId, pose);
  }

  dispose(): void {
    // Nothing to release: the match belongs to this tab.
  }

  eventLog(): SimEvent[] {
    return this.match.drainEvents();
  }

  latest(): Snapshot {
    return this.snapshots[this.snapshots.length - 1] ?? this.match.snapshot();
  }

  /**
   * Advance the authority by real time. The input provider is invoked once per
   * tick (never per animation frame) so key edges are never dropped.
   */
  advance(seconds: number, provideInput: () => InputFrame): void {
    const step = 1 / TICK_RATE;
    this.accumulator = Math.min(this.accumulator + seconds, 0.25);
    let ticks = 0;
    while (this.accumulator >= step && ticks < 6) {
      this.accumulator -= step;
      this.match.setInput(this.localId, provideInput());
      this.match.tick(step);
      this.snapshots.push(this.match.snapshot());
      ticks++;
    }
    while (this.snapshots.length > 32) this.snapshots.shift();

    if (this.match.phase === 'over' && !this.finished) {
      this.finished = true;
      const [red, cyan] = this.match.roundWins;
      // Practice only ever ends on rounds: the bots never drop out.
      this.onOver?.({ winner: red === cyan ? -1 : red > cyan ? 0 : 1, rounds: [red, cyan], reason: 'rounds' });
    }
  }

  /**
   * Remote players are rendered between the two snapshots bracketing
   * (now - delay); the local player is drawn from the newest authoritative
   * state so the camera never lags behind the mouse.
   */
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
}
