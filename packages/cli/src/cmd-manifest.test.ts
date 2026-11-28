// `x manifest` against real apps on disk. Two invariants this file exists for: a stale
// `x.manifest.json` reports the same code `x verify` reports for it, and a partial load never
// persists — `x.manifest.json` is the compatibility contract, so a subset of the app is a lie.

import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
// why: Bun has no mkdtemp and no recursive remove, only a per-file delete.
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { join } from 'node:path';
import { resetActions } from '@ultimat3/action';
import { errorDocsUrl } from '@ultimat3/core';
import { clearRegistry as clearEntities } from '@ultimat3/entity';
import { resetJobs, resetTasks } from '@ultimat3/jobs';
import { MANIFEST_FILENAME } from '@ultimat3/manifest';
import { clearPermissions, clearRoles } from '@ultimat3/policy';
import { resetQueries } from '@ultimat3/query';
import { clearRoutes } from '@ultimat3/render';
import { resetAppLoad } from './app-load';
import { OPENAPI_FILE } from './app-openapi';
// Bun ships no `Bun.*` equivalent for either: `rm` tears each fixture tree down recursively, and
// `join` builds the host-separator paths the fixtures are written to and read from.
import { REQUIRED_BUN } from './app-root';
import { manifestCommand } from './cmd-manifest';
import { VERIFY_STEPS } from './cmd-verify';
import type { CommandContext } from './command';
import { msg } from './messages';
import type { FlagValue } from './parse';
import { processRoot } from './process-root-fixture';

// Under `packages/cli/` so the fixtures resolve `@ultimat3/*`. Each test takes roots of its own:
// Bun caches a module by path for the life of the process, so a reused root would not register its
// routes again, and a test would read the manifest whichever ran before it had written.
const WHOLE_BASE = processRoot(join(import.meta.dir, '..', '.manifest-whole-fixture'));
const PARTIAL_BASE = processRoot(join(import.meta.dir, '..', '.manifest-partial-fixture'));
let whole = '';
let partial = '';

const APP_CONFIG = `export const config = { name: 'fixture' };\n`;

const WHOLE_FILES: Readonly<Record<string, string>> = {
  'app.config.ts': APP_CONFIG,
  'package.json': JSON.stringify({ name: 'whole-fixture', version: '1.4.0' }),
  'apps/web/site/pricing/page.tsx': `import { defineRoute } from '@ultimat3/render';

export const config = defineRoute({
  render: 'static',
  offline: 'precache',
  hydrate: 'never',
  meta: () => ({ title: 'Pricing' }),
});
`,
};

// Nothing here registers a primitive: the broken module must be the ONLY difference, so a test
// that asserts "nothing was written" cannot be passing for a second reason.
const PARTIAL_FILES: Readonly<Record<string, string>> = {
  'app.config.ts': APP_CONFIG,
  'package.json': JSON.stringify({ name: 'partial-fixture', version: '0.2.0' }),
  'apps/web/app/broken.ts': `export { nope } from './does-not-exist';\n`,
};

const write = async (base: string, files: Readonly<Record<string, string>>): Promise<string> => {
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, 'app-'));
  for (const [path, contents] of Object.entries(files)) await Bun.write(join(root, path), contents);
  return root;
};

const resetRegistries = (): void => {
  resetActions();
  resetQueries();
  clearEntities();
  clearRoutes();
  resetJobs();
  resetTasks();
  clearPermissions();
  clearRoles();
  resetAppLoad();
};

const contextFor = (root: string, flags: Readonly<Record<string, FlagValue>>): CommandContext => ({
  args: {
    command: 'manifest',
    subcommand: undefined,
    positionals: [],
    flags: new Map(Object.entries(flags)),
    json: false,
    help: false,
    passthrough: [],
  },
  cwd: root,
  runner: async () => ({
    command: ['true'],
    code: 0,
    ok: true,
    stdout: '',
    stderr: '',
    durationMs: 0,
  }),
  env: {},
  bunVersion: REQUIRED_BUN,
});

type Stale = readonly (readonly [string, string | undefined])[];

/** What `x manifest --check` says about the committed files. */
const checked = async (root: string): Promise<Stale> =>
  ((await manifestCommand.run(contextFor(root, { check: true }))).findings ?? []).map(
    (finding) => [finding.code, finding.at] as const,
  );

/**
 * What `x verify`'s `manifest` step says about the same files — its `X_MANIFEST_*` findings; the
 * step also judges `AGENTS.md` and the env example, which `--check` has no opinion on.
 */
const verified = async (root: string): Promise<Stale> => {
  const step = VERIFY_STEPS.find((candidate) => candidate.name === 'manifest');
  const outcome = await step?.run({ root, runner: contextFor(root, {}).runner });
  return (outcome?.findings ?? [])
    .filter((finding) => finding.code.startsWith('X_MANIFEST_'))
    .map((finding) => [finding.code, finding.at] as const);
};

