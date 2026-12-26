// `x test e2e` runs the e2e suite the way the gate's `e2e` step does: in an app root, with a
// browser on the machine, under `@ultimat3/testing`'s e2e preload with the app root and the device
// zone named — the preload spawns the app and the browser-backed cases run. Without it every one of
// them skipped: `x test e2e` never opened a browser.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun ships no mkdtemp or recursive remove.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os'; // why: Bun exposes no temp-directory root.
import { join } from 'node:path'; // why: Bun exposes no path-join primitive.
import { APP_CONFIG_FILE } from '@ultimat3/core';
import { CHROME_PATH_ENV } from '@ultimat3/scraping/cdp';
import { E2E_NAMED_OPT_OUT_ENV, E2E_ROOT_ENV } from '@ultimat3/testing';
import type { ExecOptions, Runner } from './exec';
import { renderHuman, renderJson } from './output';
import { runShards } from './test-shards';
import { E2E_TIME_ZONE, e2ePreload } from './verify-e2e';

interface Call {
  readonly command: readonly string[];
  readonly env: ExecOptions['env'];
}

const recorder = (e2eVerdict: 'pass' | 'skip' | 'fail'): { calls: Call[]; runner: Runner } => {
  const calls: Call[] = [];
  const runner: Runner = async (command, options) => {
    calls.push({ command, env: options.env });
    const verdict = command.includes('./e2e/home.e2e.test.ts') ? e2eVerdict : 'pass';
    const code = verdict === 'fail' ? 1 : 0;
    return {
      command,
      code,
      ok: code === 0,
      stdout: '',
      stderr: ` ${verdict === 'pass' ? 1 : 0} pass\n ${verdict === 'skip' ? 1 : 0} skip\n ${code} fail\nRan 1 test across 1 file.\n`,
      durationMs: 1,
    };
  };
  return { calls, runner };
};

const roots: string[] = [];
const root = (app: boolean): string => {
  const dir = mkdtempSync(join(tmpdir(), 'x-test-e2e-'));
  roots.push(dir);
  if (app)
    writeFileSync(join(dir, APP_CONFIG_FILE), "export const config = { name: 'fixture-app' };\n");
  return dir;
};

afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const FILES = [
  { path: 'e2e/home.e2e.test.ts', bytes: 100 },
  { path: 'apps/web/a.test.ts', bytes: 100 },
];

/** A browser `findChrome` accepts: a declared `CHROME_PATH` that exists. */
const withBrowser = { ...Bun.env, [CHROME_PATH_ENV]: process.execPath };
/** A declared `CHROME_PATH` that names nothing: inside the run's own root, never a shared one. */
const noBrowser = (dir: string) => ({
  ...Bun.env,
  [CHROME_PATH_ENV]: join(dir, 'no-such-browser'),
});

const run = async (
  dir: string,
  env: Readonly<Record<string, string | undefined>>,
  verdict: 'pass' | 'skip' | 'fail' = 'pass',
  type?: 'e2e',
) => {
  const { calls, runner } = recorder(verdict);
  const result = await runShards({
    root: dir,
    runner,
    env,
    workers: 2,
    ...(type === undefined ? { files: FILES } : { type, files: FILES.slice(0, 1) }),
  });
  const e2e = calls.find((call) => call.command.includes('./e2e/home.e2e.test.ts'));
  const unit = calls.find((call) => call.command.includes('./apps/web/a.test.ts'));
  return { e2e, unit, result };
};

describe('x test: the e2e pass drives a browser, as the gate does', () => {
  test('an app with a browser: the e2e pass runs under the preload, root and zone named', async () => {
    const dir = root(true);
    const { e2e, unit } = await run(dir, withBrowser);
    expect(e2e?.command.slice(0, 4)).toEqual(['bun', 'test', '--preload', e2ePreload()]);
    expect(e2e?.env?.[E2E_ROOT_ENV]).toBe(dir);
    expect(e2e?.env?.[E2E_NAMED_OPT_OUT_ENV]).toBe('1');
    expect(e2e?.env?.['TZ']).toBe(E2E_TIME_ZONE);
    // The other pass is untouched: no app spawned beside a unit run.
    expect(unit?.command).not.toContain('--preload');
    expect(unit?.env?.[E2E_ROOT_ENV]).toBeUndefined();
    expect(unit?.env?.[E2E_NAMED_OPT_OUT_ENV]).toBeUndefined();
  });

  test('no browser: only the e2e pass is marked and skipped in a mixed run', async () => {
    const dir = root(true);
    const { e2e, unit, result } = await run(dir, noBrowser(dir), 'skip');
    expect(e2e?.command).not.toContain('--preload');
    expect(e2e?.env?.[E2E_ROOT_ENV]).toBeUndefined();
    // The named files on this child's argv must not fail a bare `bun test` over them.
    expect(e2e?.env?.[E2E_NAMED_OPT_OUT_ENV]).toBe('1');
    expect(unit?.env?.[E2E_NAMED_OPT_OUT_ENV]).toBeUndefined();
    expect(result.exitCode).toBe(0);
    expect(result.steps?.[0]).toMatchObject({ ok: true });
    expect(result.steps?.[0]?.skipped).not.toBe(true);
    expect(result.steps?.[1]).toMatchObject({ skipped: true, tests: { ran: 0, skipped: 1 } });
    expect(result.summary).toContain('1 of 2 steps passed');
    expect(result.summary).toContain('1 skipped: e2e');
  });

  test('a browserless e2e-only run reports a skip, not a failure or pass', async () => {
    const dir = root(true);
    const { result } = await run(dir, noBrowser(dir), 'skip', 'e2e');
    expect(result.exitCode).toBe(0);
    expect(result.steps?.[0]).toMatchObject({ skipped: true, findings: [] });
    expect(renderHuman(result)).toContain('- e2e');
    expect(renderHuman(result)).not.toContain('✓ e2e');
    expect(result.summary).toContain('0 of 1 steps passed');
    expect(result.summary).toContain('1 skipped: e2e');
    expect(JSON.parse(renderJson(result))).toMatchObject({
      ok: true,
      steps: [{ skipped: true, tests: { ran: 0, skipped: 1 }, findings: [] }],
    });
  });

  test('a real e2e child failure is red even without a browser', async () => {
    const dir = root(true);
    const { result } = await run(dir, noBrowser(dir), 'fail', 'e2e');
    expect(result.exitCode).toBe(1);
    expect(result.steps?.[0]?.skipped).not.toBe(true);
    expect(result.steps?.[0]?.findings[0]?.code).toBe('X_TEST_FAILED');
  });

  test('not an app: nothing to spawn, so no preload', async () => {
    const { e2e } = await run(root(false), withBrowser);
    expect(e2e?.command).not.toContain('--preload');
  });

  test('x test e2e — the typed run — launches the same way', async () => {
    const dir = root(true);
    const { calls, runner } = recorder('pass');
    const e2eOnly = FILES.filter((file) => file.path.startsWith('e2e/'));
    await runShards({
      root: dir,
      runner,
      env: withBrowser,
      files: e2eOnly,
      workers: 1,
      type: 'e2e',
    });
    const [call] = calls;
    expect(call?.command.slice(0, 4)).toEqual(['bun', 'test', '--preload', e2ePreload()]);
    expect(call?.env?.[E2E_ROOT_ENV]).toBe(dir);
    expect(call?.env?.['TZ']).toBe(E2E_TIME_ZONE);
  });
});
