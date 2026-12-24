// The wait itself, over a real directory and the real watcher.

import { afterAll, beforeAll, expect, test } from 'bun:test';
// why: Bun has no temp-directory API and no recursive remove.
import { mkdtempSync, rmSync } from 'node:fs';
// why: Bun exposes no tmpdir().
import { tmpdir } from 'node:os';
// why: Bun ships no path joiner.
import { join } from 'node:path';
import { nextSave } from './dev-next-save';

let root = '';
beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'x-next-save-'));
  await Bun.write(join(root, 'app.config.ts'), 'export const a = ;\n');
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

test('a save under the root ends the wait', async () => {
  const waiting = nextSave(root, new AbortController().signal);
  await Bun.write(join(root, 'app.config.ts'), 'export const a = 1;\n');
  expect(await waiting).toBe(true);
});

test('a stop ends it with nothing to boot, before or during the wait', async () => {
  const stop = new AbortController();
  const waiting = nextSave(root, stop.signal);
  stop.abort();
  expect(await waiting).toBe(false);
  expect(await nextSave(root, stop.signal)).toBe(false);
});

test('a root that is gone is nothing to wait for', async () => {
  expect(await nextSave(join(root, 'gone'), new AbortController().signal)).toBe(false);
});
