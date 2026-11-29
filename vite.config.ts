import { defineConfig } from 'vite';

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
  build: {
    target: 'es2022',
    sourcemap: false,
  },
});
