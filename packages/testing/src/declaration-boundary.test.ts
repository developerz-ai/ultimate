// What the guard restores of the tables `declaration-boundary.ts` lists, across files in one
// process: a channel, a served recipe, a declared remote server or an undrained island a file's
// body added is gone before the next file evaluates. Each pair is identical but for a name.

import { describe, expect, test } from 'bun:test';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { runFixtures } from './registry-guard-run-fixture';

const PACKAGES = join(import.meta.dir, '..', '..');
const REALTIME = join(PACKAGES, 'realtime', 'src', 'index.ts');
const RECIPES = join(PACKAGES, 'mcp', 'src', 'recipe-links.ts');
const REMOTE = join(PACKAGES, 'mcp', 'src', 'remote-tools.ts');

/** Both files declare the SAME channel name: a second declaration in one process is refused. */
const channelDeclarer = (name: string): string => `import { expect, test } from 'bun:test';
import { allow } from '${join(PACKAGES, 'policy', 'src', 'index.ts')}';
import { channel, registeredChannels } from '${REALTIME}';

channel('boundary-shared', { params: [], catchUp: { name: '${name}Read' }, policy: allow('public') });

test('${name} declares the shared channel name once, as the only file that has', () => {
  expect(registeredChannels().map((each) => each.name)).toContain('boundary-shared');
});
`;

const mcpDeclarer = (name: string): string => `import { expect, test } from 'bun:test';
import { noteServedRecipes, servedRecipes } from '${RECIPES}';
import { declaredMcpServers, restoreDeclaredMcpServers } from '${REMOTE}';

noteServedRecipes(['recipe-${name}']);
restoreDeclaredMcpServers(new Map([...declaredMcpServers(), ['server-${name}', { name: 'server-${name}' }]]));

test('${name} sees its own recipe and server, and no other file’s', () => {
  expect([...servedRecipes()]).toEqual(['recipe-${name}']);
  expect([...declaredMcpServers().keys()]).toEqual(['server-${name}']);
});
`;

const ACTION = join(PACKAGES, 'action', 'src', 'index.ts');

/** What `mcpConfirmations` does, minus the server: a gate on a name, and the name noted. */
const toolGater = (name: string): string => `import { expect, test } from 'bun:test';
import { gatedToolNames, knownToolNames, noteToolNames, registerToolGate } from '${ACTION}';

test('${name} starts with no tool gated, and leaves one gate behind', () => {
  expect({ gated: gatedToolNames(), known: knownToolNames() }).toEqual({ gated: [], known: [] });
  registerToolGate(['refund-${name}'], async (_call, run) => run());
  noteToolNames(['refund-${name}']);
});
`;

const HOOKS = join(PACKAGES, 'http', 'src', 'hooks.ts');

const authenticatorSetter = (name: string): string => `import { expect, test } from 'bun:test';
import { configureAuthenticator, configuredAuthenticator } from '${HOOKS}';

test('${name} starts anonymous and leaves an authenticator configured', () => {
  expect(configuredAuthenticator()).toBeUndefined();
  configureAuthenticator(async () => null);
});
`;

/** What `loadApp()` does: configures on first call, once per worker life, behind the module cache. */
const LOAD_ONCE = `import { configureAuthenticator } from '${HOOKS}';

let loaded = false;
export const loadOnce = (): void => {
  if (loaded) return;
  loaded = true;
  configureAuthenticator(async () => null);
};
`;

const authenticatorReader = (name: string): string => `import { expect, test } from 'bun:test';
import { configuredAuthenticator } from '${HOOKS}';
import { loadOnce } from './load-once';

test('${name} still sees the authenticator the app loaded once', () => {
  loadOnce();
  expect(configuredAuthenticator()).toBeDefined();
});
`;

const STORAGE = join(PACKAGES, 'storage', 'src', 'index.ts');

const storageDefiner = (name: string): string => `import { expect, test } from 'bun:test';
import { definedStorage, defineStorage, memoryStorageDriver } from '${STORAGE}';

test('${name} starts with no storage and leaves one defined', () => {
  expect(definedStorage()).toBeUndefined();
  defineStorage({ disks: { ${name}: memoryStorageDriver({ name: '${name}' }) } });
});
`;

const RENDER = join(PACKAGES, 'render', 'src', 'index.ts');
const MODELS = join(PACKAGES, 'ai', 'src', 'models.ts');

