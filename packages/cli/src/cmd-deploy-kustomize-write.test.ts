// The emit's writer against real files: no symlink anywhere between the emit root and a
// destination, at preflight and again at the rename, and a replaced file keeps its mode.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun has no mkdtemp, recursive remove, symlink, chmod or stat-mode fixture primitive.
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
// why: Bun exposes no tmpdir().
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { isUltimateError } from '@ultimat3/core';
import { landChecked, writeContained } from './cmd-deploy-kustomize-write';

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const fresh = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'x-emit-write-'));
  dirs.push(dir);
  return dir;
};
const codeOf = (pending: Promise<unknown>) =>
  pending.then(
    () => expect.unreachable('wrote through a symlinked directory'),
    (error: unknown) => (isUltimateError(error) ? error.code : error),
  );
const FILES = [{ path: 'base/services.yaml', contents: 'kind: Service\n' }];

describe('unit · the kustomize emit writer', () => {
  test('a parent directory linked to another INSIDE the emit root is refused', async () => {
    const emit = fresh();
    mkdirSync(join(emit, 'mine'));
    writeFileSync(join(emit, 'mine', 'services.yaml'), 'keep\n');
    symlinkSync(join(emit, 'mine'), join(emit, 'base'));
    expect(await codeOf(writeContained(emit, FILES))).toBe('X_SCAFFOLD_PATH_ESCAPE');
    expect(await Bun.file(join(emit, 'mine', 'services.yaml')).text()).toBe('keep\n');
  });

  test('a parent swapped for a symlink after preflight is refused at the rename', async () => {
    const emit = fresh();
    const outside = fresh();
    // Preflight saw a real `base/`; it is a link by the time the file lands.
    symlinkSync(outside, join(emit, 'base'));
    expect(await codeOf(landChecked(emit, 'base/services.yaml', 'kind: Service\n', 0o644))).toBe(
      'X_SCAFFOLD_PATH_ESCAPE',
    );
    expect(await Bun.file(join(outside, 'services.yaml')).exists()).toBe(false);
  });

  test('a replaced file keeps its mode; a new one gets the umask default', async () => {
    const emit = fresh();
    mkdirSync(join(emit, 'base'));
    const kept = join(emit, 'base', 'services.yaml');
    writeFileSync(kept, 'old\n');
    chmodSync(kept, 0o600);
    await writeContained(emit, [...FILES, { path: 'base/hpa.yaml', contents: 'kind: HPA\n' }]);
    expect(await Bun.file(kept).text()).toBe('kind: Service\n');
    expect(statSync(kept).mode & 0o777).toBe(0o600);
    expect(statSync(join(emit, 'base', 'hpa.yaml')).mode & 0o777).toBe(0o666 & ~process.umask());
  });
});
