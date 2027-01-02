// The e2e app's process half against a real child — a fixture root whose `apps/web/server.ts` is a
// dozen lines of `Bun.serve`, so the spawn, the readiness poll, the restart-as-deploy and the
// refusal all run for real without a database. The database half is `e2e-app.test.ts`'s.

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
// why: Bun has no mkdtemp and no recursive remove.
import { mkdtempSync, rmSync } from 'node:fs';
// why: the fixture's state is read back over HTTP, and inside `bun test` the testing preload
// SEALS `fetch` — `node:http` is the unsealed door the spawner itself uses.
import { get } from 'node:http';
// why: Bun exposes no tmpdir() — only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path API — nothing native joins a path.
import { join } from 'node:path';
import { answersReady, E2E_APP_STOP_MS, inherited, READY_PROBE_MS, spawnE2eApp } from './e2e-spawn';

/** Answers `/readyz`, and `/env` with what it was spawned with — the facts a test can read. */
const SERVER = `
const port = Number(process.env.PORT);
// Another process took the port between the ask and the bind, the first time only: Bun's own words.
const clashOnce = process.env.CLASH_ONCE;
if (clashOnce !== undefined && !(await Bun.file(clashOnce).exists())) {
  await Bun.write(clashOnce, String(port));
  console.error('error: Failed to start server. Is port ' + port + ' in use?');
  process.exit(1);
}
if (process.env.CRASH === '1') { console.error('boom: the fixture refused to start'); process.exit(3); }
if (process.env.IGNORE_TERM === '1') process.on('SIGTERM', () => console.error('SIGTERM ignored'));
Bun.serve({ port, fetch(req) {
  const path = new URL(req.url).pathname;
  // Accepts the connection and never answers: an app wedged in its boot.
  if (path === '/readyz' && process.env.HANG === '1') return new Promise(() => {});
  if (path === '/readyz') return new Response('ok');
  if (path === '/shout') { console.error('X_FIXTURE_LOUD: what the server said'); return new Response('ok'); }
  if (path === '/env') return Response.json({
    node: process.env.NODE_ENV ?? null, env: process.env.ULTIMATE_ENV ?? null,
    app: process.env.APP_URL ?? null, role: process.env.ROLE ?? null,
    build: process.env.BUILD_ID ?? null, extra: process.env.EXTRA ?? null,
    metrics: process.env.METRICS_PORT ?? null,
  });
  return new Response('nope', { status: 404 });
} });
`;

let root = '';

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'x-e2e-spawn-'));
  await Bun.write(join(root, 'apps/web/server.ts'), SERVER);
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const readJson = (url: string): Promise<Record<string, unknown>> =>
  new Promise((resolve, reject) => {
    get(url, (response) => {
      let body = '';
      response.on('data', (chunk: Buffer) => {
        body += chunk.toString();
      });
      response.on('end', () => resolve(JSON.parse(body) as Record<string, unknown>));
    }).on('error', reject);
  });