/** Both files claim `/boundary` from different files: a second claim in one table is refused. */
const routeDeclarer = (name: string): string => `import { expect, test } from 'bun:test';
import { defineRoute, registerRoute, routeEntries } from '${RENDER}';
import { modelIds, registerModel } from '${MODELS}';

registerRoute({
  file: 'apps/web/site/boundary-${name}/page.tsx',
  path: '/boundary',
  config: defineRoute({ render: 'static', offline: 'precache', hydrate: 'never',
    meta: () => ({ title: 'T', description: 'd'.repeat(60) }) }),
});
registerModel({ id: 'model-${name}', family: 'boundary', contextWindow: 1, maxOutput: 1,
  cacheMinimumTokens: 0, inputPerMillion: { minor: 1, currency: 'USD' },
  outputPerMillion: { minor: 1, currency: 'USD' } } as never);

test('${name} holds its own route and model, and no other file’s', () => {
  expect(routeEntries().map((entry) => entry.file)).toEqual(['apps/web/site/boundary-${name}/page.tsx']);
  expect(modelIds()).toEqual(['model-${name}']);
});
`;

/** Defines a route first, then leaves an island declared with no route after it to drain it. */
const islandLeaver = (name: string): string => `import { expect, test } from 'bun:test';
import { defineRoute, island } from '${RENDER}';

const route = defineRoute({ render: 'static', offline: 'precache', hydrate: 'never',
  meta: () => ({ title: 'T', description: 'd'.repeat(60) }) });

test('${name} starts with no island declared, and leaves one waiting for a route', () => {
  expect(route.islands).toEqual([]);
  island({ src: './left-${name}.island.tsx' });
});
`;

describe('module-scope declaration tables, in one process', () => {
  test("an island a file's last test left undrained is not the next file's route's", async () => {
    const { output, exitCode } = await runFixtures({
      'one.test.ts': islandLeaver('one'),
      'two.test.ts': islandLeaver('two'),
    });
    expect(output).toContain('2 pass');
    expect(exitCode).toBe(0);
  }, 30_000);

  test('inside an app too, an undrained island is not the next file’s route’s', async () => {
    const { output, exitCode } = await runFixtures({
      'app.config.ts': 'export {};\n',
      'one.test.ts': islandLeaver('one'),
      'two.test.ts': islandLeaver('two'),
    });
    expect(output).toContain('2 pass');
    expect(exitCode).toBe(0);
  }, 30_000);

  test('a route and a model one file declared are gone before the next file declares its own', async () => {
    const { output, exitCode } = await runFixtures({
      'one.test.ts': routeDeclarer('one'),
      'two.test.ts': routeDeclarer('two'),
    });
    expect(output).not.toContain('X_ROUTE_DUPLICATE');
    expect(output).toContain('2 pass');
    expect(exitCode).toBe(0);
  }, 30_000);

  test('storage one file defined over none is gone before the next file starts', async () => {
    const { output, exitCode } = await runFixtures({
      'one.test.ts': storageDefiner('one'),
      'two.test.ts': storageDefiner('two'),
    });
    expect(output).toContain('2 pass');
    expect(exitCode).toBe(0);
  }, 30_000);

  test('an authenticator one file configured is gone before the next file starts', async () => {
    const { output, exitCode } = await runFixtures({
      'one.test.ts': authenticatorSetter('one'),
      'two.test.ts': authenticatorSetter('two'),
    });
    expect(output).toContain('2 pass');
    expect(exitCode).toBe(0);
  }, 30_000);

  test('inside an app, what loaded once for the worker survives into the next file', async () => {
    const { output, exitCode } = await runFixtures({
      'app.config.ts': 'export {};\n',
      'load-once.ts': LOAD_ONCE,
      'one.test.ts': authenticatorReader('one'),
      'two.test.ts': authenticatorReader('two'),
    });
    expect(output).toContain('2 pass');
    expect(exitCode).toBe(0);
  }, 30_000);

  test('a channel one file’s body declared is gone before the next declares the name', async () => {
    const { output, exitCode } = await runFixtures({
      'one.test.ts': channelDeclarer('one'),
      'two.test.ts': channelDeclarer('two'),
    });
    expect(output).not.toContain('X_CHANNEL_DECLARATION_INVALID');
    expect(output).toContain('2 pass');
    expect(exitCode).toBe(0);
  }, 30_000);

  test('a tool gate one file registered is gone before the next file starts (#1787)', async () => {
    const { output, exitCode } = await runFixtures({
      'one.test.ts': toolGater('one'),
      'two.test.ts': toolGater('two'),
    });
    expect(output).toContain('2 pass');
    expect(exitCode).toBe(0);
  }, 30_000);

  test('a served recipe and a declared remote server end with the file that added them', async () => {
    const { output, exitCode } = await runFixtures({
      'one.test.ts': mcpDeclarer('one'),
      'two.test.ts': mcpDeclarer('two'),
    });
    expect(output).toContain('2 pass');
    expect(exitCode).toBe(0);
  }, 30_000);
});
