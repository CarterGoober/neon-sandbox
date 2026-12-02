import type { InputFrame, SimEvent, Snapshot } from '../../shared/types';

/**
 * Messages exchanged directly between two browsers. The host owns the
 * simulation; the guest sends intent and renders what it is told.
 */
export type PeerMessage =
  | { t: 'hello'; name: string }
  | { t: 'start'; opponent: string }
  | { t: 'input'; frame: InputFrame }
  | { t: 'loadout'; loadout: string[] }
  | { t: 'pose'; pose: string }
  | { t: 'snapshot'; snapshot: Snapshot; ack: number; events: SimEvent[] }
  | { t: 'over'; winner: number; rounds: [number, number]; reason: 'rounds' | 'disconnect' }
  | { t: 'bye' };

/**
 * A bidirectional message pipe. WebRTC data channels and the in-memory pair
 * used by the headless tests both satisfy this, so the netcode is testable
 * without a browser.
 */
export interface Link {
  send(message: PeerMessage): void;
  onMessage: ((message: PeerMessage) => void) | null;
  onClose: (() => void) | null;
  close(): void;
}

/** Two links wired to each other, for tests and for same-tab demos. */
export function memoryLinkPair(): [Link, Link] {
  const make = (): Link => ({
    onMessage: null,
    onClose: null,
    send(message: PeerMessage) {
      const peer = this === a ? b : a;
      // Deliver asynchronously so handlers behave like a real network.
      queueMicrotask(() => {
        if (!closed) peer.onMessage?.(message);
      });
    },
    close() {
      const peer = this === a ? b : a;
      if (closed) return;
      closed = true;
      peer.onClose?.();
      peer.onMessage = null;
    },
  });
  let closed = false;
  const a = make();
  const b = make();
  return [a, b];
}

/** Strict-enough reader for anything that arrives over an untrusted channel. */
export function parsePeerMessage(raw: unknown): PeerMessage | null {
  let value = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object') return null;
  const message = value as { t?: unknown };
  switch (message.t) {
    case 'hello':
    case 'start':
    case 'input':
    case 'loadout':
    case 'pose':
    case 'snapshot':
    case 'over':
    case 'bye':
      return value as PeerMessage;
    default:
      return null;
  }
}

/** Clamp a guest's frame so a tampered client cannot teleport or spin wildly. */
export function sanitiseFrame(frame: InputFrame): InputFrame {
  const num = (v: unknown, lo: number, hi: number): number =>
    typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : 0;
  return {
    seq: num(frame?.seq, 0, Number.MAX_SAFE_INTEGER),
    forward: num(frame?.forward, -1, 1),
    right: num(frame?.right, -1, 1),
    yaw: num(frame?.yaw, -Math.PI * 4, Math.PI * 4),
    pitch: num(frame?.pitch, -1.35, 1.35),
    sprint: frame?.sprint === true,
    jump: frame?.jump === true,
    slide: frame?.slide === true,
    fire: frame?.fire === true,
    aim: frame?.aim === true,
    reload: frame?.reload === true,
    slot:
      typeof frame?.slot === 'number' && Number.isFinite(frame.slot)
        ? Math.max(0, Math.min(3, Math.floor(frame.slot)))
        : null,
  };
}
