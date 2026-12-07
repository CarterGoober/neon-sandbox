/**
 * Keeps a Free Supabase project from being paused for inactivity.
 *
 * Supabase pauses a Free project on too little *user database* activity - "a
 * few user requests to the database each day" - and this relay never touches
 * Postgres on its own: Realtime broadcasts are ephemeral, so a week without a
 * duel can pause the project that hosted the last one. Hence one small read a
 * few times a day, which is exactly the kind of request the docs describe.
 *
 * Two ways in, because the good one needs a table nobody has created yet:
 *
 *  1. Query `public.keepalive` - a real table read, the documented signal.
 *  2. If that table does not exist (404), list the Storage buckets. That is an
 *     API call the project answers, so something happens, but it is not a user
 *     database request and Supabase does not document it as counting.
 *     Keepalives that never touch a table have been reported as ignored, so
 *     this path reports `weak`, never `ok`: it is a heartbeat, not protection.
 *
 * The result is reported in /health as well as the log, because a keepalive
 * that silently fails looks exactly like a working one right up until the
 * project pauses - and a keepalive that quietly does not count looks the same.
 */
const FIRST_CHECK_MS = 5_000;
const EVERY_MS = 4 * 60 * 60 * 1000;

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

/**
 * Starts the periodic check and returns a stopper. With no credentials it does
 * nothing and leaves the status at `off`, so a plain local server (and the test
 * suite) never touches the network.
 */
export function startKeepalive(env: NodeJS.ProcessEnv = process.env): () => void {
  const url = env.SUPABASE_URL;
  const key = env.SUPABASE_KEY;
  if (!url || !key) {
    status = ABSENT;
    return () => {};
  }

  status = { state: 'pending', checkedAt: null, detail: 'not run yet' };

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

  // One early check, so /health says something true within the first seconds of
  // a reboot rather than "pending" until the first four-hour mark.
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
