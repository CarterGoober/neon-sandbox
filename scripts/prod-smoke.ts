import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { WebSocket } from 'ws';
import { BUILD_ID } from '../src/shared/build';
import { PROTOCOL_VERSION, type ClientMessage, type ServerMessage } from '../src/shared/protocol';
import type { Snapshot } from '../src/shared/types';

/**
 * The hosting path, end to end: one process started the way a host starts it
 * (built `dist/`, NODE_ENV=production, TRUST_PROXY on) serving the client, the
 * socket, and `/health`, with two clients driven through a real duel.
 *
 * `net-smoke` covers server logic against the TS sources; this covers the thing
 * you actually deploy - static files, MIME and cache headers, the per-address
 * buckets behind a proxy, and a clean SIGTERM drain. Run `npm run build` first.
 *
 * `npm run prod-smoke -- https://example.freebuff.site` checks a live site
 * instead: the page, the exact bundle it names, and a socket on the same origin.
 * A deploy that serves 404 or an old bundle fails here.
 */
// `null` records a check this platform cannot make, so it prints SKIP instead
// of claiming a pass or failing the suite for something Windows does not have.
const results: Array<[string, boolean | null, string]> = [];
const check = (name: string, ok: boolean | null, detail: string): void => {
  results.push([name, ok, detail]);
};
/** Windows terminates on SIGTERM instead of delivering it, so no handler runs. */
const GRACEFUL_STOP = process.platform !== 'win32';
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function until(fn: () => boolean, ms = 15_000): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < ms) {
    if (fn()) return true;
    await wait(50);
  }
  return fn();
}

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const probe = createServer();
    probe.once('error', fail);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => done(port));
    });
  });
}

