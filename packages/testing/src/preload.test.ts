// The app preload, run for real in a child `bun test`: the per-file default deadline reaches EVERY
// database file on a shared worker (a preload-level `setDefaultTimeout` reaches the first only),
// a pure unit keeps the run's default, and the run's storage folder is gone when the run is.

import { describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory API, no directory listing and no recursive remove.
import { mkdtemp, readdir, rm } from 'node:fs/promises';
// why: Bun exposes no `tmpdir()`; `node:os` is the only way to ask the platform for it.
import { tmpdir } from 'node:os';
// why: Bun ships no path API.
import { join } from 'node:path';
import { ISOLATED_ENV } from './isolated-plugins';
import { TEST_STORAGE_BASE, TEST_STORAGE_ROOT_ENV } from './storage-test-root';

const PRELOAD = join(import.meta.dir, 'preload.ts');

/** 300 ms of work: over the run's 100 ms `--timeout`, far under the database default. */
const DB_FILE = (name: string): string => `import { test } from 'bun:test';
import { db } from './db/client';
test('${name}', async () => {
  await Bun.write(\`\${Bun.env.${TEST_STORAGE_ROOT_ENV}}/${name}.bin\`, new Uint8Array(1024));
  await Bun.sleep(300 + db);
});
`;

const UNIT_FILE = `import { test } from 'bun:test';
test('unit', async () => { await Bun.sleep(300); });
`;

const childEnv = (): Record<string, string | undefined> => {
  const { [ISOLATED_ENV]: _isolated, [TEST_STORAGE_ROOT_ENV]: _root, ...rest } = process.env;
  return { ...rest, ULTIMATE_TEST_ALLOW_NET: '1' };
};

describe('the app preload over one shared worker', () => {
  test('every db file runs under 20 s, a unit under --timeout, and the storage folder goes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'x-preload-'));
    try {
      await Bun.write(join(dir, 'db/client.ts'), 'export const db = 0;\n');
      await Bun.write(join(dir, 'a.test.ts'), DB_FILE('first'));
      await Bun.write(join(dir, 'b.test.ts'), DB_FILE('second'));
      await Bun.write(join(dir, 'c.test.ts'), UNIT_FILE);
      // Awaited, never `Bun.spawnSync`: a hung child stays a worker the timeout can end.
      const run = Bun.spawn({
        cmd: [
          'bun',
          'test',
          '--timeout=100',
          '--preload',
          PRELOAD,
          './a.test.ts',
          './b.test.ts',
          './c.test.ts',
        ],
        cwd: dir,
        env: childEnv(),
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 60_000,
      });
      const [stdout, stderr] = await Promise.all([
        new Response(run.stdout).text(),
        new Response(run.stderr).text(),
        run.exited,
      ]);
      const output = `${stdout}${stderr}`;
      const failed = [...output.matchAll(/\(fail\) (\S+)/g)].map((match) => match[1]);
      expect(failed, output).toEqual(['unit']);
      expect(output, output).toContain('2 pass');
      // Both files wrote into the run folder; nothing of the run is left under the base.
      expect(await readdir(join(dir, TEST_STORAGE_BASE))).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
