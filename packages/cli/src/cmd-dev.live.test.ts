// The one case in this package that boots `x dev` as a real process. Separate file, so its type is
// its filename: `x verify`'s `unit` step promises "pure logic — no database, no network", and a
// case that spawns a process and starts an embedded Postgres is a `live` test wherever it sits.
// It was the slowest test in the unit suite by an order of magnitude while being typed as one.

import { afterEach, describe, expect, test } from 'bun:test';
import { rm } from 'node:fs/promises'; // why: Bun has no recursive remove, only a per-file delete.
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { join } from 'node:path';
import { paced } from '@ultimat3/core/test-pace';
import { descendantsOf, leftovers, pump, reap, reapIn, waitFor } from './dev-live-fixture';
import { processRoot } from './process-root-fixture';

/**
 * Booting embedded Postgres, the queue and the HTTP role is seconds of real work, and bun's
 * default budget is 5s — close enough to this boot that a loaded machine decided whether the file
 * passed. Explicit and generous for that reason: a hang should be reported as a hang, never as a
 * boot that was 300ms slower than the runner's default. At this machine's pace (`paced`): a 2-core
 * 1.8 GHz box booting it beside the gate's static steps ran past a flat 60 s on 2026-10-19.
 */
const BOOT_TIMEOUT_MS = paced(60_000);

// `cmd-dev.test.ts` proves the app is served. This proves it is still being served a moment later.
// `dispatch` renders a `CommandResult` and `bin.ts` exits on it, so a dev server that only lives
// inside the promise `run` resolves is a dev server the exit code takes down between the line
// announcing the url and the first request to it — which is what `x dev` did. Only a real process
// can show that, so this one is spawned rather than called.
const HOLD_ROOT = processRoot(join(import.meta.dir, '..', '.dev-hold-fixture'));
const BIN = join(import.meta.dir, 'bin.ts');

/**
 * The status line `GET /healthz` answers on `port`. A loopback socket rather than `fetch`: the
 * sealed network lets a test dial this machine, and a `fetch` would need an allow-list entry this
 * file could not take back out again.
 */
function statusLine(port: number): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  let seen = '';
  Bun.connect({
    hostname: 'localhost',
    port,
    socket: {
      open: (socket) => {
        socket.write('GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
      },
      data: (socket, chunk) => {
        seen += new TextDecoder().decode(chunk);
        const line = seen.indexOf('\r\n');
        if (line === -1) return;
        resolve(seen.slice(0, line));
        socket.end();
      },
      // Settled already when a status line came; otherwise the assertion reads what did.
      close: () => resolve(`closed before a status line: ${seen}`),
      error: (_socket, error) => reject(error),
      connectError: (_socket, error) => reject(error),
    },
  }).catch(reject);
  return promise;
}

// A timed-out test never reaches its `finally`; this is what still reaps its children.
afterEach(async () => {
  await reapIn(HOLD_ROOT);
});

describe('x dev stays up until it is signalled', () => {
  test(
    'boots, keeps serving, and drains on SIGINT instead of being killed',
    async () => {
      await rm(HOLD_ROOT, { recursive: true, force: true });
      await Bun.write(
        join(HOLD_ROOT, 'package.json'),
        JSON.stringify({ name: 'dev-hold-fixture', version: '1.0.0' }),
      );
      // `export const config`, matching `templates/scaffold-repo.ts` and `examples/dummy` — the
      // CLI and the runtime both import `config` by name, and a default export is the one shape
      // `x new` can never produce. This fixture is the process's only app, so spelling it the
      // scaffold's way is what makes the boot below the boot a real app gets.
      await Bun.write(
        join(HOLD_ROOT, 'app.config.ts'),
        `import { defineConfig } from '@ultimat3/core';\nexport const config = defineConfig({ name: 'dev-hold-fixture' });\n`,
      );

      // Its own scrape port, and an EPHEMERAL one (`METRICS_PORT=0`): the default 9090 may be a
      // developer's running `x dev`, and a port probed free and then released here is one the
      // supervisor's own `--port 0` pick could be handed next — the X_PORT_IN_USE this test once
      // failed on. A port the kernel picks while the web port is held can never equal it.
      const child = Bun.spawn(['bun', BIN, 'dev', '--port', '0', '--json'], {
        cwd: HOLD_ROOT,
        env: { ...Bun.env, METRICS_PORT: '0' },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const output = pump(child.stdout);
      const logs = pump(child.stderr);
      let port: number | undefined;
      let started: readonly number[] = [];
      try {
        const ready = await waitFor(output, '"command":"dev"');
        expect(ready).toContain('"ok":true');
        port = Number(/"url":"http:\/\/localhost:(\d+)"/.exec(ready)?.[1]);
        started = descendantsOf(child.pid);

        // The regression: the process exited on the code for the line it had just printed. Proved
        // by what the child DOES after that line — it answers a request — never by a wait that a
        // slow exit outlasts.
        expect(await statusLine(port)).toBe('HTTP/1.1 200 OK');
        expect(child.exitCode).toBeNull();

        child.kill('SIGINT');
        // On fd 2, and asserted there rather than against a merged buffer: `x dev --json`'s stdout
        // is one document, and a log line reaching it is what made `json.load` raise on the second.
        const drained = await waitFor(logs, '"msg":"stopped"');
        const code = await child.exited;

        // Drained, not killed: a hard kill leaves the embedded Postgres directory locked and never
        // reaches core's phases, so this line is the whole difference.
        expect(drained).toContain('"msg":"stopped"');
        expect(output.seen()).not.toContain('"msg":');
        expect(code).toBe(0);
      } finally {
        // The supervisor AND what it started: a SIGKILLed supervisor forwards nothing.
        await reap([child.pid, ...started, ...descendantsOf(child.pid)]);
        await rm(HOLD_ROOT, { recursive: true, force: true });
        expect(await leftovers(HOLD_ROOT, port)).toEqual({ pids: [], port: false });
      }
    },
    BOOT_TIMEOUT_MS,
  );
});
