/**
 * Wire names shared by the page's relay transport and the bridge that serves it.
 *
 * They live in one place because a mismatch here does not fail loudly: the page
 * simply never opens and nothing says why. The bridge imports this file too, so
 * a rename breaks the build instead of the game.
 */
/** Page -> bridge: "I am on topic <id>, join me." */
export const RELAY_HELLO = 'hello';
/** Bridge -> page: "I have joined your topic." */
export const RELAY_READY = 'ready';
/** Bridge -> page: "the server session behind you is gone; say hello again." */
export const RELAY_BYE = 'bye';
/** Page -> bridge: one game protocol message. */
export const RELAY_IN = 'in';
/** Bridge -> page: one game protocol message. */
export const RELAY_OUT = 'out';

/**
 * What a page announces on the room's hello topic.
 *
 * `nonce` and `mac` are the proof that the page belongs to the room rather than
 * having only read the public page. They are optional because a bridge with no
 * RELAY_SECRET accepts a bare announcement; a bridge with one ignores anything
 * that cannot prove itself.
 */
export interface RelayHello {
  id: string;
  room: string;
  /** Single-use random hex; the proof is bound to it, so it cannot be replayed. */
  nonce?: string;
  /** HMAC-SHA256(RELAY_SECRET, proofText(id, nonce)) in hex. */
  mac?: string;
}

/** The exact string a page's proof covers. Both sides must build it the same way. */
export const proofText = (id: string, nonce: string): string => `${id}:${nonce}`;

/** The room's public topic, where pages announce themselves. */
export const helloTopic = (room: string): string => `hello-${room}`;
/** A single page's private topic, joined only by that page and the bridge. */
export const clientTopic = (room: string, id: string): string => `c-${room}-${id}`;
