// The browser `rpc` chunk, built on the Bun that ships and read off the artifact. `client.ts` and
// the error modules it reaches import core through `@ultimat3/core/page` only: no core titles
// table, no `node:` module. Through the island's real import, the action barrel, it also builds
// with no warning, and its size is pinned — a measurement: real function that costs bytes raises
// it, with the number and the reason.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun ships no directory-removal API, and the fixture directory is this process's own.
import { rm } from 'node:fs/promises';
// why: Bun ships no path API; the entry is written INSIDE the package so `@ultimat3/action`
// resolves through the workspace exactly as an island's import does.
import { join } from 'node:path';

/** Gitignored repo-wide; one directory per process so concurrent runs never delete each other. */
const FIXTURE_DIR = join(import.meta.dir, '..', '.tmp', `client-bundle-${process.pid}`);

/**
 * measured: 25,281 B (2026-11-19, Bun 1.4.4), 24,978 B before this change, against 25,000. why:
 * +303 B — +272 B, core's `clientStream` revives a chunk frame's `dates:` line as the done frame's
 * is and codes a stream cut mid-body as `X_CLIENT_TRANSPORT_FAILED`; +31 B, `clientTransport` sends
 * a write with no Idempotency-Key once. The ceiling moves by the measured growth: 25,000 + 303.
 * was: 24,473 B (2026-11-09), 29,972 B while it read the core barrel.
 * Raised 25,303 → 25,421 (measured, 2026-11-28): the registry keeps who owns a code and derives the
 * docs-site URL on read (`errorDocsUrl` through core's registry, `docs` absent for an app's code) —
 * the function a per-code, framework-only `docs` link costs every error constructor.
 * Raised 25,421 → 25,451 (measured: 25,451 B, 2026-11-29, Bun 1.4.4). why: +30 B, errorDocsUrl validates the code before building the path (PR #1406) —
 * a `..` code escaped `/errors/`, so a string that is no `X_SCREAMING_SNAKE` code answers the index.
 * Raised 25,451 → 25,468 (measured: 25,468 B, 2026-12-07, Bun 1.4.4), main merged into next. why:
 * +17 B, core's `reviveWireDates` adds a terminal `__proto__` check (main's own +17 B, there under
 * its unchanged 25,303 ceiling).
 */
const RPC_MINIFIED_BYTES_MAX = 25_468;

/** The client module itself, and what an island writes. */
const CLIENT_MODULE = join(import.meta.dir, 'client.ts');
const BARREL = '@ultimat3/action';

afterAll(async () => {
  await rm(FIXTURE_DIR, { recursive: true, force: true });
});

interface Chunk {
  readonly code: string;
  readonly logs: readonly string[];
  readonly modules: readonly string[];
}

async function build(specifier: string, minify: boolean): Promise<Chunk> {
  const entry = join(FIXTURE_DIR, `rpc-${specifier === BARREL ? 'barrel' : 'module'}-${minify}.ts`);
  await Bun.write(
    entry,
    `import { rpc } from ${JSON.stringify(specifier)};\nglobalThis.probe = rpc({ baseUrl: '/' });\n`,
  );
  const built = await Bun.build({ entrypoints: [entry], target: 'browser', format: 'esm', minify });
  const output = built.outputs[0];
  if (!built.success || output === undefined) {
    return expect.unreachable(`rpc did not bundle: ${built.logs.map(String).join('; ')}`);
  }
  const code = await output.text();
  const modules = code
    .split('\n')
    .filter((line) => line.startsWith('// ') && line.includes('packages/'))
    .map((line) => line.slice(line.indexOf('packages/')).replaceAll('\\', '/'));
  return { code, logs: built.logs.map(String), modules };
}

describe('the browser rpc chunk', () => {
  test('builds from client.ts with no warning and names no node: module', async () => {
    const { code, logs } = await build(CLIENT_MODULE, false);
    expect(logs).toEqual([]);
    expect(code).not.toMatch(/["']node:/);
  }, 60_000);

  // The action barrel's server modules still import core's barrel, which reaches `png-pixels.ts`.
  // A static `node:zlib` import there warned in every browser build of `@ultimat3/action`.
  test('through the barrel, builds with no warning and names no node: module', async () => {
    const { code, logs } = await build(BARREL, false);
    expect(logs).toEqual([]);
    expect(code).not.toMatch(/["']node:/);
  }, 60_000);

  test('through the barrel, retains no core titles table and no image module', async () => {
    const { modules } = await build(BARREL, false);
    expect(modules.length).toBeGreaterThan(0);
    expect(modules).not.toContain('packages/core/src/core-error-codes.ts');
    expect(modules).not.toContain('packages/core/src/schema-error-codes.ts');
    expect(modules.filter((module) => module.includes('/image/'))).toEqual([]);
  }, 60_000);

  test(`through the barrel, is at most ${RPC_MINIFIED_BYTES_MAX} bytes minified`, async () => {
    const { code } = await build(BARREL, true);
    expect(code.length).toBeLessThanOrEqual(RPC_MINIFIED_BYTES_MAX);
  }, 60_000);
});