let failed = 0;
let skipped = 0;
function report(title: string): void {
  const rule = '-'.repeat(Math.max(41, title.length));
  console.log(`\n${title}\n`);
  console.log(rule);
  for (const [name, ok, detail] of results) {
    if (ok === null) {
      skipped++;
      console.log(`SKIP  ${name}  [${detail}]`);
      continue;
    }
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  [${detail}]`);
    if (!ok) failed++;
  }
  console.log(rule);
  const passed = results.length - failed - skipped;
  console.log(
    failed === 0
      ? `All ${passed} checks passed${skipped > 0 ? `, ${skipped} skipped on this platform` : ''}.`
      : `${failed} of ${results.length} checks failed.`,
  );
  if (failed > 0) process.exitCode = 1;
}

// --- a live site: the page, the bundle it names, and the socket beside it ---
/**
 * A 200 is not enough: the bundle also has to be this build. The client carries
 * `BUILD_ID` as `BUILD <id>` (HUD footer) and as the bare id constant, and the
 * server reports the same id from /health. The expected id is the live
 * server's own, so the check proves the page served beside the socket is the
 * same release it is running; if the site is static and has no /health, it is
 * this checkout's id, which is what `npm run build` just stamped into the
 * bundle being deployed. The bare id is what the minifier leaves, so that is
 * the marker; "BUILD " is only around it in a template the bundler folds.
 */
const BUILD_TEXT = (id: string): string => id;

interface Client {
  ws: WebSocket;
  version: number | null;
  warmup: string | null;
  snapshot: Snapshot | null;
  room: string | null;
  closeCode: number | null;
}

function connectTo(url: string): Promise<Client> {
  return new Promise((done) => {
    const ws = new WebSocket(`${url}/ws`);
    const client: Client = {
      ws,
      version: null,
      warmup: null,
      snapshot: null,
      room: null,
      closeCode: null,
    };
    const unmet = setTimeout(() => done(client), 8000);
    ws.on('open', () => {
      ws.send(JSON.stringify({ t: 'hello', name: 'LIVE' } satisfies ClientMessage));
    });
    ws.on('message', (raw) => {
      const message = JSON.parse(String(raw)) as ServerMessage;
      if (message.t === 'welcome') client.version = message.version;
      else if (message.t === 'warmup') client.warmup = message.playerId;
      else if (message.t === 'warmupSnapshot' || message.t === 'snapshot') client.snapshot = message.snapshot;
      if (client.version !== null && client.warmup !== null) {
        clearTimeout(unmet);
        done(client);
      }
    });
    ws.on('close', (code) => {
      client.closeCode = code;
      clearTimeout(unmet);
      done(client);
    });
    ws.on('error', () => undefined);
  });
}

/**
 * This checkout's release: the id the last build stamped into the bundle. Read
 * from dist/build-id.txt because this script runs from the TypeScript sources,
 * where the bundler's constant does not exist and BUILD_ID is just `dev`.
 */
function checkoutBuild(): string {
  try {
    return readFileSync(resolve(process.cwd(), 'dist', 'build-id.txt'), 'utf8').trim() || BUILD_ID;
  } catch {
    return BUILD_ID;
  }
}

if (process.argv[2]) {
  const site = process.argv[2].replace(/\/+$/, '');
  const expected = checkoutBuild();
  let liveBuild = expected;
  let serverBuild: string | null = null;
  const health = await fetch(`${site}/health`).catch(() => null);
  if (health?.status === 200) {
    const body = (await health.json().catch(() => null)) as { build?: unknown } | null;
    if (typeof body?.build === 'string' && body.build !== '') {
      liveBuild = body.build;
      serverBuild = body.build;
    }
  }
  check(
    'the live server runs this checkout build',
    serverBuild === null ? null : serverBuild === expected,
    serverBuild === null
      ? 'skipped: the host answers no /health build (static site)'
      : `/health build ${serverBuild}, checkout ${expected}`,
  );

  const page = await fetch(`${site}/`);
  const html = await page.text();
  const js = html.match(/\/assets\/[^"']+\.js/)?.[0] ?? '';
  const css = html.match(/\/assets\/[^"']+\.css/)?.[0] ?? '';
  check(
    'the live page answers 200 with the shell and its bundles',
    page.status === 200 && html.includes('id="app"') && js !== '' && css !== '',
    `${page.status}, ${html.length} bytes, js ${js || 'none'}, css ${css || 'none'}`,
  );

  const script = js ? await fetch(site + js) : null;
  const bundle = script ? await script.text() : '';
  const marker = BUILD_TEXT(liveBuild);
  const current = bundle.includes(marker);
  check(
    'the live bundle answers 200 and is this build',
    script?.status === 200 && current,
    `${script?.status ?? 'not fetched'}, ${bundle.length} bytes, "${marker}" ${current ? 'found' : 'missing'}`,
  );

  const style = css ? await fetch(site + css) : null;
  check(
    'the live stylesheet answers 200',
    style?.status === 200,
    `${style?.status ?? 'not fetched'} ${style?.headers.get('content-type') ?? ''}`,
  );

  // A page is not a game: the socket is on the same origin, so a static host
  // that serves the files but drops /ws fails here rather than in a browser.
  const live = await connectTo(site);
  check(
    'a socket on the live origin is greeted by the server',
    live.version === PROTOCOL_VERSION && live.warmup !== null,
    `protocol ${live.version ?? 'none'}, warmup ${live.warmup ? 'yes' : 'no'}, close ${live.closeCode ?? 'none'}`,
  );
  live.ws.close();
  report(`Neon Sandbox - live site checks (${site})`);
} else {
if (!existsSync(resolve(process.cwd(), 'dist', 'index.html'))) {
  console.error('dist/index.html is missing: run "npm run build" first.');
  process.exit(1);
}

const port = await freePort();
const base = `http://127.0.0.1:${port}`;

// Started through the real entry point, the same command the container runs.
const child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
  cwd: process.cwd(),
  env: {
    ...process.env,
    NODE_ENV: 'production',
    PORT: String(port),
    TRUST_PROXY: '1',
    MAX_CONNECTIONS_PER_IP: '2',
    HEARTBEAT_MS: '60000',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
child.stdout.setEncoding('utf8');
child.stderr.setEncoding('utf8');
child.stdout.on('data', (chunk: string) => (log += chunk));
child.stderr.on('data', (chunk: string) => (log += chunk));

const exited = new Promise<number | null>((done) => child.on('exit', (code) => done(code)));

function connect(ip: string): Promise<Client> {
  return new Promise((done) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      headers: { 'x-forwarded-for': ip },
    });
    const client: Client = {
      ws,
      version: null,
      warmup: null,
      snapshot: null,
      room: null,
      closeCode: null,
    };
    ws.on('open', () => {
      ws.send(JSON.stringify({ t: 'hello', name: 'PROD' } satisfies ClientMessage));
      done(client);
    });
    ws.on('message', (raw) => {
      const message = JSON.parse(String(raw)) as ServerMessage;
      if (message.t === 'welcome') client.version = message.version;
      else if (message.t === 'warmup') client.warmup = message.playerId;
      else if (message.t === 'warmupSnapshot' || message.t === 'snapshot') {
        client.snapshot = message.snapshot;
      } else if (message.t === 'match') client.room = message.info.roomId;
    });
    ws.on('close', (code) => (client.closeCode = code));
    ws.on('error', () => undefined);
  });
}

