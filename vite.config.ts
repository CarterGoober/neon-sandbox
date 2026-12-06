import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig } from 'vite';

// The build id: the commit when there is one, so a deployed page can name its
// own release, and a clock otherwise (a tarball with no git still gets one).
// Vite inlines it into the bundle, and the build also leaves it in
// dist/build-id.txt, which the server reads: the page and /health then name the
// same release even though the server runs from the TypeScript sources.
const buildId = (
  process.env.BUILD_ID ??
  (() => {
    try {
      return execFileSync('git', ['rev-parse', '--short=8', 'HEAD'], { encoding: 'utf8' }).trim();
    } catch {
      return `t${Date.now().toString(36)}`;
    }
  })()
);

// Additional hostnames (cloud preview hosts) are supplied per-process:
//   __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS=abc.style.dev npm run dev
// Nothing host-specific is written into this file or tracked in git.
const extraHosts = (process.env.__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS ?? '')
  .split(',')
  .map((h) => h.trim())
  .filter(Boolean);

// The match server runs separately (npm run server, default :8080). In dev the
// page is served by Vite, so /ws is proxied to it; in production the server
// serves dist/ and the socket on the same origin.
const gameServer = process.env.GAME_SERVER ?? 'ws://127.0.0.1:8080';

export default defineConfig({
  // Relative asset URLs, so the same dist/ works at a domain root (the host at
  // 127.0.0.1:8080) and under a GitHub Pages project path (/neon-sandbox/).
  // With the default '/', the Pages copy 404s its own bundle.
  base: './',
  server: {
    host: '0.0.0.0',
    port: 3000,
    strictPort: true,
    allowedHosts: ['localhost', '127.0.0.1', ...extraHosts],
    proxy: {
      '/ws': { target: gameServer, ws: true, changeOrigin: true },
    },
  },
  preview: {
    host: '0.0.0.0',
    port: 3000,
    strictPort: true,
    allowedHosts: ['localhost', '127.0.0.1', ...extraHosts],
    proxy: {
      '/ws': { target: gameServer, ws: true, changeOrigin: true },
    },
  },
  plugins: [
    {
      name: 'build-id-file',
      apply: 'build',
      closeBundle() {
        writeFileSync(resolve(process.cwd(), 'dist', 'build-id.txt'), `${buildId}\n`, 'utf8');
      },
    },
  ],
  build: {
    target: 'es2022',
    sourcemap: false,
  },
  define: {
    __BUILD_ID__: JSON.stringify(buildId),
  },
});
