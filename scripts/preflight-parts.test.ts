// `bun run preflight` over a unit coverage cuts into parts: each part is a verdict of its own, and the
// unit is judged on all of them together, or said to be unjudged.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun writes no file times; a stale document is one with an old mtime.
import { utimesSync } from 'node:fs';
import { renderWeights, WEIGHTS_FILE } from './lib/ci/test-weights';
import type { PartDocument, UnitPart } from './lib/coverage-parts';
import { PARTS_DIR, partDocument, partFile, partName } from './lib/coverage-parts';
import { unitPlan } from './lib/coverage-units';
import { preflight } from './preflight';
import { dropRepos, repo, result } from './preflight-fixture';
import type { StepRunner } from './preflight-step';

afterAll(dropRepos);

describe('a unit cut into parts', () => {
  /** `core`, which no coverage pin names, heavy enough by its weights to be cut in two. */
  const cutRepo = async (): Promise<{ dir: string; plan: readonly UnitPart[] }> => {
    const dir = await repo();
    for (const name of ['a', 'b'])
      await Bun.write(`${dir}/packages/core/src/${name}.test.ts`, '// one part\n');
    const files = {
      'packages/core/src/a.test.ts': 1_000_000,
      'packages/core/src/b.test.ts': 1_000_000,
    };
    await Bun.write(
      `${dir}/${WEIGHTS_FILE}`,
      renderWeights({ measuredAt: '2026-01-01T00:00:00Z', source: 'a fixture', files }),
    );
    await Bun.write(`${dir}/packages/core/src/a.ts`, '2;\n');
    const plan = unitPlan(dir, 'core');
    expect(plan.map(partName)).toEqual(['core#1/2', 'core#2/2']);
    return { dir, plan };
  };
  /** What the gate leaves for one part: `a.ts`, its `hit` lines run and its `miss` lines not. */
  const doc = (part: UnitPart, hit: number[], miss: number[]): PartDocument =>
    partDocument(
      part,
      { 'packages/core/src/a.ts': { hit, miss, funcsFound: 1, funcsHit: 1 } },
      { seconds: 9, workers: 4 },
    );
  /** The gate over one part: writes what `docs` holds for it, or answers red. */
  const gate =
    (dir: string, docs: Readonly<Record<string, PartDocument | 'red'>>): StepRunner =>
    async (command) => {
      const one = docs[command[4] ?? ''];
      if (one === 'red') {
        return result(
          '{"ok":false,"findings":[{"code":"X_TEST_FAILED","cause":"c","fix":"f","at":"packages/core"}]}',
          1,
        );
      }
      if (one !== undefined)
        await Bun.write(`${dir}/${PARTS_DIR}/${partFile(one)}`, JSON.stringify(one));
      return result('{"ok":true,"findings":[]}');
    };
  const coverage = (steps: readonly { readonly name: string; readonly ok: boolean }[]) =>
    steps.filter((step) => step.name.startsWith('coverage')).map((step) => [step.name, step.ok]);

  test('every part is its own verdict, said as it settles, and the unit is judged on the fold', async () => {
    const { dir, plan } = await cutRepo();
    const [one, two] = plan as [UnitPart, UnitPart];
    const said: string[] = [];
    // Neither part covers `a.ts` alone; together they do.
    const docs = { 'core#1/2': doc(one, [1], [2]), 'core#2/2': doc(two, [2], [1]) };
    const green = await preflight(dir, gate(dir, docs), [], (step) => said.push(step.name));
    expect(green.ours).toEqual([]);
    expect(coverage(green.steps)).toEqual([
      ['coverage core#1/2', true],
      ['coverage core#2/2', true],
      ['coverage core', true],
    ]);
    expect(said).toEqual(green.steps.map((step) => step.name));
    // And the bar is the whole unit's: a line no part reached is a red fold over green parts.
    const short = { ...docs, 'core#2/2': doc(two, [], [1, 2]) };
    const red = await preflight(dir, gate(dir, short));
    expect(coverage(red.steps).at(-1)).toEqual(['coverage core', false]);
    expect(red.ours.map((finding) => finding.code)).toEqual(['X_COVERAGE_BELOW']);
  });

  test('a red part keeps the others’ verdicts, and the unit is said unjudged, never green', async () => {
    const { dir, plan } = await cutRepo();
    const [one] = plan as [UnitPart, UnitPart];
    const red = await preflight(
      dir,
      gate(dir, { 'core#1/2': doc(one, [1, 2], []), 'core#2/2': 'red' }),
    );
    expect(coverage(red.steps)).toEqual([
      ['coverage core#1/2', true],
      ['coverage core#2/2', false],
      ['coverage core', false],
    ]);
    expect(red.steps.find((step) => step.name === 'coverage core')?.note).toBe(
      'not judged: core#2/2 is red',
    );
    expect(red.ours.map((finding) => finding.code)).toEqual(['X_TEST_FAILED']);
  });

  test('a document an earlier run left is not this run’s part', async () => {
    const { dir, plan } = await cutRepo();
    const [one, two] = plan as [UnitPart, UnitPart];
    const old = `${dir}/${PARTS_DIR}/${partFile(two)}`;
    await Bun.write(old, JSON.stringify(doc(two, [1, 2], [])));
    utimesSync(old, new Date(0), new Date(0));
    const red = await preflight(dir, gate(dir, { 'core#1/2': doc(one, [1, 2], []) }));
    expect(red.ours.map((finding) => finding.code)).toEqual(['X_COVERAGE_UNMEASURED']);
    expect(red.ours[0]?.cause).toContain('core#2/2');
  });
});
