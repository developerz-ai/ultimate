// One `x dev` generation — the app's manifest and its island bundle — is built by both builders at
// once, at boot as on every save. On a 5,000-file app the two are ~4 s and ~12 s; one after the
// other, the boot paid their sum before its first 200 (scripts/bench/results/boot-large-app.json).

import { describe, expect, test } from 'bun:test';
import type { Manifest } from '@ultimat3/manifest';
import { isrController } from '@ultimat3/render/server';
import { isolateEntityRegistry } from '@ultimat3/testing/registry-isolation';
import type { AppManifest } from './app-manifest';
import { buildGeneration, devRebuilder } from './dev-rebuild';
import type { IslandBundle } from './island-bundle';
import { islandBundle } from './island-bundle';
import type { Finding } from './output';

/** A promise whose resolution the test decides, and a flag saying whether it was asked for. */
function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

const manifest = {
  buildId: 'b1',
  routes: [],
  actions: [],
  queries: [],
} as unknown as Manifest;
/** No entity ahead of its migration: the schema half of a generation that has nothing to say. */
const inStep = async (): Promise<readonly Finding[]> => [];

describe('buildGeneration', () => {
  test('starts the island build before the app load has finished', async () => {
    const load = deferred<AppManifest>();
    const started: string[] = [];
    const generation = buildGeneration('/app', {
      manifest: (root) => {
        started.push(`manifest ${root}`);
        return load.promise;
      },
      islands: async (root) => {
        started.push(`islands ${root}`);
        return islandBundle([]);
      },
      schema: inStep,
    });
    // Both asked for while the load is still pending: neither waits for the other.
    await Bun.sleep(0);
    expect(started).toEqual(['manifest /app', 'islands /app']);
    load.resolve({ manifest, findings: [] });
    const built = await generation;
    expect(built.manifest).toBe(manifest);
    expect(built.findings).toEqual([]);
    expect(built.islands.chunks).toEqual([]);
  });

  test("the island build's realtime answer is read only once the app load has settled", async () => {
    // The answer is read off the entity registry, and `undefined` is its EMPTY answer: stated here,
    // since on a shared worker an earlier file's module-scope entities are still registered.
    using _empty = { [Symbol.dispose]: isolateEntityRegistry() };
    const load = deferred<AppManifest>();
    const steps: string[] = [];
    const generation = buildGeneration('/app', {
      manifest: () => load.promise,
      islands: async (_root, options) => {
        steps.push('islands started');
        // A realtime group asks here; the answer must not arrive while the registry is empty.
        const answer = options.persists?.().then((persists) => {
          steps.push(`persists ${String(persists)}`);
        });
        // A full event-loop turn while the load is pending: an answer that did not wait for it would
        // have settled by now, since nothing but microtasks stands between it and its caller.
        await Bun.sleep(0);
        steps.push('load resolving');
        load.resolve({ manifest, findings: [] });
        await answer;
        return islandBundle([]);
      },
      schema: inStep,
    });
    await generation;
    expect(steps).toEqual(['islands started', 'load resolving', 'persists undefined']);
  });

  test('a failed island build fails the generation, never half of it', async () => {
    const failed = buildGeneration('/app', {
      manifest: async () => ({ manifest, findings: [] }),
      islands: (): Promise<IslandBundle> => Promise.reject(new TypeError('island did not bundle')),
      schema: inStep,
    });
    await expect(failed).rejects.toThrow('island did not bundle');
  });

  // FX5: adding a column gave no message until the page answered X_DB_SCHEMA_STALE.
  test("a schema ahead of the migrations is one of the generation's findings", async () => {
    const ahead: Finding = {
      code: 'X_DB_DRIFT',
      cause: 'ahead',
      fix: 'x db gen "a" && x db migrate',
    };
    const built = await buildGeneration('/app', {
      manifest: async () => ({ manifest, findings: [] }),
      islands: async () => islandBundle([]),
      schema: async () => [ahead],
    });
    expect(built.findings).toEqual([ahead]);
  });

  test('a load with findings is never asked about its schema: the registry it left is short', async () => {
    const broken: Finding = { code: 'X_CLI_UNEXPECTED', cause: 'syntax', fix: 'x doctor --json' };
    let asked = false;
    const built = await buildGeneration('/app', {
      manifest: async () => ({ manifest, findings: [broken] }),
      islands: async () => islandBundle([]),
      schema: async () => {
        asked = true;
        return [];
      },
    });
    expect(asked).toBe(false);
    expect(built.findings).toEqual([broken]);
  });
});

// What was saved before that moment is in the generation; what is saved after it may not be.
test('a rebuild says that it starts before it reads anything, and a queued one when its turn comes', async () => {
  const [first, landed] = [deferred<AppManifest>(), deferred<void>()];
  const steps: string[] = [];
  const state = {
    manifest,
    reloads: 0,
    reloadFinding: undefined,
    appFindings: [],
    islands: islandBundle([]),
  };
  const save = devRebuilder(
    {
      root: '/app',
      onStart: () => steps.push('start'),
      onReload: (file) => {
        steps.push(`landed ${file}`);
        if (file === 'b.tsx') landed.resolve();
      },
    },
    state,
    isrController({ routes: () => [] }),
    async () => [],
    {
      manifest: () => {
        steps.push('read');
        return steps.length === 2 ? first.promise : Promise.resolve({ manifest, findings: [] });
      },
      islands: async () => islandBundle([]),
      schema: inStep,
    },
  );
  save('a.tsx');
  save('b.tsx');
  expect(steps).toEqual(['start', 'read']);
  first.resolve({ manifest, findings: [] });
  await landed.promise;
  expect(steps).toEqual(['start', 'read', 'landed a.tsx', 'start', 'read', 'landed b.tsx']);
});
