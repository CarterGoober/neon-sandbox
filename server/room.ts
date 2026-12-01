import type { Arena } from '../src/shared/arena';
import { Match, TICK_RATE } from '../src/shared/match';
import type { InputFrame, SimEvent } from '../src/shared/types';
import {
  RECONNECT_GRACE_MS,
  SNAPSHOT_HZ,
  type MatchInfo,
  type ServerMessage,
} from '../src/shared/protocol';

/** Everything the room needs from a connected player; the server adapts a socket to this. */
export interface RoomPeer {
  readonly playerId: string;
  readonly name: string;
  send(message: ServerMessage): void;
}

/** A neutral frame used when someone drops, so a held trigger cannot keep firing. */
function idleFrame(yaw: number, pitch: number): InputFrame {
  return {
    seq: 0,
    forward: 0,
    right: 0,
    yaw,
    pitch,
    sprint: false,
    jump: false,
    slide: false,
    fire: false,
    reload: false,
    slot: null,
  };
}

/**
 * One authoritative 1v1 match. The room owns the only `Match` instance for the
 * duel: it steps the shared simulation at a fixed 30 Hz from validated inputs,
 * replicates snapshots at 20 Hz, and decides the result. Clients never send
 * positions, damage or hits - only input frames.
 */
export class Room {
  readonly id: string;
  readonly match: Match;

  private peers = new Map<string, RoomPeer>();
  private inputs = new Map<string, InputFrame>();
  private acks = new Map<string, number>();
  /** Sim time at which a player stopped responding, per player id. */
  private absentAt = new Map<string, number>();
  private outbox: SimEvent[] = [];
  private snapshotClock = 0;
  private accumulator = 0;
  private ended = false;

  constructor(
    id: string,
    arena: Arena,
    seed: number,
    private onClose: (room: Room) => void,
  ) {
    this.id = id;
    this.match = new Match(arena, seed);
  }

  get isEnded(): boolean {
    return this.ended;
  }

  playerIds(): string[] {
    return this.match.players.map((p) => p.id);
  }

  /** Adds a player to the match. Both players are joined before start(). */
  join(peer: RoomPeer, team: number): void {
    this.peers.set(peer.playerId, peer);
    this.match.addPlayer({ id: peer.playerId, name: peer.name, team });
    this.outbox.push(...this.match.drainEvents());
  }

  /** Sends the match roster to everyone and the first snapshot. */
  start(): void {
    for (const peer of this.peers.values()) {
      peer.send({ t: 'match', info: this.infoFor(peer.playerId, false) });
    }
    this.sendSnapshot(this.match.arena.destruction.all());
  }

  /** Rebind a returning socket to its existing player. */
  connect(peer: RoomPeer): void {
    this.peers.set(peer.playerId, peer);
    this.absentAt.delete(peer.playerId);
    peer.send({ t: 'match', info: this.infoFor(peer.playerId, true) });
    // A returning client gets the battlefield as it stands, not a fresh map.
    this.sendSnapshot(this.match.arena.destruction.all());
    this.broadcast({ t: 'opponent', state: 'back' }, peer.playerId);
  }

  disconnect(playerId: string): void {
    if (this.absentAt.has(playerId)) return;
    const player = this.match.getPlayer(playerId);
    this.peers.delete(playerId);
    this.inputs.delete(playerId);
    if (player) this.match.setInput(playerId, idleFrame(player.yaw, player.pitch));
    this.absentAt.set(playerId, this.match.now);
    this.broadcast({ t: 'opponent', state: 'left' }, playerId);
  }

  /** Validated input from the owning socket. Only the newest frame per tick survives. */
  acceptInput(playerId: string, frame: InputFrame): void {
    const player = this.match.getPlayer(playerId);
    if (!player || this.ended) return;
    if (frame.seq <= (this.acks.get(playerId) ?? 0)) return;
    this.inputs.set(playerId, frame);
  }

  tick(dtSeconds: number): void {
    if (this.ended) return;
    this.accumulator = Math.min(this.accumulator + Math.max(0, dtSeconds), 0.5);
    const step = 1 / TICK_RATE;

    while (this.accumulator >= step && !this.ended) {
      this.accumulator -= step;

      for (const [id, frame] of this.inputs) {
        this.match.setInput(id, frame);
        this.acks.set(id, frame.seq);
      }
      this.inputs.clear();

      this.match.tick(step);
      const events = this.match.drainEvents();
      if (events.length > 0) this.outbox.push(...events);

      this.snapshotClock += step;
      if (this.snapshotClock + 1e-9 >= 1 / SNAPSHOT_HZ) {
        this.snapshotClock = 0;
        this.sendSnapshot();
      }

      this.expireAbsent();
      if (this.ended) return;

      if (this.match.phase === 'over') {
        const [red, cyan] = this.match.roundWins;
        this.finish('rounds', red === cyan ? -1 : red > cyan ? 0 : 1);
        return;
      }
    }
  }

  private infoFor(playerId: string, resumed: boolean): MatchInfo {
    const me = this.match.getPlayer(playerId);
    const opponent = this.match.players.find((p) => p.id !== playerId);
    return {
      roomId: this.id,
      playerId,
      team: me?.team ?? 0,
      opponent: { name: opponent?.name ?? '—' },
      resumed,
    };
  }

  private sendSnapshot(destroyed?: number[]): void {
    if (this.peers.size === 0) return;
    const base = this.match.snapshot();
    const snapshot = destroyed ? { ...base, destroyed } : base;
    const events = this.outbox;
    this.outbox = [];
    for (const peer of this.peers.values()) {
      peer.send({
        t: 'snapshot',
        snapshot,
        ack: this.acks.get(peer.playerId) ?? 0,
        events,
      });
    }
  }

  private broadcast(message: ServerMessage, skipPlayerId?: string): void {
    for (const peer of this.peers.values()) {
      if (peer.playerId === skipPlayerId) continue;
      peer.send(message);
    }
  }

  private expireAbsent(): void {
    const grace = RECONNECT_GRACE_MS / 1000;
    for (const since of this.absentAt.values()) {
      if (this.match.now - since < grace) continue;
      const survivor = [...this.peers.keys()].find((id) => !this.absentAt.has(id));
      const winner = survivor ? (this.match.getPlayer(survivor)?.team ?? -1) : -1;
      this.finish('disconnect', winner);
      return;
    }
  }

  private finish(reason: 'rounds' | 'disconnect', winner: number): void {
    if (this.ended) return;
    this.ended = true;
    const rounds: [number, number] = [this.match.roundWins[0], this.match.roundWins[1]];
    this.sendSnapshot();
    this.broadcast({ t: 'over', winner, rounds, reason });
    this.onClose(this);
  }
}
