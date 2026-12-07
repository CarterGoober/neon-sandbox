/**
 * Keeps the host serving when nobody is in the room.
 *
 * Three jobs, each of which used to fail silently and cost a session:
 *
 *  1. A free Supabase project pauses after about a week of low USER DATABASE
 *     activity, and the relay only uses Realtime broadcasts, which do not
 *     count. This queries `public.keepalive` a few times a day - a real table
 *     read, the kind of request the docs describe. With no table it lists the
 *     Storage buckets instead, which is only a heartbeat: it reports `weak`,
 *     never `ok`, because Supabase does not document it as counting.
 *
 *  2. A sleeping laptop takes the game with it. While relay credentials exist -
 *     that is, while this machine is actually hosting for a school - a small
 *     PowerShell child holds ES_CONTINUOUS | ES_SYSTEM_REQUIRED, so Windows
 *     will not idle-sleep or hibernate. The display may still turn off. The
 *     child lets go when its stdin closes, so a stopped host cannot leave a
 *     power request behind. Closing the lid is a separate Windows setting that
 *     a power request cannot override; HOSTING.txt has the one-line command.
 *
 *  3. One row in `public.heartbeat` is rewritten every minute with the release,
 *     the protocol and the uptime. public/status.html reads it with the
 *     publishable key, so the host can be checked from school. A missing table
 *     is named instead of failing quietly; heartbeat.sql creates it.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILD_ID } from '../src/shared/build';
import { PROTOCOL_VERSION } from '../src/shared/protocol';

const FIRST_CHECK_MS = 5_000;
const EVERY_MS = 4 * 60 * 60 * 1000;
const FIRST_BEAT_MS = 6_000;
const BEAT_EVERY_MS = 60_000;
const POWER_RETRY_MS = 15_000;

export interface KeepaliveStatus {
  /**
   * off: no credentials. pending: not run yet. ok: a user table was queried,
   * which is the documented kind of activity. weak: something answered but it
   * is not a user database request, so it may not stop a pause. failing:
   * nothing answered.
   */
  state: 'off' | 'pending' | 'ok' | 'weak' | 'failing';
  /** When the last check finished, ISO-8601, or null before the first one. */
  checkedAt: string | null;
  /** One line explaining the state; safe to show to an operator. */
  detail: string;
}

/**
 * What the last attempt to rewrite public.heartbeat did. `lastAt` is the last
 * SUCCESSFUL write, so a failing heartbeat still says how old the row is.
 */
export interface HeartbeatStatus {
  state: 'off' | 'pending' | 'ok' | 'failing';
  lastAt: string | null;
  detail: string;
}

const ABSENT: KeepaliveStatus = {
  state: 'off',
  checkedAt: null,
  detail: 'no SUPABASE_URL/SUPABASE_KEY in the environment',
};

let status: KeepaliveStatus = ABSENT;

/** The current status, for a health probe. Never does any work. */
export function keepaliveStatus(): KeepaliveStatus {
  return status;
}

const OFF_BEAT: HeartbeatStatus = {
  state: 'off',
  lastAt: null,
  detail: 'no SUPABASE_URL/SUPABASE_KEY in the environment',
};

let beat: HeartbeatStatus = OFF_BEAT;

/** The last heartbeat result, for logs and a health probe. */
export function heartbeatStatus(): HeartbeatStatus {
  return beat;
}

/**
 * Holds a Windows power request for as long as the host runs.
 *
 * ES_SYSTEM_REQUIRED stops the idle sleep timer and automatic hibernation;
 * ES_CONTINUOUS keeps it in force for the life of the calling thread. The call
 * has to be made from a process that stays alive, hence the PowerShell child,
 * which blocks on stdin and lets go when the server stops (or dies).
 *
 * Only Windows has this API, and only a host with relay credentials calls this,
 * so tests and a plain local server touch nothing.
 */
function holdPowerAwake(): () => void {
  if (process.platform !== 'win32') return () => {};
  const script = fileURLToPath(new URL('../scripts/keep-awake.ps1', import.meta.url));
  const shell = join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  if (!existsSync(script) || !existsSync(shell)) {
    console.log('[power] keep-awake.ps1 is missing, so Windows may still sleep');
    return () => {};
  }

  let child: ChildProcess | null = null;
  let retry: NodeJS.Timeout | null = null;
  let stopped = false;
  let failures = 0;
  let holding = false;

  const start = (): void => {
    if (stopped || child) return;
    holding = false;
    const proc = spawn(
      shell,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script],
      { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true },
    );
    child = proc;
    proc.stdout?.setEncoding('utf8');
    proc.stdout?.on('data', (chunk: string) => {
      if (holding || !chunk.includes('holding')) return;
      holding = true;
      failures = 0;
      console.log('[power] holding a power request; Windows will not sleep while the host runs');
    });
    let finished = false;
    const giveUp = (why: string): void => {
      if (finished) return;
      finished = true;
      if (child === proc) child = null;
      if (stopped) return;
      failures += 1;
      // One line on the first failure and then every tenth, so a machine where
      // PowerShell cannot hold the request does not fill the log.
      if (failures === 1 || failures % 10 === 0) {
        console.log(`[power] keep-awake ${why}; retrying (failures ${failures})`);
      }
      schedule();
    };
    proc.on('error', (error) => giveUp(`could not start (${error.message})`));
    proc.on('exit', (code) => giveUp(`exited (${code ?? 'signal'})`));
  };

  const schedule = (): void => {
    if (stopped || retry) return;
    const wait = Math.min(5 * 60_000, POWER_RETRY_MS * Math.max(1, failures));
    retry = setTimeout(() => {
      retry = null;
      start();
    }, wait);
    retry.unref();
  };

  start();
  return () => {
    stopped = true;
    if (retry) {
      clearTimeout(retry);
      retry = null;
    }
    const proc = child;
    child = null;
    proc?.stdin?.end();
    proc?.kill();
  };
}

