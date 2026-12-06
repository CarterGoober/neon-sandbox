/**
 * Keeps a Free Supabase project from being paused for inactivity.
 *
 * The relay only uses Realtime broadcasts, which are ephemeral and never touch
 * Postgres, so a week without a duel can pause the project that hosted the last
 * one. One small read a few times a day is the kind of database activity the
 * pause check looks for.
 *
 * The result is reported in /health as well as the log, because a keepalive that
 * silently fails looks exactly like a working one right up until the project
 * pauses: "no such table" is otherwise only visible to whoever reads the log.
 */
const FIRST_CHECK_MS = 5_000;
const EVERY_MS = 4 * 60 * 60 * 1000;

export interface KeepaliveStatus {
  /** off: no credentials. pending: not run yet. ok: a row was read. failing. */
  state: 'off' | 'pending' | 'ok' | 'failing';
  /** When the last check finished, ISO-8601, or null before the first one. */
  checkedAt: string | null;
  /** One line explaining the state; safe to show to an operator. */
  detail: string;
}

let status: KeepaliveStatus = {
  state: 'off',
  checkedAt: null,
  detail: 'no SUPABASE_URL/SUPABASE_KEY in the environment',
};

/** The current status, for a health probe. Never does any work. */
export function keepaliveStatus(): KeepaliveStatus {
  return status;
}

/**
 * Starts the periodic read and returns a stopper. With no credentials it does
 * nothing and leaves the status at `off`, so a plain local server (and the test
 * suite) never touches the network.
 */
export function startKeepalive(env: NodeJS.ProcessEnv = process.env): () => void {
  const url = env.SUPABASE_URL;
  const key = env.SUPABASE_KEY;
  if (!url || !key) return () => {};

  status = { state: 'pending', checkedAt: null, detail: 'not run yet' };

  const check = async (): Promise<void> => {
    const endpoint = `${url.replace(/\/+$/, '')}/rest/v1/keepalive?select=id&limit=1`;
    try {
      const response = await fetch(endpoint, {
        headers: { apikey: key, Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(15_000),
      });
      const checkedAt = new Date().toISOString();
      if (response.ok) {
        status = { state: 'ok', checkedAt, detail: 'read a row from public.keepalive' };
      } else if (response.status === 404) {
        status = {
          state: 'failing',
          checkedAt,
          detail: 'public.keepalive is missing; run the SQL in HOSTING.txt',
        };
      } else if (response.status === 401 || response.status === 403) {
        status = { state: 'failing', checkedAt, detail: `Supabase rejected the key (HTTP ${response.status})` };
      } else {
        status = { state: 'failing', checkedAt, detail: `Supabase answered HTTP ${response.status}` };
      }
    } catch (error) {
      status = {
        state: 'failing',
        checkedAt: new Date().toISOString(),
        detail: `could not reach Supabase (${(error as Error).message})`,
      };
    }
  };

  const first = setTimeout(() => void check(), FIRST_CHECK_MS);
  const every = setInterval(() => void check(), EVERY_MS);
  // A keepalive must never be the reason the process stays up.
  first.unref();
  every.unref();
  return () => {
    clearTimeout(first);
    clearInterval(every);
  };
}
