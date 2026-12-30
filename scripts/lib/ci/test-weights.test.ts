// The committed shard weights: the writer keeps only what a part measured itself, the file on disk
// is the writer's canonical output, ci.yml's shards read it, and weighted shards still merge as one
// corpus exactly once.

import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
// why: Bun ships no temp-directory API; mkdtemp/rm own the fixture directory.
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(); only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { tempTrees } from '@ultimat3/testing';
import { mergeParts } from '../../../packages/cli/src/verify-merge';
import { readTimings, shardFiles } from '../../../packages/cli/src/verify-shard';
import { expr, jobOf, planRows, readWorkflow, text } from '../ci-workflow-read';
import { toPosix } from '../posix-path';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from '../run';
import {
  E2E_WEIGHTS_FILE,
  freshWeights,
  type MeasuredPart,
  medianWeights,
  parseWeights,
  predictedLoads,
  readMeasuredParts,
  renderWeights,
  WEIGHTS_FILE,
} from './test-weights';

// Reads the real tree (the committed weights, ci.yml), so it runs on the repo-scan backstop.
setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

const measured = (
  part: string,
  attempt: number,
  ran: readonly string[],
  timings: Record<string, number>,
): MeasuredPart => ({ part, attempt, ran: { unit: ran }, timings });

describe('unit · test weights · the writer keeps what each part measured itself', () => {
  test('a part`s restored cache entries are dropped; only the files it ran count', () => {
    // unit-1 restored b's stale 9999 from the cache; unit-2 ran b and measured 20.
    const weights = freshWeights([
      measured('unit-1', 1, ['a.test.ts'], { 'a.test.ts': 10.4, 'b.test.ts': 9999 }),
      measured('unit-2', 1, ['b.test.ts'], { 'a.test.ts': 1, 'b.test.ts': 20 }),
    ]);
    expect(weights).toEqual({ 'a.test.ts': 10, 'b.test.ts': 20 });
  });

  test('the newest attempt of a part wins, whatever order the artifacts were read in', () => {
    const old = measured('unit-1', 1, ['a.test.ts'], { 'a.test.ts': 100 });
    const rerun = measured('unit-1', 2, ['a.test.ts'], { 'a.test.ts': 40 });
    expect(freshWeights([rerun, old])).toEqual({ 'a.test.ts': 40 });
    expect(freshWeights([old, rerun])).toEqual({ 'a.test.ts': 40 });
  });

  test('a file a part ran but Bun never timed, or timed as junk, is left out — never 0', () => {
    const weights = freshWeights([
      measured('unit-1', 1, ['a.test.ts', 'b.test.ts', 'c.test.ts'], {
        'a.test.ts': 5,
        'c.test.ts': Number.NaN,
      }),
    ]);
    expect(weights).toEqual({ 'a.test.ts': 5 });
  });

  test('several runs give each file its median, over the runs that measured it', () => {
    expect(
      medianWeights([
        { 'a.test.ts': 90, 'b.test.ts': 10 },
        { 'a.test.ts': 10, 'b.test.ts': 21 },
        { 'a.test.ts': 30, 'new.test.ts': 7 },
      ]),
    ).toEqual({ 'a.test.ts': 30, 'b.test.ts': 16, 'new.test.ts': 7 });
    expect(medianWeights([])).toEqual({});
  });

  test('the rendered file is canonical: sorted keys, integer ms, one trailing newline', () => {
    const doc = {
      measuredAt: '2026-11-16T00:00:00.000Z',
      source: 'ci run 1',
      files: { b: 2, a: 1 },
    };
    const rendered = renderWeights(doc);
    expect(rendered.endsWith('}\n')).toBe(true);
    expect(Object.keys(JSON.parse(rendered).files)).toEqual(['a', 'b']);
    expect(parseWeights(JSON.parse(rendered))).toEqual(doc);
  });

  test('a document that is not the shape is refused with the reason, never read as empty', () => {
    expect(parseWeights([])).toBeTypeOf('string');
    expect(parseWeights({ measuredAt: 'x', source: 's', files: { a: 1 } })).toContain('measuredAt');
    expect(
      parseWeights({ measuredAt: '2026-11-16T00:00:00.000Z', source: '', files: {} }),
    ).toContain('source');
    expect(
      parseWeights({ measuredAt: '2026-11-16T00:00:00.000Z', source: 's', files: { a: 1.5 } }),
    ).toContain('a');
  });
});