function send(client: Client, message: ClientMessage): void {
  if (client.ws.readyState === WebSocket.OPEN) client.ws.send(JSON.stringify(message));
}

const listening = await until(() => log.includes('Neon Sandbox server on'), 20_000);
check(
  'the production process starts and serves the built client',
  listening,
  listening ? `listening on ${port}` : log.slice(0, 300),
);

if (listening) {
  // --- the built client ---
  const health = await fetch(`${base}/health`);
  const body = (await health.json()) as Record<string, unknown>;
  check(
    'health answers 200 JSON with the live protocol and a build id',
    health.status === 200 &&
      body.status === 'ok' &&
      body.protocol === PROTOCOL_VERSION &&
      typeof body.build === 'string' &&
      body.build !== '',
    `${health.status} ${JSON.stringify(body)}`,
  );
  check(
    'health is never cached',
    health.headers.get('cache-control') === 'no-store',
    String(health.headers.get('cache-control')),
  );
  const head = await fetch(`${base}/health`, { method: 'HEAD' });
  check('HEAD /health answers 200', head.status === 200, String(head.status));

  const shell = await fetch(`${base}/`);
  const html = await shell.text();
  const js = html.match(/\/assets\/[^"']+\.js/)?.[0] ?? '';
  const css = html.match(/\/assets\/[^"']+\.css/)?.[0] ?? '';
  check(
    'the built shell is served at /',
    shell.status === 200 && html.includes('id="app"') && js !== '' && css !== '',
    `${shell.status}, js ${js || 'none'}, css ${css || 'none'}`,
  );

  const script = await fetch(base + js);
  check(
    'built js keeps its type and immutable cache',
    script.status === 200 &&
      String(script.headers.get('content-type')).startsWith('text/javascript') &&
      String(script.headers.get('cache-control')).includes('immutable'),
    `${script.status} ${script.headers.get('content-type')} ${script.headers.get('cache-control')}`,
  );
  const style = await fetch(base + css);
  check(
    'built css keeps its type',
    style.status === 200 && String(style.headers.get('content-type')).startsWith('text/css'),
    `${style.status} ${style.headers.get('content-type')}`,
  );

  const deep = await fetch(`${base}/duel/abc`);
  check(
    'a deep link falls back to the shell, uncached',
    deep.status === 200 &&
      (await deep.text()).includes('id="app"') &&
      deep.headers.get('cache-control') === 'no-cache',
    `${deep.status} ${deep.headers.get('cache-control')}`,
  );
  const escape = await fetch(`${base}/../package.json`);
  check(
    'static paths cannot escape dist',
    !(await escape.text()).includes('"neon-sandbox"'),
    `status ${escape.status}`,
  );

  // --- the socket on the same port ---
  const alpha = await connect('198.51.100.1');
  const bravo = await connect('198.51.100.2');
  const greeted = await until(
    () =>
      alpha.version !== null &&
      bravo.version !== null &&
      alpha.warmup !== null &&
      bravo.warmup !== null,
    5000,
  );
  check(
    'both sockets are greeted by the lobby warmup',
    greeted && alpha.version === PROTOCOL_VERSION,
    `protocol ${alpha.version}, warmup ${alpha.warmup ? 'yes' : 'no'}`,
  );

  // TRUST_PROXY=1 must put different forwarded addresses in different buckets:
  // two sockets pass the cap of two, the third is refused.
  const busy = await connect('203.0.113.9');
  const busy2 = await connect('203.0.113.9');
  const busy3 = await connect('203.0.113.9');
  const capped = await until(() => busy3.closeCode !== null, 3000);
  check(
    'TRUST_PROXY=1 separates forwarded addresses for the per-IP cap',
    capped && busy3.closeCode === 1008 && busy.closeCode === null && busy2.closeCode === null,
    `third socket ${busy3.closeCode === null ? 'kept open' : `closed ${busy3.closeCode}`}`,
  );

  send(alpha, { t: 'queue', name: 'ALPHA', format: '1v1' });
  send(alpha, { t: 'ready', ready: true });
  send(bravo, { t: 'queue', name: 'BRAVO', format: '1v1' });
  send(bravo, { t: 'ready', ready: true });
  const paired = await until(() => alpha.room !== null && alpha.room === bravo.room, 5000);
  const live = await until(
    () => (alpha.snapshot?.players.length ?? 0) === 2 && (bravo.snapshot?.players.length ?? 0) === 2,
    5000,
  );
  check(
    'two ready players are paired into one duel',
    paired && live,
    `room ${alpha.room ?? 'none'}, ${alpha.snapshot?.players.length ?? 0} players in the snapshot`,
  );

  const countedIn = await until(() => alpha.snapshot?.phase === 'countdown', 4000);
  check(
    'the duel opens on a count-in',
    countedIn && alpha.snapshot?.phase === 'countdown',
    `phase ${alpha.snapshot?.phase ?? 'none'}`,
  );
  const handedOver = await until(() => alpha.snapshot?.phase === 'live', 12_000);
  check(
    'the count-in hands the duel to a live round',
    handedOver && alpha.snapshot?.phase === 'live',
    `phase ${alpha.snapshot?.phase ?? 'none'}`,
  );

  const before = alpha.snapshot?.players.find((p) => p.id === alpha.warmup);
  for (let i = 0; i < 12; i++) {
    send(alpha, {
      t: 'input',
      frame: {
        seq: i + 1,
        forward: 1,
        right: 0,
        yaw: before?.yaw ?? 0,
        pitch: 0,
        sprint: false,
        jump: false,
        slide: false,
        fire: false,
        reload: false,
        slot: null,
      },
    });
    await wait(34);
  }
  await wait(300);
  const moved = alpha.snapshot?.players.find((p) => p.id === before?.id);
  const travelled =
    moved && before ? Math.hypot(moved.pos.x - before.pos.x, moved.pos.z - before.pos.z) : 0;
  check(
    'input moves an authoritative body over the production socket',
    travelled > 0.4,
    `${travelled.toFixed(2)} m travelled`,
  );

  // --- drain ---
  child.kill('SIGTERM');
  const closed = await until(
    () => alpha.closeCode !== null && bravo.closeCode !== null,
    8000,
  );
  const code = await Promise.race([exited, wait(8000).then(() => null)]);
  check(
    'SIGTERM sends a going-away close before exiting',
    GRACEFUL_STOP ? closed && alpha.closeCode === 1001 && code === 0 : null,
    GRACEFUL_STOP
      ? `close ${alpha.closeCode ?? 'none'}, exit ${String(code)}`
      : 'skipped: Windows cannot deliver SIGTERM (checked on Linux hosts)',
  );

  for (const client of [alpha, bravo, busy, busy2]) client.ws.close();
} else {
  child.kill('SIGKILL');
}

report('Neon Sandbox - production host checks (built dist, TRUST_PROXY, real socket)');
}
