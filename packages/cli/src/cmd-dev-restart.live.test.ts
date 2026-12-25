// `x dev` as a real, supervised process: a save that no re-import can serve — a slice's service
// under the query that imports it, the query DEFINING a primitive — is served by a fresh child on
// the same port. A `live` test for the reason `cmd-dev.live.test.ts` gives: it spawns `x dev` and
// boots an embedded Postgres, twice. Until 22.12 the process logged "reloaded" and kept serving the
// first service until someone restarted it by hand (one adopter, 2026-09-29).

import { afterEach, describe, expect, test } from 'bun:test';
import { rm } from 'node:fs/promises'; // why: Bun has no recursive remove, only a per-file delete.
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { join } from 'node:path';
import { allowHost } from '@ultimat3/testing';
import { descendantsOf, leftovers, pump, reap, reapIn, waitFor } from './dev-live-fixture';
import { processRoot } from './process-root-fixture';

/** Two boots of embedded Postgres, the queue and the HTTP role — explicit, and generous. */
const TIMEOUT_MS = 120_000;
const ROOT = processRoot(join(import.meta.dir, '..', '.dev-restart-fixture'));
const BIN = join(import.meta.dir, 'bin.ts');
const SERVICE = 'apps/web/app/greet/service.ts';

const FILES: Readonly<Record<string, string>> = {
  'package.json': JSON.stringify({ name: 'dev-restart-fixture', version: '1.0.0' }),
  // Its own repository, so the watcher's ignore walk stops here (see `cmd-dev-fixture.ts`).
  '.git/HEAD': 'ref: refs/heads/main\n',
  'app.config.ts': `import { defineConfig } from '@ultimat3/core';
export const config = defineConfig({ name: 'dev-restart-fixture' });
`,
  [SERVICE]: `export const greeting = (): string => 'greeting one';
`,
  'apps/web/app/greet/queries.ts': `import { allow } from '@ultimat3/policy';
import { from, query, t } from '@ultimat3/query';
import { greeting } from './service';
export const greetingRead = query({
  input: t.object({}),
  policy: allow('public'),
  sql: () => from<{ id: string; text: string }>('greetings', () => [{ id: '1', text: greeting() }]).orderBy('id'),
});
`,
  'apps/web/app/greet/page.tsx': `import { defineRoute } from '@ultimat3/render';
import { greetingRead } from './queries';
export const config = defineRoute({
  render: 'ssr',
  hydrate: 'never',
  offline: 'runtime',
  budget: { js: '0kb' },
  load: () => greetingRead({}),
  meta: () => ({ title: 'Greet', description: 'A page whose slice service is edited' }),
});
export function Page(props: { readonly data: readonly { readonly text: string }[] }) {
  return <main><p>{props.data[0]?.text}</p></main>;
}
`,
};

/** The page's body, or `''` while the port is between two children. */
const body = async (url: string): Promise<string> => {
  try {
    return await (await fetch(url)).text();
  } catch {
    return '';
  }
};

/** Binds `port` as soon as it is free and holds it for `ms`; `true` once it is given back. */
const takeAndKeep = async (port: number, ms: number): Promise<boolean> => {
  for (;;) {
    try {
      const other = Bun.serve({ port, hostname: 'localhost', fetch: () => new Response('other') });
      // real-clock: the next child boots on its own time while the port is somebody else's
      await Bun.sleep(ms);
      await other.stop(true);
      return true;
    } catch {
      // real-clock: the first child still serves on it, until its drain is over
      await Bun.sleep(5);
    }
  }
};

// A timed-out test never reaches its `finally`; this is what still reaps its children.
afterEach(async () => {
  await reapIn(ROOT);
});

describe('x dev restarts on a save it cannot serve in process', () => {
  test(
    'an edited slice service is served by a fresh child, on the port the first one printed',
    async () => {
      await rm(ROOT, { recursive: true, force: true });
      for (const [path, contents] of Object.entries(FILES))
        await Bun.write(join(ROOT, path), contents);
      // `--port 0`: the first child takes a port from the kernel, and the second binds that one.
      // Its own scrape port, and an EPHEMERAL one (`METRICS_PORT=0`): the default 9090 may be a
      // developer's running `x dev`, and a port probed free and then released here is one the
      // kernel could hand to `--port 0` next — the X_PORT_IN_USE this test once
      // failed on. A port the kernel picks while the web port is held can never equal it.
      const child = Bun.spawn(['bun', BIN, 'dev', '--port', '0', '--json'], {
        cwd: ROOT,
        env: { ...Bun.env, METRICS_PORT: '0' },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const output = pump(child.stdout);
      const logs = pump(child.stderr);
      let port: number | undefined;
      const started = new Set<number>();
      try {
        const first = await waitFor(output, '"command":"dev"');
        const url = /"url":"([^"]+)"/.exec(first)?.[1];
        if (url === undefined) return expect.unreachable(`no url in ${first}`);
        port = Number(new URL(url).port);
        for (const pid of descendantsOf(child.pid)) started.add(pid);
        allowHost(new URL(url).host);
        expect(await body(`${url}/greet`)).toContain('greeting one');

        // Somebody takes the port the moment the first child lets it go, and keeps it for longer
        // than the next one needs to reach it (#1893): that child waits, it never ends `x dev`.
        const between = takeAndKeep(port, 3_000);
        await Bun.write(join(ROOT, SERVICE), FILES[SERVICE]?.replace('one', 'two') ?? '');
        // The verdict is what the port SERVES, never which `restarting:` line came first: the wait
        // was `waitFor(logs, 'restarting:')` then `toContain(SERVICE)`, so any earlier restart line
        // satisfied it and the assertion failed at once (run 40323842229, 4.6 s). Reproduced by
        // holding a restart for queries.ts open before the edit — and then the child booted after
        // it reads the edit, so no line names the service at all. Which file a restart names is
        // `restartReason`'s unit test (`dev-supervisor.test.ts`).
        let served = '';
        while (!served.includes('greeting two')) {
          // real-clock: the restarted child boots an embedded Postgres on its own time
          await Bun.sleep(100);
          served = await body(`${url}/greet`);
        }
        expect(served).toContain('greeting two');
        expect(await between).toBe(true);
        // Served by a fresh child: an in-process re-import prints no restart line.
        expect(logs.seen()).toContain('restarting: ');
        for (const pid of descendantsOf(child.pid)) started.add(pid);
        // The supervisor is still the process the terminal holds, and a signal to it stops both.
        expect(child.exitCode).toBeNull();
        child.kill('SIGINT');
        expect(await child.exited).toBe(0);
      } finally {
        // Every child the supervisor started, and the supervisor — the supervisor alone was what
        // this SIGKILLed, and its children then ran for hours under init with this root deleted.
        await reap([child.pid, ...started, ...descendantsOf(child.pid)]);
        await rm(ROOT, { recursive: true, force: true });
        expect(await leftovers(ROOT, port)).toEqual({ pids: [], port: false });
      }
    },
    TIMEOUT_MS,
  );
});
