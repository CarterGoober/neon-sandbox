/**
 * Keeps a Free Supabase project from being paused for inactivity.
 *
 * The relay only uses Realtime broadcasts, which are ephemeral, so a week
 * without a duel can pause the project that hosted the last one. This process
 * asks the project for something a few times a day, which is the activity the
 * pause check looks for.
 *
 * Two ways in, because the good one needs a table nobody has created yet:
 *
 *  1. Read one row from `public.keepalive` - the cleanest signal, since it is
 *     an ordinary table read the project cannot mistake for anything else.
 *  2. If that table does not exist (404), list the Storage buckets. That is an
 *     API call the project answers, so something happens, but Supabase defines
 *     inactivity as too little *user database* activity - "a few user requests
 *     to the database each day" - and does not document a Storage call as
 *     counting. Reports of keepalives that never touch a table being ignored
 *     are common. So this path reports `weak`, never `ok`: it is a heartbeat,
 *     not protection.
 *
 * The result is reported in /health as well as the log, because a keepalive
 * that silently fails looks exactly like a working one right up until the
 * project pauses, and a keepalive that quietly does not count looks the same.
 */
const FIRST_CHECK_MS = 5_000;
const EVERY_MS = 4 * 60 * 60 * 1000;

export interface KeepaliveStatus {
  /**
   * off: no credentials. pending: not run yet. ok: a user table was read, which
   * is the documented kind of activity. weak: something answered but it is not
   * a user database request, so it may not stop a pause. failing: nothing
   * answered.
   */
  state: 'off' | 'pending' | 'ok' | 'weak' | 'failing';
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
 * Starts the periodic check and returns a stopper. With no credentials it does
 * nothing and leaves the status at `off`, so a plain local server (and the test
 * suite) never touches the network.
 */
export function startKeepalive(env: NodeJS.ProcessEnv = process.env): () => void {
  const url = env.SUPABASE_URL;
  const key = env.SUPABASE_KEY;
  if (!url || !key) return () => {};

  status = { state: 'pending', checkedAt: null, detail: 'not run yet' };

  const base = url.replace(/\/+$/, '');
  const headers = { apikey: key, Authorization: `Bearer ${key}` };
  const settle = (next: Omit<KeepaliveStatus, 'checkedAt'>): void => {
    status = { ...next, checkedAt: new Date().toISOString() };
  };
  const ask = (path: string): Promise<Response> =>
    fetch(`${base}${path}`, { headers, signal: AbortSignal.timeout(15_000) });

  const check = async (): Promise<void> => {
    try {
      const table = await ask('/rest/v1/keepalive?select=id&limit=1');
      if (table.ok) {
        settle({ state: 'ok', detail: 'read a row from public.keepalive' });
        return;
      }
      // A missing table is expected until the SQL in HOSTING.txt is run, so it
      // is not a failure on its own: the bucket list below is the fallback.
      if (table.status !== 404) {
        settle({
          state: 'failing',
          detail:
            table.status === 401 || table.status === 403
              ? `Supabase rejected the key (HTTP ${table.status})`
              : `Supabase answered HTTP ${table.status}`,
        });
        return;
      }
    } catch (error) {
      settle({ state: 'failing', detail: `could not reach Supabase (${(error as Error).message})` });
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
      settle({ state: 'failing', detail: `could not reach Supabase (${(error as Error).message})` });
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
