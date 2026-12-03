import type { Arena } from '../src/shared/arena';
import { Match, TICK_RATE } from '../src/shared/match';
import { SNAPSHOT_HZ, type ServerMessage } from '../src/shared/protocol';
import type { InputFrame } from '../src/shared/types';

/** Everything the warmup needs from a connected player. */
export interface WarmupPeer {
  readonly playerId: string;
  readonly name: string;
  /** Equipped lobby pose, carried in from the session. */
  pose: string;
  /** Equipped skin id, carried in from the session. */
  styleId?: string;
  send(message: ServerMessage): void;
}

/** Most bodies the shared lobby simulates at once; the roster is capped to match. */
const MAX_WALKERS = 64;

/**
 * The pre-match world: one shared `Match` in its warmup phase, so the lobby is
 * a place everyone stands in instead of a private diorama. `Match.tick` gates
 * weapons and round rules on that phase, so this carries movement and pose only.
 */
export class Warmup {
  readonly match: Match;
  private readonly peers = new Map<string, WarmupPeer>();
  private readonly inputs = new Map<string, InputFrame>();
  private readonly acks = new Map<string, number>();
  private accumulator = 0;
  private snapshotClock = 0;

  constructor(arena: Arena, seed: number) {
    this.match = new Match(arena, seed);
    this.match.beginWarmup();
  }

  get size(): number {
    return this.peers.size;
  }

  /**
   * Joins a session and puts it on a spawn pad in arrival order, so the lobby
   * starts spread out instead of every body on the same spot. Answers with the
   * warmup id and one snapshot immediately; nothing waits for the next tick.
   */
  add(peer: WarmupPeer): void {
    if (this.peers.has(peer.playerId)) {
      // A resumed session replaces its socket: the body is already standing
      // there, so carry the fresh name, pose and skin onto it instead of leaving
      // the old ones behind. The new socket also needs the warmup message, or it
      // never learns which body is its own.
      this.peers.set(peer.playerId, peer);
      this.match.setName(peer.playerId, peer.name);
      this.match.setPose(peer.playerId, peer.pose);
      this.match.setStyle(peer.playerId, peer.styleId ?? 'standard');
      peer.send({ t: 'warmup', playerId: peer.playerId });
      this.sendSnapshot(peer);
      return;
    }
    if (this.peers.size >= MAX_WALKERS) return;
    this.peers.set(peer.playerId, peer);
    const spawns = this.match.arena.hubSpawns;
    const spawn = spawns[(this.peers.size - 1) % spawns.length];
    const player = this.match.addPlayer({
      id: peer.playerId,
      name: peer.name,
      team: 0,
      pose: peer.pose,
      styleId: peer.styleId ?? 'standard',
    });
    if (spawn) {
      player.pos = { ...spawn.pos };
      player.yaw = spawn.yaw;
    }
    // The lobby has no match events; a respawn notice would only pile up.
    this.match.drainEvents();
    peer.send({ t: 'warmup', playerId: peer.playerId });
    this.sendSnapshot(peer);
  }

  /** A pose change reaches the shared lobby world at once, for everyone. */
  setPose(playerId: string, pose: string): void {
    this.match.setPose(playerId, pose);
  }

  /** A skin change reaches the shared lobby world at once, for everyone. */
  setStyle(playerId: string, styleId: string): void {
    this.match.setStyle(playerId, styleId);
  }

  /** A lobby rename reaches the shared body other clients read the name from. */
  setName(playerId: string, name: string): void {
    this.match.setName(playerId, name);
  }

  remove(playerId: string): void {
    if (!this.peers.delete(playerId)) return;
    this.inputs.delete(playerId);
    this.acks.delete(playerId);
    this.match.removePlayer(playerId);
  }

  /** Validated input from the owning socket; only the newest frame per tick wins. */
  acceptInput(playerId: string, frame: InputFrame): void {
    if (!this.peers.has(playerId)) return;
    if (frame.seq <= (this.acks.get(playerId) ?? 0)) return;
    this.inputs.set(playerId, frame);
  }

  tick(dtSeconds: number): void {
    if (this.peers.size === 0) return;
    this.accumulator = Math.min(this.accumulator + Math.max(0, dtSeconds), 0.5);
    const step = 1 / TICK_RATE;

    while (this.accumulator >= step) {
      this.accumulator -= step;
      for (const [id, frame] of this.inputs) {
        this.match.setInput(id, frame);
        this.acks.set(id, frame.seq);
      }
      this.inputs.clear();
      this.match.tick(step);
      this.match.drainEvents();

      this.snapshotClock += step;
      if (this.snapshotClock + 1e-9 >= 1 / SNAPSHOT_HZ) {
        this.snapshotClock = 0;
        this.sendSnapshot();
      }
    }
  }

  private sendSnapshot(only?: WarmupPeer): void {
    const snapshot = this.match.snapshot();
    const peers = only ? [only] : [...this.peers.values()];
    for (const peer of peers) {
      peer.send({ t: 'warmupSnapshot', snapshot, ack: this.acks.get(peer.playerId) ?? 0 });
    }
  }
}
