// `app.config.ts` is read at boot, so a save that reaches it is a restart, never "reloaded".

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
// why: Bun ships no throwaway-directory API; these own the fixture root's lifetime.
import { mkdtempSync, rmSync } from 'node:fs';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive; the graph names files by absolute path.
import { join } from 'node:path';
import {
  enableReloadTracking,
  evictChanged,
  pinConfig,
  resetReloadGraph,
  takeStalePins,
} from './app-reload-graph';

let root = '';

// An earlier file of the process may have left a pin of its own app.
beforeEach(resetReloadGraph);

afterEach(() => {
  enableReloadTracking(false);
  resetReloadGraph();
  rmSync(root, { recursive: true, force: true });
});

const save = (file: string, text: string): Promise<number> => Bun.write(join(root, file), text);

describe('unit · the app config in the reload graph', () => {
  test('a save to it, and to a module it imports, is a stale pin', async () => {
    root = mkdtempSync(join(tmpdir(), 'x-config-pin-'));
    await save('brand.ts', "export const name = 'one';\n");
    await save(
      'app.config.ts',
      "import { name } from './brand';\nexport const config = { name };\n",
    );
    enableReloadTracking(true);
    await pinConfig(root);
    await evictChanged(root);
    expect(takeStalePins()).toEqual([]);

    const config = join(root, 'app.config.ts');
    await save('brand.ts', "export const name = 'two';\n");
    await evictChanged(root);
    expect(takeStalePins()).toEqual([{ changed: join(root, 'brand.ts'), pinned: config }]);

    await save('app.config.ts', "export const config = { name: 'three' };\n");
    await evictChanged(root);
    expect(takeStalePins()).toEqual([{ changed: config, pinned: config }]);
  });

  test('a root with no config pins nothing', async () => {
    root = mkdtempSync(join(tmpdir(), 'x-config-pin-'));
    enableReloadTracking(true);
    await pinConfig(root);
    await evictChanged(root);
    expect(takeStalePins()).toEqual([]);
  });
});
