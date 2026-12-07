import { execFileSync, spawn } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Keeps the online game up on the machine that hosts it.
 *
 * Two processes have to stay alive for a school laptop to reach a duel: the
 * authoritative server, and - when the page is relayed rather than dialled
 * directly - the relay bridge. This supervises both: it starts whatever is
 * missing, restarts anything that exits, and watches /health so a wedged server
 * is replaced instead of sitting there looking busy.
 *
 * Run it with start-online.cmd, or `node scripts/relay-host.mjs`.
 */
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
// PORT=0 asks the operating system for any free port, which a supervisor cannot
// then health-check. Play always hosts on 8080, so a stray 0 is ignored.
const requestedPort = Number(process.env.PORT ?? 8080);
const port = Number.isFinite(requestedPort) && requestedPort > 0 ? requestedPort : 8080;
const healthUrl = `http://127.0.0.1:${port}/health`;
const tsx = join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const logDir = join(root, 'logs');
const logFile = join(logDir, 'relay-host.log');

mkdirSync(logDir, { recursive: true });

// This runs for months, so the log cannot grow forever: keep the last run's
// file, up to a couple of megabytes, and start a new one.
const MAX_LOG_BYTES = 2 * 1024 * 1024;
if (existsSync(logFile) && statSync(logFile).size > MAX_LOG_BYTES) {
  renameSync(logFile, `${logFile}.1`);
}

// Keep the relay credentials out of the repo and out of this file: a small
// KEY=VALUE file next to it, loaded before anything starts.
const relayEnv = join(root, '.relay.env');
if (existsSync(relayEnv)) {
  for (const line of readFileSync(relayEnv, 'utf8').split(/\r?\n/)) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (match && !process.env[match[1]]) process.env[match[1]] = match[2].replace(/^["']|["']$/g, '');
  }
}

// One host, or none. Two supervisors would each answer a page's announcement
// with a different session id, and the page would treat that as "the bridge
// restarted" and reconnect - or, worse, sit OFFLINE while /health still says
// ok because the second one owns the other socket. The lock lives in the user's
// app data, not next to this file, so a second copy of the project cannot slip
// past it by living in another folder.
const stateDir = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'NeonSandbox') : logDir;
mkdirSync(stateDir, { recursive: true });
const lockFile = join(stateDir, 'relay-host.pid');
if (existsSync(lockFile)) {
  const running = Number(readFileSync(lockFile, 'utf8').trim());
  let alive = false;
  if (Number.isInteger(running) && running > 0 && running !== process.pid) {
    try {
      process.kill(running, 0);
      alive = running !== process.pid;
    } catch {
      alive = false;
    }
  }
  if (alive) {
    // The lock lives in app data, so the process holding it can be the real host
    // in any folder - not necessarily a second copy. Say that, and how to stop
    // it, or the next person goes looking for a copy that does not exist.
    console.log(`a Neon Sandbox host is already running on this machine (pid ${running}).`);
    console.log(`Stop it with: taskkill /PID ${running}`);
    process.exit(1);
  }
}
writeFileSync(lockFile, String(process.pid));
process.on('exit', () => {
  try {
    if (readFileSync(lockFile, 'utf8').trim() === String(process.pid)) unlinkSync(lockFile);
  } catch {
    // Already gone.
  }
});

function log(message) {
  const stamp = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const line = `[${stamp}] ${message}`;
  console.log(line);
  try {
    appendFileSync(logFile, `${line}\n`);
  } catch {
    // Logging must never take the host down.
  }
}

/** name -> { child, restarts, startedAt, healthy, strikes, nextStartAt, lastLine } */
const jobs = new Map();

function start(name, args) {
  const job =
    jobs.get(name) ?? { child: null, restarts: 0, startedAt: 0, healthy: false, strikes: 0, nextStartAt: 0 };
  const child = spawn(process.execPath, args, { cwd: root, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  job.child = child;
  job.startedAt = Date.now();
  job.healthy = false;
  job.lastLine = '';
  job.strikes = 0;
  job.nextStartAt = 0;
  jobs.set(name, job);
  // A fresh process is not a wedged one: this is the clock the grace below
  // reads, and a restart must not inherit the previous one's strike count.
  // The count lives on the job, not in this module: the bridge restarting must
  // not clear the server's strikes.
  log(`${name} started (pid ${child.pid})`);

  const forward = (stream, label) => {
    let buffer = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      buffer += chunk;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        // Kept so a give-up line can say what the child last managed to print.
        job.lastLine = line.trim().slice(0, 300);
        log(`${label} ${line}`);
      }
    });
  };
  forward(child.stdout, '|');
  forward(child.stderr, '!');

  child.on('exit', (code, signal) => {
    if (job.child !== child) return;
    job.child = null;
    job.healthy = false;
    job.restarts++;
    // A crash loop should back off instead of hammering the machine.
    const wait = Math.min(30_000, 2_000 * job.restarts);
    // Recorded, because the poll below runs every 10 s and would otherwise
    // restart a crashing child immediately, making this backoff a comment.
    job.nextStartAt = Date.now() + wait;
    log(`${name} exited (${signal ?? code}); restarting in ${Math.round(wait / 1000)}s`);
    if (job.restarts === 5) {
      log(`${name} has failed ${job.restarts} times; last output was: ${job.lastLine || '(none)'}`);
    }
    setTimeout(() => {
      if (jobs.get(name)?.child === null) start(name, args);
    }, wait);
  });

  return job;
}

