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

/** The room's public topic, where pages announce themselves. */
export const helloTopic = (room: string): string => `hello-${room}`;
/** A single page's private topic, joined only by that page and the bridge. */
export const clientTopic = (room: string, id: string): string => `c-${room}-${id}`;
