import { readFileSync } from 'node:fs';
import { BUILD_ID } from '../src/shared/build';

/**
 * The release the built client was stamped with.
 *
 * The build leaves its id in dist/build-id.txt (vite.config.ts) because a
 * process that runs the TypeScript sources never saw the bundler's constant:
 * without the file, a server from source would report `dev` while the page it
 * serves says otherwise. /health and the heartbeat both read this, so the two
 * cannot name different releases.
 */
export function builtRelease(): string {
  try {
    return readFileSync(new URL('../dist/build-id.txt', import.meta.url), 'utf8').trim() || BUILD_ID;
  } catch {
    return BUILD_ID;
  }
}

/** Read once at import: the build does not change while the process runs. */
export const RELEASE = builtRelease();
