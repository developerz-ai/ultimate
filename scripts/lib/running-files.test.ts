// The files a watched run is at: what a worker leaves is read back while it lives, relative to the
// checkout, and a run nobody watches writes nothing. The last tests are the real preload under `bun test`.

import { describe, expect, test } from 'bun:test';
// why: Bun has no synchronous listing.
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { tempTree } from '@ultimat3/testing';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './run';
import { RUNNING_FILES_ENV, runningFiles, runningFilesDir, sayRunning } from './running-files';

const ROOT = '/repo';

describe('unit · running-files', () => {
  test('the newest file of a worker, as seen from the checkout', async () => {
    await using tree = tempTree('running-files-');
    sayRunning('/repo/a.test.ts', tree.path);
    sayRunning('/repo/packages/b/src/b.test.ts', tree.path);
    expect(runningFiles(tree.path, ROOT)).toEqual(['packages/b/src/b.test.ts']);
  });

  test('neither a worker that is over nor a file outside the checkout', async () => {
    await using tree = tempTree('running-files-');
    const over = Bun.spawnSync([process.execPath, '--version'], { timeout: 30_000 });
    writeFileSync(join(tree.path, String(over.pid)), '/repo/over.test.ts');
    sayRunning('/elsewhere/a.test.ts', tree.path);
    expect(readdirSync(tree.path)).toHaveLength(2);
    expect(runningFiles(tree.path, ROOT)).toEqual([]);
  });

  test('a run nobody watches, or one that is over, writes nothing', async () => {
    await using tree = tempTree('running-files-');
    sayRunning('/repo/a.test.ts', undefined);
    sayRunning('/repo/a.test.ts', join(tree.path, 'gone'));
    expect(readdirSync(tree.path)).toEqual([]);
  });

  test('the directory of a run is empty, and gone when the run is over', () => {
    const { path, remove } = runningFilesDir();
    expect(readdirSync(path)).toEqual([]);
    remove();
    expect(existsSync(path)).toBe(false);
  });

  test(
    'the preload of this repository says it for each file, the second of one process too',
    async () => {
      await using tree = tempTree('running-files-');
      const [first, second] = ['scripts/lib/shell-reading.test.ts', 'scripts/lib/site-at.test.ts'];
      const files = [`./${first}`, `./${second}`];
      const ran = Bun.spawnSync([process.execPath, 'test', ...files], {
        cwd: repoRoot(),
        env: { ...Bun.env, [RUNNING_FILES_ENV]: tree.path },
        timeout: 60_000,
      });
      expect(ran.exitCode).toBe(0);
      expect(ran.stderr.toString()).toContain('across 2 files');
      const [pid, ...more] = readdirSync(tree.path);
      expect(more).toEqual([]);
      expect(await Bun.file(join(tree.path, pid ?? '')).text()).toBe(
        join(repoRoot(), second ?? ''),
      );
    },
    REPO_SCAN_TIMEOUT_MS,
  );
});
