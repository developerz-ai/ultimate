// The factory lint and the seed run on the unit pool's idle end: once each, never beside a full
// pool, and with nothing of theirs lost whoever starts them.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory primitive and no recursive delete.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(); only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import type { ExecResult, Runner } from './exec';
import { runCovered } from './verify-coverage-run';
import { FACTORIES_FILE } from './verify-factories';
import { SEEDS_PROBE_MARKER } from './verify-seeds';
import { unitProbes } from './verify-unit-probes';

let root = '';

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'ultimate-unit-probes-'));
  await Bun.write(join(root, FACTORIES_FILE), 'export const factories = {};\n');
  await Bun.write(join(root, 'packages/db/seeds/dev.ts'), 'export {};\n');
});
afterAll(() => rm(root, { recursive: true, force: true }));

type Child = 'slice' | 'factories' | 'seeds';

const childOf = (command: readonly string[]): Child =>
  command.includes('--eval')
    ? 'factories'
    : command.some((arg) => arg.endsWith('verify-seeds-probe.ts'))
      ? 'seeds'
      : 'slice';

const answered = (command: readonly string[], stdout = ''): ExecResult => ({
  command,
  ok: true,
  code: 0,
  stdout,
  stderr: '',
  durationMs: 1,
});

const REFUSED = {
  factory: 'org',
  trait: null,
  strategy: 'build',
  code: 'X_FAKE',
  cause: 'no name',
};

/** What each probe child prints: a refused factory, and a clean seed run. */
const report = (command: readonly string[]): string =>
  childOf(command) === 'factories'
    ? JSON.stringify([REFUSED])
    : childOf(command) === 'seeds'
      ? `${SEEDS_PROBE_MARKER}[]`
      : '';

/** Children that end only when told to, so the order they START in is the scheduler's alone. */
const heldRunner = () => {
  const started: Child[] = [];
  const release: (() => void)[] = [];
  const waiting: { readonly count: number; readonly resolve: () => void }[] = [];
  let live = 0;
  let peak = 0;
  const runner: Runner = async (command) => {
    started.push(childOf(command));
    live += 1;
    peak = Math.max(peak, live);
    const ended = new Promise<void>((resolve) => release.push(resolve));
    for (const one of waiting) if (started.length >= one.count) one.resolve();
    await ended;
    live -= 1;
    return answered(command, report(command));
  };
  /** The children started by the time `count` have: told by the start itself, never by a clock. */
  const after = async (count: number): Promise<readonly Child[]> => {
    if (started.length < count) {
      await new Promise<void>((resolve) => waiting.push({ count, resolve }));
    }
    return [...started];
  };
  return { started, runner, after, end: (at: number) => release[at]?.(), peak: () => peak };
};

describe('unit · the factory lint and the seed run share the suite pool', () => {
  test('a job beside the suite starts on a worker with no slice left, and never widens the pool', async () => {
    const held = heldRunner();
    // Jobs that start their child at once, so a pool that ran both together would show both here.
    const job = (command: readonly string[]) => () => held.runner(command, { cwd: root });
    const suite = runCovered({
      root,
      runner: held.runner,
      files: ['apps/a/a.test.ts', 'apps/b/b.test.ts', 'apps/c/c.test.ts'],
      workers: 2,
      sliceFiles: 1,
      beside: [job(['bun', '--eval', '1']), job(['bun', 'verify-seeds-probe.ts'])],
    });
    expect(await held.after(2)).toEqual(['slice', 'slice']);
    held.end(0);
    // A slice was left, so the free worker takes it before either job.
    expect(await held.after(3)).toEqual(['slice', 'slice', 'slice']);
    held.end(1);
    expect(await held.after(4)).toEqual(['slice', 'slice', 'slice', 'factories']);
    held.end(3);
    expect(await held.after(5)).toEqual(['slice', 'slice', 'slice', 'factories', 'seeds']);
    held.end(2);
    held.end(4);
    await suite;
    expect(held.peak()).toBe(2);
  });

  test('the pool ran both probes: reading the findings spawns nothing more', async () => {
    const started: Child[] = [];
    const runner: Runner = async (command) => {
      started.push(childOf(command));
      return answered(command, report(command));
    };
    const probes = unitProbes(root, runner);
    const files = ['apps/a/a.test.ts'];
    await runCovered({ root, runner, files, workers: 1, beside: probes.jobs });
    expect(started).toEqual(['slice', 'factories', 'seeds']);
    const findings = await probes.findings();
    expect(findings.map((finding) => finding.code)).toEqual(['X_TEST_FACTORY_INVALID']);
    expect(started).toHaveLength(3);
  });

  test('a run whose pool took neither still runs both, once', async () => {
    const started: Child[] = [];
    const probes = unitProbes(root, async (command) => {
      started.push(childOf(command));
      return answered(command, report(command));
    });
    expect(await probes.findings()).toHaveLength(1);
    expect(await probes.findings()).toHaveLength(1);
    expect(started.sort()).toEqual(['factories', 'seeds']);
  });

  test('a probe that throws does not end the suite: it surfaces where its findings are read', async () => {
    const refusal = new TypeError('the runner is gone');
    const probes = unitProbes(root, async (command) => {
      if (childOf(command) === 'seeds') throw refusal;
      return answered(command, report(command));
    });
    for (const job of probes.jobs) await job();
    await expect(probes.findings()).rejects.toBe(refusal);
  });
});
