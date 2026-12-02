/**
 * Which build is this? A short id stamped in at build time, so a page, a socket
 * and /health can all say whether they are the same release. The browser and the
 * server import this one file, so they can never disagree about where it lives.
 *
 * `__BUILD_ID__` is replaced by Vite (see vite.config.ts). Run from the TypeScript
 * sources without a build (tsx, the tests) it is undefined, and the id falls back
 * to `dev`.
 */
declare const __BUILD_ID__: string | undefined;

export const BUILD_ID: string = typeof __BUILD_ID__ === 'string' ? __BUILD_ID__ : 'dev';