/**
 * Starts the periodic checks and returns a stopper. With no credentials it does
 * nothing and leaves the statuses at `off`, so a plain local server (and the test
 * suite) never touches the network or the machine's power state.
 */
export function startKeepalive(env: NodeJS.ProcessEnv = process.env): () => void {
  const url = env.SUPABASE_URL;
  const key = env.SUPABASE_KEY;
  if (!url || !key) {
    status = ABSENT;
    beat = OFF_BEAT;
    return () => {};
  }
  status = { state: 'pending', checkedAt: null, detail: 'not run yet' };
  beat = { state: 'pending', lastAt: null, detail: 'not run yet' };

  const base = url.replace(/\/+$/, '');
  const headers = { apikey: key, Authorization: `Bearer ${key}` };
  const settle = (next: Omit<KeepaliveStatus, 'checkedAt'>): void => {
    status = { ...next, checkedAt: new Date().toISOString() };
  };
  const fail = (error: unknown): void => {
    settle({ state: 'failing', detail: `could not reach Supabase (${(error as Error).message})` });
  };
  const ask = (path: string): Promise<Response> =>
    fetch(`${base}${path}`, { headers, signal: AbortSignal.timeout(15_000) });

  const check = async (): Promise<void> => {
    let table: Response;
    try {
      table = await ask('/rest/v1/keepalive?select=id&limit=1');
    } catch (error) {
      fail(error);
      return;
    }

    if (table.ok) {
      // A query that RLS filters to zero rows is still a query, so the state is
      // right either way; the wording stays "queried", not "read a row".
      settle({ state: 'ok', detail: 'queried public.keepalive' });
      return;
    }
    if (table.status !== 404) {
      // 404 is the expected "table not created yet", so it falls through to the
      // heartbeat. Anything else is a real problem worth reporting as such.
      settle({
        state: 'failing',
        detail:
          table.status === 401 || table.status === 403
            ? `Supabase rejected the key (HTTP ${table.status})`
            : `Supabase answered HTTP ${table.status}`,
      });
      return;
    }

    try {
      const buckets = await ask('/storage/v1/bucket');
      if (buckets.ok) {
        settle({
          state: 'weak',
          detail:
            'storage answered, but Supabase counts user database activity; run keepalive.sql and this becomes ok',
        });
      } else {
        settle({ state: 'failing', detail: `Storage answered HTTP ${buckets.status}` });
      }
    } catch (error) {
      fail(error);
    }
  };

  /** Log only when the state changes, so a minute-by-minute write is quiet. */
  const announce = (next: HeartbeatStatus): void => {
    if (next.state !== beat.state) console.log(`[heartbeat] ${next.state}: ${next.detail}`);
    beat = next;
  };

  const write = async (): Promise<void> => {
    const at = new Date().toISOString();
    try {
      const response = await fetch(`${base}/rest/v1/heartbeat`, {
        method: 'POST',
        headers: {
          ...headers,
          'content-type': 'application/json',
          // One row, rewritten: insert id 1, or update it if it is already there.
          prefer: 'resolution=merge-duplicates',
        },
        body: JSON.stringify({
          id: 1,
          seen_at: at,
          build: BUILD_ID,
          protocol: PROTOCOL_VERSION,
          uptime_sec: Math.round(process.uptime()),
        }),
        signal: AbortSignal.timeout(8_000),
      });
      if (response.ok) {
        announce({ state: 'ok', lastAt: at, detail: 'wrote public.heartbeat' });
        return;
      }
      announce({
        state: 'failing',
        lastAt: beat.lastAt,
        detail:
          response.status === 404
            ? 'no public.heartbeat table; run heartbeat.sql'
            : response.status === 401 || response.status === 403
              ? `Supabase rejected the key (HTTP ${response.status})`
              : `Supabase answered HTTP ${response.status}`,
      });
    } catch (error) {
      announce({
        state: 'failing',
        lastAt: beat.lastAt,
        detail: `could not reach Supabase (${(error as Error).message}`,
      });
    }
  };

  // One early check, so /health says something true within the first seconds of
  // a reboot rather than "pending" until the first four-hour mark.
  const first = setTimeout(() => void check(), FIRST_CHECK_MS);
  const every = setInterval(() => void check(), EVERY_MS);
  const firstBeat = setTimeout(() => void write(), FIRST_BEAT_MS);
  const everyBeat = setInterval(() => void write(), BEAT_EVERY_MS);
  const stopPower = holdPowerAwake();
  // Neither job may be the reason the process stays up.
  first.unref();
  every.unref();
  firstBeat.unref();
  everyBeat.unref();
  return () => {
    clearTimeout(first);
    clearInterval(every);
    clearTimeout(firstBeat);
    clearInterval(everyBeat);
    stopPower();
  };
}
