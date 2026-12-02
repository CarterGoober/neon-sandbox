import type { InputFrame, PlayerState, SimEvent, Snapshot } from '../../shared/types';

export type Mode = 'practice' | 'duel';

/**
 * How a match ended. `disconnect` means a side dropped and the win was handed
 * over, which is not a win anybody earned.
 */
export interface MatchResult {
  winner: number;
  rounds: [number, number];
  reason: 'rounds' | 'disconnect';
}

/**
 * What the renderer and HUD need from a match, regardless of who is running the
 * simulation. `LocalTransport` runs the shared Match in this tab; `SocketTransport`
 * sends input to the authoritative server and predicts the local player.
 */
export interface Transport {
  readonly localId: string;
  readonly mode: Mode;
  /** True while the shared lobby warmup owns the local player, not a duel. */
  readonly inWarmup: boolean;
  /** Simulation clock the HUD uses for reload / respawn / cooldown bars. */
  readonly simTime: number;
  latest(): Snapshot;
  renderStates(delay?: number): PlayerState[];
  getPlayer(id: string): PlayerState | undefined;
  eventLog(): SimEvent[];
  advance(dt: number, sample: () => InputFrame): void;
  /** Pointer lock was lost: stop whatever the last input was telling the sim. */
  releaseInput(): void;
  /** Ask for a weapon change; only a break between rounds accepts one. */
  setLoadout(loadout: string[]): void;
  /** Equip a lobby pose; cosmetic, replicated so other players see it. */
  setPose(pose: string): void;
  /** Rename in the lobby; practice has no roster to update. */
  setName?(name: string): void;
  /** Equip a shop skin; practice shows it on the local body directly. */
  setSkin?(styleId: string): void;
  dispose(): void;
}
