// `x stop` against a real, supervised `x dev` that a save is restarting. The child it named was on
// its way out, or none was there to name: it answered "stopped", or "no x dev is running", exit 0,
// and the server came back; and a stop that met the next child's boot was heard by nobody and gave
// up after 35 s (2026-12-24). `live` for `cmd-dev-restart.live.test.ts`'s reason: it spawns `x dev`.

import { afterEach, describe, expect, test } from 'bun:test';
import { rm } from 'node:fs/promises'; // why: Bun has no recursive remove, only a per-file delete.
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { paced } from '@ultimat3/core/test-pace';
import { stopDev } from './cmd-stop';
import { descendantsOf, leftovers, pump, reap, reapIn, waitFor } from './dev-live-fixture';
import { type DevLock, writtenLock } from './dev-lock-file';
import { processRoot } from './process-root-fixture';

const TIMEOUT_MS = paced(120_000);
const ROOT = processRoot(join(import.meta.dir, '..', '.dev-stop-fixture'));
const STATE = join(ROOT, '.x');
const CONFIG = 'app.config.ts';
const SERVICE = 'apps/web/app/greet/service.ts';
const FILES: Readonly<Record<string, string>> = {
  'package.json': '{"name":"dev-stop","version":"1.0.0"}',
  // Its own repository, so the watcher's ignore walk stops here (see `cmd-dev-fixture.ts`).
  '.git/HEAD': 'ref: refs/heads/main\n',
  [CONFIG]: "export const config = { name: 'dev-stop' };\n",
  [SERVICE]: "export const greeting = (): string => 'one';\n",
  // Defines a primitive over the service, so a save to that is a restart.
  'apps/web/app/greet/queries.ts': `import { allow } from '@ultimat3/policy';
import { from, query, t } from '@ultimat3/query';
import { greeting } from './service';
export const greetingRead = query({
  input: t.object({}),
  policy: allow('public'),
  sql: () => from<{ id: string }>('greetings', () => [{ id: greeting() }]).orderBy('id'),
});
`,
};

afterEach(async () => {
  await reapIn(ROOT);
  await rm(ROOT, { recursive: true, force: true });
});

interface Moment {
  readonly name: string;
  /** The save that restarts it: a file, and what is added to it. */
  readonly save: readonly [string, string];
  /** Whether the lock reads as the moment `x stop` is run at. */
  readonly at: (
    lock: DevLock,
    seen: { readonly first: number; readonly supervisor: number },
  ) => boolean;
}

const MOMENTS: readonly Moment[] = [
  {
    name: 'between its two children',
    save: [SERVICE, '// saved\n'],
    at: ({ pid }, { supervisor }) => pid === supervisor,
  },
  {
    name: 'while the second one boots',
    save: [SERVICE, '// saved\n'],
    at: ({ pid }, { first, supervisor }) => pid !== first && pid !== supervisor,
  },
  {
    name: 'while it waits for the save that repairs one it could not boot from',
    save: [CONFIG, "throw new RangeError('a broken save');\n"],
    at: ({ waiting }) => waiting === true,
  },
];

describe('x stop ends an x dev that is restarting itself', () => {
  test.each(MOMENTS)(
    '$name',
    async ({ save, at }) => {
      for (const [path, contents] of Object.entries(FILES)) {
        await Bun.write(join(ROOT, path), contents);
      }
      const { METRICS_PORT: _declared, ...env } = Bun.env;
      const supervisor = Bun.spawn(
        ['bun', join(import.meta.dir, 'bin.ts'), 'dev', '--port', '0', '--json'],
        { cwd: ROOT, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
      );
      const output = pump(supervisor.stdout);
      const logs = pump(supervisor.stderr);
      const started = new Set<number>([supervisor.pid]);
      try {
        await waitFor(output, '"command":"dev"');
        const first = writtenLock(STATE);
        if (first === undefined) return expect.unreachable(`no lock: ${logs.seen()}`);
        expect(first.supervisor?.pid).toBe(supervisor.pid);
        const [file, added] = save;
        await Bun.write(join(ROOT, file), `${FILES[file] ?? ''}${added}`);
        for (;;) {
          const lock = writtenLock(STATE);
          if (lock === undefined) return expect.unreachable(`no lock:\n${logs.seen()}`);
          if (at(lock, { first: first.pid, supervisor: supervisor.pid })) break;
          await Bun.sleep(1); // real-clock: another process restarts on its own time
        }
        for (const pid of descendantsOf(supervisor.pid)) started.add(pid);
        const stopped = await stopDev({ stateDir: STATE, timeoutMs: TIMEOUT_MS });
        expect(stopped).toMatchObject({ stopped: true, port: first.port });
        // Gone when it answers, supervisor included: nothing is left to start another.
        expect(await leftovers(ROOT, first.port)).toEqual({ pids: [], port: false });
        expect(writtenLock(STATE)).toBeUndefined();
      } finally {
        await reap([...started, ...descendantsOf(supervisor.pid)]);
      }
    },
    TIMEOUT_MS * 2,
  );
});