const serverArgs = [tsx, 'server/index.ts'];
const bridgeArgs = [tsx, 'scripts/supabase-bridge.ts'];
const relayConfigured = Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_KEY);

async function health() {
  try {
    const response = await fetch(healthUrl, { signal: AbortSignal.timeout(3000) });
    return response.ok;
  } catch {
    return false;
  }
}

let announced = false;
/**
 * How long a freshly spawned child gets before /health is believed. tsx compiles
 * the server before it listens, which took 8-11 s on an idle machine and longer
 * with a few node processes running; without this grace a slow boot looked like
 * a wedged server and was killed, three times in a row, which is what turned a
 * restart into a four-minute outage.
 */
const START_GRACE_MS = 60_000;

async function supervise() {
  const job = jobs.get('server');
  const up = await health();

  // A server this process did not start: watch it, and only take over when it
  // stops answering. Checked before the "nothing of ours is running" branch,
  // or every poll would adopt it again and log about it.
  if (job?.external) {
    if (up) return;
    log('the server that was already running stopped answering; taking over');
    jobs.delete('server');
    start('server', serverArgs);
    return;
  }

  if (!job?.child) {
    if (up) {
      log(`a server is already answering on ${port}, leaving it alone`);
      jobs.set('server', { child: null, restarts: 0, startedAt: Date.now(), healthy: true, external: true });
      return;
    }
    // A child that just exited asked for this delay; honour it.
    if (Date.now() < (job?.nextStartAt ?? 0)) return;
    start('server', serverArgs);
    return;
  }

  // Our child, still inside its boot window: it is not wedged, it is starting.
  if (!job.healthy && Date.now() - job.startedAt < START_GRACE_MS) return;

  if (up) {
    job.strikes = 0;
    if (!job.healthy) {
      job.healthy = true;
      if (!announced) {
        announced = true;
        log(`the game is up on port ${port}`);
      }
    }
    return;
  }

  // Three bad polls in a row (about 30 s) and the process is wedged, not busy.
  job.strikes++;
  if (job.strikes >= 3 && job.child) {
    log(
      `server is not answering /health after ${job.strikes} checks ` +
        `(up ${Math.round((Date.now() - job.startedAt) / 1000)}s); restarting it`,
    );
    log(`last output before the restart: ${job.lastLine || '(none)'}`);
    job.strikes = 0;
    job.child.kill();
  }
}

/**
 * Fast-forwards the checkout the host runs from, so a pushed fix loads on the
 * next restart without anyone typing `git pull` on the machine.
 *
 * Only a fast-forward is accepted. This runs unattended - usually as SYSTEM -
 * so it must never create a merge, rebase or discard local work: if the branch
 * has diverged or a tracked file was edited, git refuses, the refusal is logged
 * and the host starts from the copy on disk. A missing Git or no network at
 * boot is treated the same way: an update is a convenience, never a reason to
 * stay offline.
 */
function pullFastForward() {
  const run = (args) =>
    execFileSync(
      'git',
      [
        // The boot task runs as SYSTEM in a folder owned by the user, which Git
        // treats as dubious ownership and refuses; trust exactly this checkout.
        '-c',
        `safe.directory=${root.replace(/\\/g, '/')}`,
        ...args,
      ],
      {
        cwd: root,
        encoding: 'utf8',
        timeout: 20_000,
        windowsHide: true,
        // Never sit at a credential prompt: nobody is watching this process.
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      },
    ).trim();
  const reason = (error) => {
    const text = String(error?.stderr || error?.message || error);
    const line = text.split(/\r?\n/).find((entry) => entry.trim());
    return (line ?? 'unknown error').trim().slice(0, 200);
  };

  try {
    const branch = run(['rev-parse', '--abbrev-ref', 'HEAD']);
    if (!branch || branch === 'HEAD') {
      log('git pull: skipped, the checkout is not on a branch');
      return;
    }
    // Pull the branch this checkout tracks, not a guess at "main": the host's
    // copy is whatever branch it was cloned on, and its local name need not
    // match the remote one. No upstream means no safe guess, so leave it alone.
    const upstream = run(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
    const slash = upstream.indexOf('/');
    if (slash <= 0) {
      log(`git pull: skipped, ${branch} has no upstream branch`);
      return;
    }
    const before = run(['rev-parse', '--short=8', 'HEAD']);
    run(['fetch', '--quiet', '--no-tags', upstream.slice(0, slash), upstream.slice(slash + 1)]);
    try {
      run(['merge', '--quiet', '--ff-only', 'FETCH_HEAD']);
    } catch (error) {
      // Local commits, edited tracked files or a diverged branch: leave the
      // checkout exactly as it is and say why.
      log(`git pull: not a fast-forward, keeping ${before} (${reason(error)})`);
      return;
    }
    const after = run(['rev-parse', '--short=8', 'HEAD']);
    log(after === before ? `git pull: already at ${after}` : `git pull: ${before} -> ${after}`);
  } catch (error) {
    log(`git pull: skipped (${reason(error)})`);
  }
}

pullFastForward();
if (relayConfigured) start('bridge', bridgeArgs);
else log('no SUPABASE_URL/SUPABASE_KEY in .relay.env: direct-tunnel play only, no relay bridge');

log(`supervising ${root} on port ${port}`);
void supervise();
setInterval(() => void supervise(), 10_000);

function shutdown(signal) {
  log(`${signal}: stopping`);
  for (const job of jobs.values()) job.child?.kill();
  setTimeout(() => process.exit(0), 500);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
