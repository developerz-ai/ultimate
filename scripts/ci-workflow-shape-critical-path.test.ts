// What a pull request waits for in ci.yml, held to what carries data: the gate and the app gates
// start at once, the jobs prose can skip wait on one short question, and only a merge waits on the
// parts it folds. Split from `ci-workflow-shape.test.ts`; the measured cost of each edge is in
// docs/history/ci-split.md (2026-12-23).

import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { actionSteps } from './lib/ci/action-read';
import { type Job, jobOf, readWorkflow, type Step, text } from './lib/ci-workflow-read';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './lib/run';
import { evaluateIf } from './lib/workflow-if';

setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

const ci = await readWorkflow('ci.yml');
const jobs = Object.entries(ci.jobs ?? {});
const PULL = { 'github.event_name': 'pull_request', 'github.ref': 'refs/pull/1/merge' };
const runsOnPull = (job: Job): boolean => evaluateIf(text(job.if), PULL) === true;
const needsOf = (job: Job): readonly string[] =>
  typeof job.needs === 'string' ? [job.needs] : [...(job.needs ?? [])];
/** The jobs `name` really waits for on a pull request: a needed job whose `if` is false is skipped. */
const waitsOn = (name: string): readonly string[] =>
  needsOf(jobOf(ci, name)).filter((need) => runsOnPull(jobOf(ci, need)));

/** The only waits a pull request may have, and the data each carries. */
const EDGES: Readonly<Record<string, readonly string[]>> = {
  verify: ['gate'],
  'packages-merge': ['changes', 'packages'],
};
/**
 * Skipped when `changes` says the diff is prose, so they wait for its answer and nothing else. Not
 * `packages`, the end of nearly every run: its shards ask for themselves (`ci-workflow-changes.test.ts`).
 */
const ASK_CHANGES = [
  'fault-drills',
  'scaffold-smoke',
  'container',
  'compose-deploy',
  'windows',
  'macos',
];

describe('unit · ci.yml · a pull request waits only for data', () => {
  test('the gate, the app gates and every pull-request-only job start at once', () => {
    const waits = jobs
      .filter(([name, job]) => runsOnPull(job) && !ASK_CHANGES.includes(name))
      .flatMap(([name]) => {
        const got = waitsOn(name);
        return JSON.stringify(got) === JSON.stringify(EDGES[name] ?? []) ? [] : [[name, got]];
      });
    expect(
      waits,
      'a wait costs its queue and its setup: hand the data over some other way',
    ).toEqual([]);
  });

  test('the jobs prose can skip wait on changes alone', () => {
    for (const name of ASK_CHANGES)
      expect({ [name]: waitsOn(name) }).toEqual({ [name]: ['changes'] });
  });
});

describe('unit · ci.yml · the changes question costs no install', () => {
  const steps = jobOf(ci, 'changes').steps ?? [];
  const uses = (prefix: string): Step | undefined =>
    steps.find((step) => text(step.uses).startsWith(prefix));
  const sparse = text(uses('actions/checkout@')?.with?.['sparse-checkout'])
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');

  test('Bun alone, from .bun-version: no setup composite, and a script that may install nothing', async () => {
    expect(uses('./.github/actions/setup')).toBeUndefined();
    // Asked for once more when its download is refused (`ci-bun-again.test.ts`).
    expect(uses('oven-sh/setup-bun@')).toBeUndefined();
    expect(uses('./.github/actions/bun')?.with).toEqual({
      'bun-version': `\${{ steps.bun.outputs.version }}`,
    });
    expect(text(steps.find((step) => step.id === 'bun')?.run)).toContain('< .bun-version');
    expect(sparse).toContain('.github/actions');
    const asked = steps.find((step) => step.id === 'classify');
    expect(asked?.uses).toBe('./.github/actions/changes');
    const inside = await actionSteps('changes');
    const classify = text(inside.find((step) => step.id === 'classify')?.run);
    // Without the flag, Bun fetches a missing import from npm instead of failing on it.
    expect(classify).toContain('bun --no-install run scripts/ci-changes.ts');
  });

  // The checkout is sparse, so an import outside these paths is a red `changes` on the runner.
  test('every module the classifier loads is inside the sparse checkout, none in node_modules', async () => {
    expect(sparse.length).toBeGreaterThan(0);
    const root = repoRoot();
    const built = await Bun.build({
      entrypoints: [`${root}/scripts/ci-changes.ts`],
      target: 'bun',
      metafile: true,
    });
    const inputs = Object.keys(built.metafile?.inputs ?? {}).map((path) =>
      path.replaceAll('\\', '/'),
    );
    expect(inputs.length).toBeGreaterThan(1);
    // The action that asks, and the retry it fetches through, are files of the checkout too.
    inputs.push('.github/actions/changes/action.yml', '.github/actions/git-again.sh');
    expect(inputs.filter((path) => !sparse.some((dir) => path.startsWith(`${dir}/`)))).toEqual([]);
  });
});