describe('unit · test weights · a downloaded CI run, read', () => {
  test('each timings artifact pairs with its part`s document, by part and attempt', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'test-weights-'));
    try {
      const write = async (path: string, value: unknown) => {
        await mkdir(join(dir, path, '..'), { recursive: true });
        await Bun.write(join(dir, path), JSON.stringify(value));
      };
      const doc = (files: readonly string[]) => ({
        steps: [{ name: 'unit', shard: { index: 1, total: 2, corpusHash: 'h', files } }],
      });
      await write('verify-part-unit-1-attempt-1/unit-1.attempt-1.json', doc(['a.test.ts']));
      await write('test-timings-unit-1-attempt-1/test-timings.json', {
        version: 1,
        files: { 'a.test.ts': 7, 'b.test.ts': 3 },
      });
      // A timings artifact with no document cannot say which entries are fresh: skipped.
      await write('test-timings-unit-2-attempt-1/test-timings.json', { files: { 'b.test.ts': 9 } });
      const read = await readMeasuredParts(dir);
      expect(read.parts).toEqual([
        measured('unit-1', 1, ['a.test.ts'], { 'a.test.ts': 7, 'b.test.ts': 3 }),
      ]);
      expect(read.unpaired).toEqual(['test-timings-unit-2-attempt-1']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('unit · test weights · the committed file and ci.yml', () => {
  const root = repoRoot();

  test(`${WEIGHTS_FILE} is the writer's own output: parseable, canonical, never hand-edited`, async () => {
    const raw = await Bun.file(join(root, WEIGHTS_FILE)).text();
    const parsed = parseWeights(JSON.parse(raw));
    if (typeof parsed === 'string') return expect.unreachable(parsed);
    expect(Object.keys(parsed.files).length).toBeGreaterThan(1000);
    expect(raw).toBe(renderWeights(parsed));
  });

  test('every gate shard splits on committed weights that name its files, and its step title says so', async () => {
    const ci = await readWorkflow('ci.yml');
    const sharded = (await planRows(ci)).filter((row) => text(row['shard']) !== '');
    expect(sharded.length).toBeGreaterThan(1);
    for (const row of sharded) {
      const own = text(row['only']) === 'e2e' ? E2E_WEIGHTS_FILE : WEIGHTS_FILE;
      expect([row['part'], row['timings']]).toEqual([row['part'], own]);
    }
    const gate = jobOf(ci, 'gate');
    const run = (gate.steps ?? []).find((step) =>
      text(step.run).includes('scripts/verify.ts --only'),
    );
    expect(text(run?.run)).toContain(`\${SHARD:+--shard "$SHARD" --timings "$TIMINGS"}`);
    expect(run?.env?.['TIMINGS']).toBe(expr('matrix.timings'));
    expect(text(run?.name)).toContain(
      "format('--shard {0} --timings {1}', matrix.shard, matrix.timings)",
    );
  });

  // The deal is only as good as the files it knows: one count-dealt split of `e2e` ran 86 s and 223 s.
  test(`${E2E_WEIGHTS_FILE} times the browser suites, and its two shards are level`, async () => {
    const weights = await readTimings(join(root, E2E_WEIGHTS_FILE));
    const files = [...new Bun.Glob('packages/**/*.e2e.test.{ts,tsx}').scanSync({ cwd: root })]
      .map(toPosix)
      .filter((file) => !file.includes('node_modules'));
    const unknown = files.filter((file) => !Object.hasOwn(weights, file));
    // A new suite weighs the mean until the next measurement; a file full of strangers is stale.
    expect(unknown.length / files.length).toBeLessThan(0.2);
    const [one = 0, two = 0] = predictedLoads({ e2e: files }, weights, 2, true);
    expect(Math.max(one, two) / Math.min(one, two)).toBeLessThan(1.15);
  });
});

// A file of 2026-11-16 dealt every shard until 2026-12-25: 433 of `cli`'s 1,409 files were strangers
// to it, and `packages (4/8)` ran 343 s beside shards of 90 to 174 s. Nothing said so. Asked by the
// weekly run on main, whose red opens an issue: a date must not turn a pull request red.
describe.skipIf(process.platform !== 'linux')('unit · test weights · how old they are', () => {
  const trees = tempTrees();
  afterAll(() => trees.dispose());

  /** What the step reads for now: its own clock moved on while a slow runner started it. */
  const NOW = Date.parse('2026-12-25T06:00:00.000Z');

  async function asked(secondsOld: number): Promise<{ code: number | null; out: string }> {
    const cwd = trees.make('weights-age-');
    const measuredAt = new Date(NOW - secondsOld * 1_000).toISOString();
    await Bun.write(
      join(cwd, WEIGHTS_FILE),
      JSON.stringify({ measuredAt, source: 's', files: {} }),
    );
    const { step } = await ageStep();
    // `date +%s` alone is the clock; `date -d <instant>` reads the one it is given.
    const clock = `date() { if [ "$*" = '+%s' ]; then echo ${String(NOW / 1_000)}; else command date "$@"; fi; }`;
    const child = Bun.spawnSync(['bash', '-e', '-c', `${clock}\n${text(step?.run)}`], {
      cwd,
      timeout: 30_000,
    });
    return { code: child.exitCode, out: child.stdout.toString() };
  }

  const ageStep = async () => {
    const steps = jobOf(await readWorkflow('ci.yml'), 'packages-merge').steps ?? [];
    return { step: steps.find((step) => text(step.run).includes(WEIGHTS_FILE)) };
  };

  test('the weekly run asks, whatever the fold before it answered, and no other event does', async () => {
    const { step } = await ageStep();
    expect(step?.if).toBe(expr("!cancelled() && github.event_name == 'schedule'"));
  });

  test('three weeks are fine, and past them the step is red with the command that measures anew', async () => {
    const weeks = 21 * 86_400;
    const { code: fine, out: age } = await asked(weeks);
    expect(fine).toBe(0);
    expect(age).toContain('was measured 21 d 0 h ago');
    // By the second, not by whole days: 21 days and 23 hours passed as 21.
    const { code, out } = await asked(weeks + 1);
    expect(code).toBe(1);
    expect(out).toContain('::error title=Test weights are over 21 days old::');
    expect(out).toContain('gh run download "$run" -R developerz-ai/ultimate -p');
    expect(out).toContain('bun run scripts/test-weights.ts .x/ci-run/*');
  });
});

describe('unit · test weights · weighted shards are still one corpus exactly once', () => {
  const FILES = ['a.test.ts', 'b.test.ts', 'c.test.ts', 'd.test.ts', 'e.test.ts', 'new.test.ts'];
  const WEIGHTS = { 'a.test.ts': 90, 'b.test.ts': 50, 'c.test.ts': 40, 'd.test.ts': 10 };
  const slice = (index: number, weights?: Record<string, number>) => ({
    file: `unit-${String(index)}.json`,
    durationMs: 1,
    steps: [
      {
        name: 'unit',
        ok: true,
        durationMs: 1,
        skipped: false,
        findings: [],
        tests: { ran: 1, skipped: 0 },
        shard: shardFiles(FILES, { index, total: 3 }, weights),
      },
    ],
  });

  test('three weighted parts merge green', () => {
    const result = mergeParts(
      [1, 2, 3].map((i) => slice(i, WEIGHTS)),
      undefined,
      ['unit'],
    );
    expect(result.ok).toBe(true);
  });

  test('one part split without the weights is red: a file ran twice or nowhere', () => {
    const result = mergeParts([slice(1, WEIGHTS), slice(2), slice(3, WEIGHTS)], undefined, [
      'unit',
    ]);
    expect(result.ok).toBe(false);
  });

  test('the predicted loads are what shardFiles deals, costed by the weights and their mean', () => {
    // The dealer's own answer, summed: a file the weights do not know costs their mean, 47.5.
    const loads = predictedLoads({ unit: FILES }, WEIGHTS, 3, true);
    const dealt = [1, 2, 3].map((index) =>
      shardFiles(FILES, { index, total: 3 }, WEIGHTS).files.reduce(
        (sum, file) => sum + ((WEIGHTS as Record<string, number>)[file] ?? 47.5),
        0,
      ),
    );
    expect(loads).toEqual(dealt);
    expect(predictedLoads({ unit: FILES }, WEIGHTS, 3, false)).toEqual([100, 97.5, 87.5]);
  });
});
