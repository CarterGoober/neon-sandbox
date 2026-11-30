// --- Hardening: health, static containment, per-address caps, heartbeat, SIGTERM ---

interface RawSocket {
  ws: WebSocket;
  opened: boolean;
  closed: { code: number; reason: string } | null;
}

/** A socket with no game protocol on top, used to test transport-level behaviour. */
function openRaw(port: number, headers: Record<string, string> = {}): Promise<RawSocket> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers });
    const conn: RawSocket = { ws, opened: false, closed: null };
    ws.on('open', () => {
      conn.opened = true;
      resolve(conn);
    });
    ws.on('close', (code, reason) => {
      conn.closed = { code, reason: String(reason) };
      resolve(conn);
    });
    ws.on('error', () => resolve(conn));
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true;
    await wait(20);
  }
  return predicate();
}

/** Runs a block with temporary environment settings, then restores them. */
async function withEnv<T>(vars: Record<string, string>, run: () => Promise<T>): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(vars)) {
    saved.set(key, process.env[key]);
    process.env[key] = value;
  }
  try {
    return await run();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** An HTTP request with the exact path given, bypassing client-side URL cleanup. */
function rawGet(
  port: number,
  path: string,
): Promise<{ status: number; body: string; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolve, reject) => {
    const req = httpGet(
      { host: '127.0.0.1', port, path, headers: { connection: 'close' } },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          body += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
      },
    );
    req.on('error', reject);
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = netServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

// --- Health endpoint and static containment ---
{
  const root = await mkdtemp(join(tmpdir(), 'neon-static-'));
  await writeFile(join(root, 'index.html'), '<!doctype html><title>SHELL</title>');
  await writeFile(join(root, 'app.js'), 'console.log("app");');
  const secret = `neon-secret-${randomBytes(4).toString('hex')}.txt`;
  await writeFile(join(dirname(root), secret), 'TOP SECRET outside the static root');

  const server = await startServer(0, { staticDir: root });
  try {
    const health = await rawGet(server.port, '/health');
    const body = JSON.parse(health.body) as Record<string, unknown>;
    check(
      'health endpoint reports a live protocol',
      health.status === 200 &&
        body.status === 'ok' &&
        body.protocol === PROTOCOL_VERSION &&
        typeof body.uptimeSec === 'number',
      `${health.status} ${health.body}`,
    );
    check(
      'health response is never cached',
      health.headers['cache-control'] === 'no-store',
      `cache-control ${String(health.headers['cache-control'])}`,
    );

    const shell = await rawGet(server.port, '/');
    const route = await rawGet(server.port, '/practice/somewhere?x=1');
    const asset = await rawGet(server.port, '/app.js');
    check(
      'the client shell is served with an SPA fallback',
      shell.status === 200 &&
        shell.body.includes('SHELL') &&
        route.status === 200 &&
        route.body.includes('SHELL'),
      `root ${shell.status}, route ${route.status}`,
    );
    check(
      'built assets keep their content type',
      asset.status === 200 &&
        String(asset.headers['content-type']).startsWith('text/javascript'),
      `${asset.status} ${String(asset.headers['content-type'])}`,
    );

    const attempts = [
      `/../${secret}`,
      `/%2e%2e/${secret}`,
      `/..%2f${secret}`,
      `/%2e%2e%2f${secret}`,
      `/%2e%2e%2f%2e%2e%2f${secret}`,
    ];
    const escapes: Array<{ path: string; status: number; body: string }> = [];
    for (const path of attempts) {
      const res = await rawGet(server.port, path);
      escapes.push({ path, status: res.status, body: res.body });
    }
    check(
      'static paths cannot escape the client build',
      escapes.every((r) => !r.body.includes('TOP SECRET') && !r.body.includes('root:')),
      escapes.map((r) => `${r.path} -> ${r.status}`).join(', '),
    );

    const live = await openRaw(server.port);
    await wait(150);
    const counted = JSON.parse((await rawGet(server.port, '/health')).body) as Record<string, number>;
    check(
      'health counts live connections',
      counted.connections === 1 && counted.sessions === 0,
      `connections ${counted.connections}, sessions ${counted.sessions}`,
    );
    live.ws.close();
  } finally {
    await server.close();
  }
}

// --- Per-address connection and queue caps (behind a proxy) ---
await withEnv(
  {
    TRUST_PROXY: '1',
    MAX_CONNECTIONS_PER_IP: '2',
    MAX_QUEUED_PER_IP: '1',
    MAX_QUEUE: '50',
    HEARTBEAT_MS: '60000',
  },
  async () => {
    const server = await startServer(0);
    try {
      const one = await openRaw(server.port, { 'x-forwarded-for': '203.0.113.7' });
      const two = await openRaw(server.port, { 'x-forwarded-for': '203.0.113.7' });
      const three = await openRaw(server.port, { 'x-forwarded-for': '203.0.113.7' });
      await waitFor(() => three.closed !== null || !three.opened, 1500);
      const other = await openRaw(server.port, { 'x-forwarded-for': '198.51.100.9' });
      const otherOpen = await waitFor(() => other.opened && other.closed === null, 400);
      check(
        'per-address connection cap rejects the surplus socket',
        three.closed?.code === 1008 && two.closed === null && one.closed === null,
        `surplus ${three.closed ? `closed ${three.closed.code}` : 'still open'}, kept ${one.closed ? 'closed' : 'open'}`,
      );
      check(
        'a different address still gets in',
        otherOpen,
        other.closed ? `closed ${other.closed.code}` : other.opened ? 'open' : 'blocked',
      );

      const queuedA = await connect(server.port, 'QUEUEA', undefined, '192.0.2.11');
      const queuedB = await connect(server.port, 'QUEUEB', undefined, '192.0.2.11');
      send(queuedA, { t: 'queue' });
      await wait(150);
      send(queuedB, { t: 'queue' });
      const rejected = await waitFor(() => queuedB.errors.length > 0, 1500);
      const queuedC = await connect(server.port, 'QUEUEC', undefined, '192.0.2.12');
      send(queuedC, { t: 'queue' });
      await wait(250);
      check(
        'per-address queue cap rejects a second waiting session',
        rejected && queuedB.errors.some((e) => /queued connections/i.test(e)) && queuedA.errors.length === 0,
        queuedB.errors.join(' | ') || 'no error',
      );
      check(
        'another address can still queue and pair',
        queuedC.errors.length === 0 && queuedC.info !== null,
        queuedC.info ? `paired as ${queuedC.info.opponent.name}` : 'never matched',
      );

      for (const client of [one, two, other]) client.ws.close();
      queuedA.ws.close();
      queuedB.ws.close();
      queuedC.ws.close();
    } finally {
      await server.close();
    }
  },
);

// --- Without TRUST_PROXY the header is ignored, so it cannot be spoofed ---
await withEnv({ TRUST_PROXY: '', MAX_CONNECTIONS_PER_IP: '1', HEARTBEAT_MS: '60000' }, async () => {
  const server = await startServer(0);
  try {
    const first = await openRaw(server.port, { 'x-forwarded-for': '203.0.113.50' });
    const second = await openRaw(server.port, { 'x-forwarded-for': '203.0.113.51' });
    await waitFor(() => second.closed !== null || !second.opened, 1500);
    check(
      'a spoofed X-Forwarded-For cannot lift the cap',
      second.closed?.code === 1008 && first.closed === null,
      second.closed ? `second closed ${second.closed.code}` : 'second stayed open',
    );
    first.ws.close();
    second.ws.close();
  } finally {
    await server.close();
  }
});

// --- Ping timeout: a peer that stops answering pings is dropped ---
await withEnv({ HEARTBEAT_MS: '150', SHUTDOWN_GRACE_MS: '200' }, async () => {
  const server = await startServer(0);
  try {
    // Raw TCP that completes the upgrade and then never answers a ping frame.
    const silent = netConnect(server.port, '127.0.0.1');
    silent.setEncoding('utf8');
    // Consume frames without answering: a paused stream never reports the close.
    silent.on('data', () => undefined);
    silent.on('error', () => undefined);
    let silentClosed = false;
    silent.on('close', () => {
      silentClosed = true;
    });
    silent.write(
      'GET /ws HTTP/1.1\r\n' +
        `Host: 127.0.0.1:${server.port}\r\n` +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
        'Sec-WebSocket-Version: 13\r\n\r\n',
    );
    const dropped = await waitFor(() => silentClosed, 4000);
    silent.destroy();

    const healthy = await openRaw(server.port);
    await wait(600);
    check(
      'a peer that never answers a ping is dropped',
      dropped,
      dropped ? 'silent socket closed' : 'silent socket survived 4s',
    );
    check(
      'a peer that answers pings stays connected',
      healthy.opened && healthy.closed === null,
      healthy.closed ? `closed ${healthy.closed.code}` : 'open after 4 heartbeats',
    );
    healthy.ws.close();
  } finally {
    await server.close();
  }
});

// --- SIGTERM: a spawned server drains, says goodbye, and exits 0 ---
{
  const port = await freePort();
  const child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: String(port), HEARTBEAT_MS: '60000', TRUST_PROXY: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    output += chunk;
  });
  child.stderr.on('data', (chunk: string) => {
    output += chunk;
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on('exit', (code, signal) => resolve({ code, signal }));
  });

  const started = await waitFor(() => output.includes('Neon Sandbox server on'), 20_000);
  let healthOk = false;
  if (started) {
    try {
      const res = await rawGet(port, '/health');
      healthOk = res.status === 200 && res.body.includes('"status":"ok"');
    } catch {
      healthOk = false;
    }
  }
  const client = started ? await openRaw(port) : null;
  const player = started ? await connect(port, 'SIGTERM') : null;
  if (player) send(player, { t: 'queue' });

  child.kill('SIGTERM');
  const closed = client ? await waitFor(() => client.closed !== null, 6000) : false;
  const stop = await Promise.race([exited, wait(8000).then(() => null)]);
  if (stop === null) child.kill('SIGKILL');

  check(
    'a spawned server answers health before shutdown',
    started && healthOk,
    started ? `health ${healthOk ? 'ok' : 'unreachable'}` : 'never logged a listening port',
  );
  check(
    'SIGTERM sends a going-away close to clients',
    closed && client?.closed?.code === 1001,
    client?.closed ? `close ${client.closed.code} ${client.closed.reason}` : 'client left hanging',
  );
  check(
    'SIGTERM exits cleanly',
    stop !== null && stop.code === 0,
    stop === null ? 'no exit within 8s' : `exit ${String(stop.code)} (${String(stop.signal)})`,
  );
}

