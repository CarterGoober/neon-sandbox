import type { InputFrame, SimEvent, Snapshot } from './types';

/**
 * Wire contract between the browser client and the Node room server. The
 * simulation itself lives in src/shared and is imported by both sides, so this
 * file only carries what crosses the socket: intent in, state and events out.
 */
// v11: clients can rename and pick a cosmetic skin outside a duel.
export const PROTOCOL_VERSION = 11;

/** Simulation is fixed at 30 Hz; renders run as fast as the display allows. */
export const TICK_HZ = 30;
export const SNAPSHOT_HZ = 20;

/** Best-of-three: the first team to take two rounds takes the match. */
export const ROUNDS_TO_WIN = 2;
/** Seconds between rounds: the burial beat plus a moment to read the score. */
export const INTERMISSION_SECONDS = 6.8;
/** Count-in before a round goes live, on the spawn pads and behind the screens. */
export const COUNTDOWN_SECONDS = 5;
export const RECONNECT_GRACE_MS = 20_000;
export const MAX_NAME_LENGTH = 12;

/** Formats the lobby understands. A room holds one duel's worth of players. */
export type MatchFormat = '1v1' | '2v2';

/**
 * One line of the lobby roster. Names and status only: no addresses, no tokens,
 * nothing a player could use to reach anyone else's connection.
 */
export interface LobbyPlayer {
  id: string;
  name: string;
  status: 'idle' | 'searching';
  /** Searching and opted in to being paired right now. */
  ready: boolean;
  /** The format this session is queueing for (or chose last). */
  format: MatchFormat;
}

export interface MatchInfo {
  roomId: string;
  playerId: string;
  team: number;
  /** Everyone on the other side: one name in 1v1, two in 2v2. */
  opponents: { name: string }[];
  /** Your own side minus you: empty in 1v1, one name in 2v2. */
  teammates: { name: string }[];
  resumed: boolean;
}

export type ClientMessage =
  | { t: 'hello'; name: string; token?: string; styleId?: string }
  | { t: 'queue'; name?: string; format?: MatchFormat }
  | { t: 'leave' }
  | { t: 'ready'; ready: boolean }
  /** Rename while in the lobby; the roster and the shared lobby body follow. */
  | { t: 'name'; name: string }
  /** Equip a cosmetic skin; validated against the shop catalogue by the server. */
  | { t: 'skin'; styleId: string }
  | { t: 'input'; frame: InputFrame }
  /** Swap weapons between rounds; the server refuses it once a round is live. */
  | { t: 'loadout'; loadout: string[] }
  /** Equip a lobby pose; cosmetic, and copied into every snapshot. */
  | { t: 'pose'; pose: string };

export type ServerMessage =
  | {
      t: 'welcome';
      version: number;
      token: string;
      resumed: boolean;
      /** Your own roster id, so the lobby can tell you apart from everyone else. */
      id: string;
    }
  | { t: 'queue'; waitedMs: number }
  | { t: 'lobby'; players: LobbyPlayer[] }
  /** The shared lobby world owns you (until a duel does). */
  | { t: 'warmup'; playerId: string }
  | { t: 'match'; info: MatchInfo }
  | { t: 'snapshot'; snapshot: Snapshot; ack: number; events: SimEvent[] }
  /** Same shape as a snapshot, but from the lobby: no damage, no events. */
  | { t: 'warmupSnapshot'; snapshot: Snapshot; ack: number }
  | { t: 'opponent'; state: 'left' | 'back'; name: string }
  | {
      t: 'over';
      winner: number;
      rounds: [number, number];
      reason: 'rounds' | 'disconnect';
    }
  | { t: 'error'; message: string };

/**
 * Input sequences must be strictly newer than both the last frame we sent and
 * the last one the server applied. The ack matters after a reconnect: the
 * server keeps its sequence across the session, so a freshly loaded client
 * cannot restart at 1 or every frame would be discarded.
 */
export function nextSeq(seq: number, lastSeq: number, ack: number): number {
  return Math.max(seq, lastSeq + 1, ack + 1);
}

/** Returns null for anything that is not a well-formed client message. */
export function parseClientMessage(raw: string): ClientMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  const t = (value as { t?: unknown }).t;
  if (typeof t !== 'string') return null;
  switch (t) {
    case 'hello':
    case 'queue':
    case 'leave':
    case 'ready':
    case 'name':
    case 'skin':
    case 'input':
    case 'loadout':
    case 'pose':
      return value as ClientMessage;
    default:
      return null;
  }
}
