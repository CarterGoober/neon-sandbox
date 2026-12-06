import type { Arena } from '../src/shared/arena';
import { LAG_COMP_MS, Match, TICK_RATE } from '../src/shared/match';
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
  /** Equipped lobby pose; a cosmetic field carried into the duel. */
  pose: string;
  /** Equipped skin id from the shop catalogue; carried into the duel too. */
  styleId?: string;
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
    aim: false,
    reload: false,
    slot: null,
  };
}

/**
 * One authoritative match, two a side at most. The room owns the only `Match`
 * instance for the duel: it steps the shared simulation at a fixed 30 Hz from
 * validated inputs, replicates snapshots at 20 Hz, and decides the result.
 * Clients never send positions, damage or hits - only input frames.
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
    // Networked duel: resolve shots against where the shooter's screen drew the
    // target. Local practice leaves this at 0, because there is no lag to hide.
    this.match = new Match(arena, seed, undefined, LAG_COMP_MS);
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
    this.match.addPlayer({
      id: peer.playerId,
      name: peer.name,
      team,
      pose: peer.pose,
      styleId: peer.styleId ?? 'standard',
    });
    this.outbox.push(...this.match.drainEvents());
  }

  /** Sends the match roster to everyone and the first snapshot. */
  start(): void {
    // The duel opens on a count-in: both sides are on their pads and frozen.
    this.match.beginCountdown();
    this.outbox.push(...this.match.drainEvents());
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
    this.broadcast({ t: 'opponent', state: 'back', name: peer.name }, peer.playerId);
  }

  disconnect(playerId: string): void {
    if (this.absentAt.has(playerId)) return;
    const player = this.match.getPlayer(playerId);
    this.peers.delete(playerId);
    this.inputs.delete(playerId);
    if (player) this.match.setInput(playerId, idleFrame(player.yaw, player.pitch));
    this.absentAt.set(playerId, this.match.now);
    // Named, so a 2v2 client can say which of the four went missing.
    this.broadcast({ t: 'opponent', state: 'left', name: player?.name ?? '—' }, playerId);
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
    const names = (players: typeof this.match.players): { name: string }[] =>
      players.map((p) => ({ name: p.name }));
    return {
      roomId: this.id,
      playerId,
      team: me?.team ?? 0,
      opponents: names(this.match.players.filter((p) => p.team !== me?.team)),
      teammates: names(
        this.match.players.filter((p) => p.id !== playerId && p.team === me?.team),
      ),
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

  /**
   * A side forfeits once every one of its players is gone and the last of them
   * has been gone for the grace window. One player holding a 2v2 line is not a
   * forfeit, however long their teammate stays away.
   */
  private expireAbsent(): void {
    const grace = RECONNECT_GRACE_MS / 1000;
    const teams = [...new Set(this.match.players.map((p) => p.team))];
    for (const team of teams) {
      const members = this.match.players.filter((p) => p.team === team);
      if (members.length === 0 || members.some((p) => !this.absentAt.has(p.id))) continue;
      const since = Math.max(...members.map((p) => this.absentAt.get(p.id) ?? 0));
      if (this.match.now - since < grace) continue;
      const survivor = teams.find(
        (other) =>
          other !== team && this.match.players.some((p) => p.team === other && this.peers.has(p.id)),
      );
      this.finish('disconnect', survivor ?? -1);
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