describe('spawnE2eApp', () => {
  test('a port taken between the ask and the bind boots the app again on fresh ports', async () => {
    const marker = join(root, 'clashed-on');
    const app = await spawnE2eApp({
      root,
      mode: 'serve',
      env: { CLASH_ONCE: marker },
      readyTimeoutMs: 20_000,
    });
    try {
      const lost = await Bun.file(marker).text();
      expect(lost).not.toBe('');
      expect(app.base).not.toBe(`http://localhost:${lost}`);
      expect((await readJson(`${app.base}/env`))['role']).toBe('web');
    } finally {
      await app.stop();
    }
  }, 60_000);

  test('answers once /readyz does, as a development app reachable at its own APP_URL', async () => {
    const app = await spawnE2eApp({
      root,
      mode: 'serve',
      env: { EXTRA: 'from-the-caller' },
      readyTimeoutMs: 20_000,
    });
    try {
      const seen = await readJson(`${app.base}/env`);
      // `NODE_ENV=test` from `bun test` must not reach the app: it turned dev-only seams off.
      expect(seen['node']).toBeNull();
      expect(seen['env']).toBe('development');
      expect(seen['app']).toBe(app.base);
      expect(seen['role']).toBe('web');
      expect(seen['extra']).toBe('from-the-caller');
      // Its own scrape port, never the fixed default a second app would collide on.
      expect(seen['metrics']).not.toBe('9090');
      expect(seen['metrics']).not.toBeNull();
    } finally {
      await app.stop();
    }
  }, 30_000);

  test('restart is a deploy: the same origin, answering with the new environment', async () => {
    const app = await spawnE2eApp({ root, mode: 'serve', env: {}, readyTimeoutMs: 20_000 });
    try {
      expect((await readJson(`${app.base}/env`))['build']).toBeNull();
      await app.restart({ BUILD_ID: 'b2' });
      expect((await readJson(`${app.base}/env`))['build']).toBe('b2');
    } finally {
      await app.stop();
      // Idempotent: a second stop is a no-op, not a throw.
      await app.stop();
    }
  }, 30_000);

  // A live-path bug fails a browser assertion; the server's side of it was visible only by
  // re-running the app by hand. The spawned app's log is kept, bounded, for a failing test to carry.
  test('log() answers what the app printed while it ran', async () => {
    const app = await spawnE2eApp({ root, mode: 'serve', env: {}, readyTimeoutMs: 20_000 });
    try {
      await readJson(`${app.base}/env`);
      await new Promise<void>((resolve) => {
        get(`${app.base}/shout`, (response) => {
          response.resume();
          response.on('end', resolve);
        });
      });
      // The pipe is drained in the background. 200 turns of this loop are over in a millisecond.
      for (let look = 0; look < 1_000 && !app.log().includes('X_FIXTURE_LOUD'); look += 1) {
        // real-clock: the child writes its line on its own time, after its answer went out
        await Bun.sleep(10);
      }
      expect(app.log()).toContain('X_FIXTURE_LOUD: what the server said');
    } finally {
      await app.stop();
    }
  }, 30_000);

  // `stopped` stayed true through a restart, so the respawned child was one no later stop() could
  // kill — it outlived the test. A stopped app is finished: restart refuses, and spawns nothing.
  test('restart after stop is refused, and no process is left behind', async () => {
    const app = await spawnE2eApp({ root, mode: 'serve', env: {}, readyTimeoutMs: 20_000 });
    await app.stop();

    const error = await app.restart({ BUILD_ID: 'b2' }).catch((e: unknown) => e);

    expect(error).toBeUltimateError('X_INVARIANT');
    expect(await readJson(`${app.base}/env`).catch(() => 'nothing listening')).toBe(
      'nothing listening',
    );
  }, 30_000);

  test('an app that dies before it is ready is X_E2E_APP_FAILED, carrying its own output', async () => {
    const error = await spawnE2eApp({
      root,
      mode: 'serve',
      env: { CRASH: '1' },
      readyTimeoutMs: 20_000,
    }).catch((e: unknown) => e);

    expect(error).toBeUltimateError('X_E2E_APP_FAILED');
    expect((error as { cause: string }).cause).toContain('/readyz');
    expect((error as { cause: string }).cause).toContain('boom: the fixture refused to start');
  }, 30_000);

  test('stop is bounded: an app that ignores SIGTERM is killed after the grace, never awaited forever', async () => {
    const app = await spawnE2eApp({
      root,
      mode: 'serve',
      env: { IGNORE_TERM: '1' },
      readyTimeoutMs: 20_000,
      termGraceMs: 200,
    });
    const began = performance.now();

    await app.stop();

    expect(performance.now() - began).toBeLessThan(5_000);
    expect(await readJson(`${app.base}/env`).catch(() => 'nothing listening')).toBe(
      'nothing listening',
    );
  }, 30_000);

  test('the readiness deadline is wall-clock time, not a count of polls that each wait a probe', async () => {
    const began = performance.now();
    const error = await spawnE2eApp({
      root,
      mode: 'serve',
      env: { HANG: '1' },
      readyTimeoutMs: 1_000,
    }).catch((e: unknown) => e);

    expect(error).toBeUltimateError('X_E2E_APP_FAILED');
    // One deadline, one probe past it at most, and the stop of an app that answers SIGTERM.
    expect(performance.now() - began).toBeLessThan(1_000 + READY_PROBE_MS + 1_000);
  }, 30_000);

  // Review #1796: both ends shared one reply slot, so the restart's end waited out its whole budget
  // after the stop, then respawned through the supervisor the stop had closed.
  test('stop() during a restart ends the app once: the restart is refused at once, nothing respawned', async () => {
    const app = await spawnE2eApp({
      root,
      mode: 'serve',
      env: { IGNORE_TERM: '1' },
      readyTimeoutMs: 20_000,
      termGraceMs: 300,
    });
    const began = performance.now();
    const restarting = app.restart({ BUILD_ID: 'b2' }).catch((e: unknown) => e);
    // real-clock: the restart's end is in flight in the supervisor, on the OS's clock.
    await Bun.sleep(50);
    await app.stop();
    const refused = await restarting;

    expect(refused).toBeUltimateError('X_INVARIANT');
    expect((refused as { cause: string }).cause).toContain('overtaken by stop()');
    // One grace and its kill — never the end's whole budget a second time.
    expect(performance.now() - began).toBeLessThan(3_000);
    expect(await readJson(`${app.base}/env`).catch(() => 'nothing listening')).toBe(
      'nothing listening',
    );
  }, 30_000);

  // Review #1797: two overlapping restarts resumed from the one shared end() and both spawned on
  // the same port — one lost the bind and refused, the other's child was overwritten untracked.
  test('overlapping restarts are deploys in order: both resolve, the last one is what answers', async () => {
    const app = await spawnE2eApp({ root, mode: 'serve', env: {}, readyTimeoutMs: 20_000 });
    try {
      const deploys = await Promise.allSettled([
        app.restart({ BUILD_ID: 'b2' }),
        app.restart({ BUILD_ID: 'b3' }),
      ]);

      expect(deploys.map((deploy) => deploy.status)).toEqual(['fulfilled', 'fulfilled']);
      expect((await readJson(`${app.base}/env`))['build']).toBe('b3');
    } finally {
      await app.stop();
    }
    expect(await readJson(`${app.base}/env`).catch(() => 'nothing listening')).toBe(
      'nothing listening',
    );
  }, 30_000);

  test("the stop budget covers the app's own drain at its defaults, then the kill", () => {
    expect(E2E_APP_STOP_MS).toBeGreaterThan(25_000);
  });
});

