// `git clean -fdx` under a real, supervised `x dev`: it went on answering from the deleted database,
// and its close destroyed the one a command had made meanwhile (2026-12-24). It says so and stops,
// and leaves both that database and the next `x dev`'s lock alone. `live` for
// `cmd-dev-restart.live.test.ts`'s reason: it spawns `x dev`.

import { afterEach, expect, test } from 'bun:test';
import { rm } from 'node:fs/promises'; // why: Bun has no recursive remove, only a per-file delete.
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { paced } from '@ultimat3/core/test-pace';
import { raw, setDbClient, sql } from '@ultimat3/db';
import { descendantsOf, leftovers, pump, reap, reapIn, waitFor } from './dev-live-fixture';
import { lockPath, writeLock } from './dev-lock';
import { writtenLock } from './dev-lock-file';
import { flockBinding } from './heavy-flock';
import { processRoot } from './process-root-fixture';
import { resolveServices } from './runtime-bindings';
import { startDb } from './runtime-queue';

const TIMEOUT_MS = paced(120_000);
const ROOT = processRoot(join(import.meta.dir, '..', '.dev-database-gone-fixture'));
const FLOCK = (await flockBinding()).ok;

afterEach(async () => {
  setDbClient(undefined);
  await reapIn(ROOT);
  await rm(ROOT, { recursive: true, force: true });
});

test.skipIf(!FLOCK)(
  'x dev whose database was deleted stops, says why, and leaves what is there now alone',
  async () => {
    await Bun.write(join(ROOT, 'package.json'), '{"name":"dev-gone","version":"1.0.0"}');
    await Bun.write(join(ROOT, '.git/HEAD'), 'ref: refs/heads/main\n');
    await Bun.write(join(ROOT, 'app.config.ts'), "export const config = { name: 'dev-gone' };\n");
    const services = resolveServices(ROOT, {});
    const old = startDb(services, {}, false).client;
    // More history than a new directory has: its close names a place in the log that one lacks.
    await old.execute(
      raw("create table log as select repeat('x', 900) as line from generate_series(1, 30000)"),
    );
    await old.close();

    const { METRICS_PORT: _declared, DATABASE_URL: _external, ...env } = Bun.env;
    const supervisor = Bun.spawn(
      ['bun', join(import.meta.dir, 'bin.ts'), 'dev', '--port', '0', '--json'],
      { cwd: ROOT, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
    );
    const output = pump(supervisor.stdout);
    const logs = pump(supervisor.stderr);
    const started = [supervisor.pid];
    try {
      await waitFor(output, '"command":"dev"');
      started.push(...descendantsOf(supervisor.pid));
      const lock = writtenLock(services.stateDir) ?? expect.unreachable(`no lock: ${logs.seen()}`);
      await rm(services.stateDir, { recursive: true, force: true });
      // The `x dev` that comes next claims at once, while this one still runs: this process is it.
      await Bun.write(lockPath(services.stateDir), '');
      await writeLock(services.stateDir, { ...lock, pid: process.pid });
      const made = startDb(services, {}, false).client;
      await made.execute(raw('create table kept (id int primary key)'));
      await made.execute(sql`insert into kept values (1)`);
      await made.close();

      expect(await supervisor.exited).toBe(1);
      expect(logs.seen()).toContain('was deleted, or its lock file was, while x dev had it open');
      expect(await leftovers(ROOT, lock.port)).toEqual({ pids: [], port: false });
      expect(writtenLock(services.stateDir)?.pid).toBe(process.pid);
      const next = startDb(services, {}, false).client;
      expect(await next.query(sql`select id from kept`)).toEqual([{ id: 1 }]);
      await next.close();
    } finally {
      await reap([...started, ...descendantsOf(supervisor.pid)]);
    }
  },
  TIMEOUT_MS * 2,
);
