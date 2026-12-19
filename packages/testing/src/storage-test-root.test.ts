// The run folder a test process claims: published once, owned by the process that published it,
// and a dead run's folder swept by the next. The removal after a real run is `preload.test.ts`.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory API, no directory listing and no recursive remove.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
// why: Bun exposes no `tmpdir()`.
import { tmpdir } from 'node:os';
// why: Bun ships no path API.
import { join } from 'node:path';
import {
  claimTestStorageRoot,
  releaseTestStorageRoot,
  sweepDeadTestStorage,
  TEST_STORAGE_BASE,
  TEST_STORAGE_ROOT_ENV,
} from './storage-test-root';

let cwd = '';
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'x-test-storage-'));
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

const base = (): string => join(cwd, TEST_STORAGE_BASE);

describe('claimTestStorageRoot', () => {
  test("publishes this pid's folder, and release removes what was written there", () => {
    const env: Record<string, string | undefined> = {};
    const claim = claimTestStorageRoot({ env, cwd, pid: 41, alive: () => true });
    expect(claim).toEqual({ root: join(base(), 'run-41'), owned: true });
    expect(env[TEST_STORAGE_ROOT_ENV]).toBe(claim.root);
    mkdirSync(claim.root, { recursive: true });
    writeFileSync(join(claim.root, 'upload.pdf'), 'bytes');
    releaseTestStorageRoot(claim);
    expect(existsSync(claim.root)).toBe(false);
  });

  test('a child of a test process borrows the root and never removes it', () => {
    const root = join(base(), 'run-7');
    mkdirSync(root, { recursive: true });
    const claim = claimTestStorageRoot({ env: { [TEST_STORAGE_ROOT_ENV]: root }, cwd, pid: 8 });
    expect(claim).toEqual({ root, owned: false });
    releaseTestStorageRoot(claim);
    expect(existsSync(root)).toBe(true);
  });

  test('a recycled pid starts empty, and a dead run is swept', () => {
    mkdirSync(join(base(), 'run-41'), { recursive: true });
    writeFileSync(join(base(), 'run-41', 'stale'), 'x');
    mkdirSync(join(base(), 'run-99'), { recursive: true });
    claimTestStorageRoot({ env: {}, cwd, pid: 41, alive: (pid) => pid === 41 });
    expect(existsSync(join(base(), 'run-41', 'stale'))).toBe(false);
    expect(existsSync(join(base(), 'run-99'))).toBe(false);
  });

  test('from an app subdirectory the base is the app root`s, so the next run sweeps it', () => {
    writeFileSync(join(cwd, 'app.config.ts'), '');
    const sub = join(cwd, 'apps', 'web', 'app', 'casos');
    mkdirSync(sub, { recursive: true });
    const fromSub = claimTestStorageRoot({ env: {}, cwd: sub, pid: 41, alive: () => false });
    // An upload the dead subdirectory run left behind: the root's next claim must sweep it.
    mkdirSync(fromSub.root, { recursive: true });
    writeFileSync(join(fromSub.root, 'upload.pdf'), 'bytes');
    const fromRoot = claimTestStorageRoot({ env: {}, cwd, pid: 42, alive: () => false });
    expect(fromSub.root).toBe(join(base(), 'run-41'));
    expect(fromRoot.root).toBe(join(base(), 'run-42'));
    expect(existsSync(fromSub.root)).toBe(false);
  });
});

describe('sweepDeadTestStorage', () => {
  test('removes only run folders whose process is gone, and nothing when there is no base', () => {
    mkdirSync(join(base(), 'run-1'), { recursive: true });
    mkdirSync(join(base(), 'run-2'), { recursive: true });
    mkdirSync(join(base(), 'keep'), { recursive: true });
    expect(sweepDeadTestStorage(base(), (pid) => pid === 2)).toEqual([join(base(), 'run-1')]);
    expect(existsSync(join(base(), 'run-2'))).toBe(true);
    expect(existsSync(join(base(), 'keep'))).toBe(true);
    expect(sweepDeadTestStorage(join(cwd, 'absent'))).toEqual([]);
  });
});