// `x dev` binds `localhost`, and in a container whose only IPv6 address is `::1` that is `::1` alone,
// while `node:http` given the name dials `127.0.0.1` alone: a 200 to `curl`, "never ready" here.
describe('unit · the readiness probe asks every address localhost may be', () => {
  const V4 = '127.0.0.1';
  const V6 = '::1';
  const listening: { stop(closeActive?: boolean): unknown }[] = [];
  afterEach(() => {
    for (const server of listening.splice(0)) server.stop(true);
  });
  const answer = (hostname: string, port: number, status: number, seen: string[] = []): number => {
    const server = Bun.serve({
      hostname,
      port,
      fetch(request) {
        seen.push(`${request.headers.get('host') ?? ''}${new URL(request.url).pathname}`);
        return new Response('', { status });
      },
    });
    listening.push(server);
    return server.port ?? 0;
  };
  const noV6 = !(() => {
    try {
      Bun.serve({ hostname: V6, port: 0, fetch: () => new Response() }).stop(true);
      return true;
    } catch {
      return false;
    }
  })();

  test('an app on 127.0.0.1 alone is ready, asked for by the name it serves', async () => {
    const seen: string[] = [];
    const port = answer(V4, 0, 200, seen);
    expect(await answersReady(port)).toBe(true);
    expect(seen).toEqual([`localhost:${String(port)}/readyz`]);
  });

  test.skipIf(noV6)('an app on ::1 alone is ready, asked for by the same name', async () => {
    const seen: string[] = [];
    const port = answer(V6, 0, 200, seen);
    expect(await answersReady(port)).toBe(true);
    expect(seen).toEqual([`localhost:${String(port)}/readyz`]);
  });

  /** The app on one address and a stranger on the other. The port the system gives is free on the first alone. */
  const onBoth = (app: string, other: string): number => {
    for (let tries = 0; tries < 20; tries += 1) {
      const port = answer(app, 0, 200);
      try {
        answer(other, port, 503);
        return port;
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'EADDRINUSE'))
          throw error;
      }
    }
    return expect.unreachable('twenty ports, and each was taken on the other address');
  };

  // Red on any dual-stack machine with a probe that dials the name: it takes the first answer.
  test.skipIf(noV6)('whichever address the app is on, the other one never hides it', async () => {
    for (const [app, other] of [
      [V4, V6],
      [V6, V4],
    ] as const) {
      const port = onBoth(app, other);
      expect({ app, ready: await answersReady(port) }).toEqual({ app, ready: true });
    }
  });

  test('nobody listening, or an app that says 503, is not ready', async () => {
    const port = answer(V4, 0, 503);
    expect(await answersReady(port)).toBe(false);
    // Port 1: nobody listens there. One let go a moment ago is anybody's to take.
    expect(await answersReady(1)).toBe(false);
  });
});

// #674: the harness boots the app on a THROWAWAY state directory, and an exported DATABASE_URL (a
// developer's integration-test Postgres) rode along — `x db reset` refused the external database
// and the whole e2e step went red for a reason the change under test had nothing to do with.
describe('unit · the environment an e2e app inherits', () => {
  const KEYS = ['DATABASE_URL', 'S3_ENDPOINT', 'EXTRA_KEPT'] as const;
  const saved = new Map(KEYS.map((key) => [key, Bun.env[key]]));
  afterAll(() => {
    for (const key of KEYS) {
      const value = saved.get(key);
      if (value === undefined) delete Bun.env[key];
      else Bun.env[key] = value;
    }
  });

  test('the bindings the state directory owns are dropped; everything else rides along', () => {
    Bun.env['DATABASE_URL'] = 'postgres://dev:dev@127.0.0.1:5432/integration';
    Bun.env['S3_ENDPOINT'] = 'http://127.0.0.1:9000';
    Bun.env['EXTRA_KEPT'] = 'kept';
    const env = inherited();
    expect(env['DATABASE_URL']).toBeUndefined();
    expect(env['S3_ENDPOINT']).toBeUndefined();
    expect(env['EXTRA_KEPT']).toBe('kept');
    expect(env['NODE_ENV']).toBeUndefined();
    expect(env['ULTIMATE_ENV']).toBe('development');
  });
});