const exists = (root: string, file: string): Promise<boolean> =>
  Bun.file(join(root, file)).exists();

/** `x manifest` over the whole app: what the `--check` tests judge. */
const generated = async (): Promise<void> => {
  expect((await manifestCommand.run(contextFor(whole, {}))).ok).toBe(true);
};

beforeEach(async () => {
  resetRegistries();
  whole = await write(WHOLE_BASE, WHOLE_FILES);
  partial = await write(PARTIAL_BASE, PARTIAL_FILES);
});

afterEach(async () => {
  await rm(whole, { recursive: true, force: true });
  await rm(partial, { recursive: true, force: true });
  resetRegistries();
});

afterAll(async () => {
  await rm(WHOLE_BASE, { recursive: true, force: true });
  await rm(PARTIAL_BASE, { recursive: true, force: true });
});

describe('unit · x manifest', () => {
  test('--check on an app that never generated one says it is missing — the gate`s own answer', async () => {
    const result = await manifestCommand.run(contextFor(whole, { check: true }));
    expect(result.ok).toBe(false);
    expect(result.summary).toBe(msg('cli.manifest.stale'));
    expect(result.findings?.map((finding) => finding.code)).toEqual(['X_MANIFEST_MISSING']);
    expect(result.findings?.[0]?.docs).toBe(errorDocsUrl(result.findings?.[0]?.code));
    expect(result.findings?.[0]?.fix).toBe('x manifest');
    expect(result.findings?.[0]?.at).toBe(MANIFEST_FILENAME);
    expect(await verified(whole)).toEqual(await checked(whole));
  });

  test('a whole load writes both generated files', async () => {
    const result = await manifestCommand.run(contextFor(whole, {}));
    expect(result.ok).toBe(true);
    expect(result.summary).toContain(MANIFEST_FILENAME);
    expect(await exists(whole, MANIFEST_FILENAME)).toBe(true);
    expect(await exists(whole, OPENAPI_FILE)).toBe(true);
  });

  test('--check on what was just written says fresh, with no findings', async () => {
    await generated();
    const result = await manifestCommand.run(contextFor(whole, { check: true }));
    expect(result.ok).toBe(true);
    expect(result.summary).toBe(msg('cli.manifest.fresh'));
    expect(result.findings ?? []).toEqual([]);
    expect(await verified(whole)).toEqual([]);
  });

  // Row j: `--check` read `x.manifest.json` alone and answered fresh over a stale `openapi.json`.
  test('--check reports a stale openapi.json, and the fresh manifest beside it does not hide it', async () => {
    await generated();
    await Bun.write(join(whole, OPENAPI_FILE), '{"openapi":"3.1.0","paths":{}}\n');
    const result = await manifestCommand.run(contextFor(whole, { check: true }));
    expect(result.ok).toBe(false);
    expect(result.findings?.map((finding) => [finding.code, finding.at])).toEqual([
      ['X_MANIFEST_STALE', OPENAPI_FILE],
    ]);
    // ONE check: the gate's `manifest` step answered green here while this command said stale,
    // so `x verify --only manifest` and `x manifest --check` disagreed about one file.
    expect(await verified(whole)).toEqual([['X_MANIFEST_STALE', OPENAPI_FILE]]);
  });

  test('a hand-edited x.manifest.json is drift to both, by the same code', async () => {
    await generated();
    const file = join(whole, MANIFEST_FILENAME);
    const original = await Bun.file(file).text();
    await Bun.write(file, original.replace('"1.4.0"', '"9.9.9"'));
    expect(await checked(whole)).toEqual([['X_MANIFEST_DRIFT', MANIFEST_FILENAME]]);
    expect(await verified(whole)).toEqual(await checked(whole));
  });

  test('a partial load writes neither file: a subset of the app is not the contract', async () => {
    const result = await manifestCommand.run(contextFor(partial, {}));
    expect(result.ok).toBe(false);
    expect(result.findings?.map((finding) => finding.at)).toEqual(['apps/web/app/broken.ts']);
    expect(await exists(partial, MANIFEST_FILENAME)).toBe(false);
    expect(await exists(partial, OPENAPI_FILE)).toBe(false);
  });

  test('the blocked run still reports the build id and the counts, so --json loses nothing', async () => {
    const result = await manifestCommand.run(contextFor(partial, {}));
    expect(result.summary).toBe(msg('cli.manifest.blocked', { count: 1 }));
    const data = result.data as { buildId?: string; counts?: { routes?: number } };
    expect(data.buildId?.length).toBeGreaterThan(0);
    expect(data.counts?.routes).toBeGreaterThanOrEqual(0);
  });
});
