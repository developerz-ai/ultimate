// `x dev` gives its directory back in one order: the database closed, then the lock. The lock went
// first, and for 97 to 171 ms (measured 2026-12-24) another command found no holder and opened a
// directory this process still had. `live` for `cmd-dev-orphan.live.test.ts`'s reason: it spawns it.

import { expect, test } from 'bun:test';
// why: one instant is judged, so the lock and the database are read with nothing between them.
import { existsSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises'; // why: Bun has no recursive remove, only a per-file delete.
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { paced } from '@ultimat3/core/test-pace';
import { lockPath, parseLock } from './dev-lock';
import { processRoot } from './process-root-fixture';

const TIMEOUT_MS = paced(60_000);
const ROOT = processRoot(join(import.meta.dir, '..', '.dev-release-fixture'));
/** PGlite holds this for exactly as long as it has the directory open. */
const OPEN = join(ROOT, '.x/pgdata/postmaster.pid');

const lockNow = () => {
  try {
    return parseLock(readFileSync(lockPath(join(ROOT, '.x')), 'utf-8')) ?? undefined;
  } catch {
    return undefined;
  }
};

/** Every millisecond, another process's time: `when` reads both files in one synchronous step. */
async function until<T>(when: () => T | undefined, what: string): Promise<T> {
  const deadline = performance.now() + TIMEOUT_MS;
  while (performance.now() < deadline) {
    const found = when();
    if (found !== undefined) return found;
    // real-clock: another process boots and stops on its own time
    await Bun.sleep(1);
  }
  return expect.unreachable(`never seen: ${what}`);
}

test(
  'the lock outlives the open database, and is stamped again before the close',
  async () => {
    await rm(ROOT, { recursive: true, force: true });
    await Bun.write(join(ROOT, 'package.json'), '{"name":"dev-release","version":"1.0.0"}');
    await Bun.write(join(ROOT, '.git/HEAD'), 'ref: refs/heads/main\n');
    await Bun.write(join(ROOT, 'app.config.ts'), "export const config = { name: 'release' };\n");
    const { METRICS_PORT: _declared, ...env } = Bun.env;
    const child = Bun.spawn(
      ['bun', join(import.meta.dir, 'bin.ts'), 'dev', '--port', '0', '--json'],
      { cwd: ROOT, env, stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' },
    );
    try {
      for await (const chunk of child.stdout) {
        if (new TextDecoder().decode(chunk).includes('"command":"dev"')) break;
      }
      const served = await until(() => {
        const lock = lockNow();
        return lock !== undefined && lock.port !== 0 && existsSync(OPEN) ? lock : undefined;
      }, 'a served x dev');
      process.kill(served.pid, 'SIGTERM');
      let last = served;
      const open = await until(() => {
        const lock = lockNow();
        if (lock === undefined) return { still: existsSync(OPEN) };
        last = lock;
        return undefined;
      }, 'the lock given back');
      expect(open).toEqual({ still: false });
      // The port is shut before the database is: `askDev` waits for a claim this fresh, and refused
      // an `x db migrate` that met a restart under the boot's old stamp.
      expect(last.pid).toBe(served.pid);
      expect(Date.parse(last.startedAt)).toBeGreaterThan(Date.parse(served.startedAt));
    } finally {
      child.kill();
      await child.exited;
      await rm(ROOT, { recursive: true, force: true });
    }
  },
  TIMEOUT_MS * 2,
);
