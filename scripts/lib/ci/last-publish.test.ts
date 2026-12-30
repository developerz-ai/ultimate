// `last-publish.ts`: the baseline both deploy workflows compare a commit with is the commit last
// published. The newest green run was it until 2026-12-30: an older commit's run, green for finding
// nothing to do, then let the next older commit publish over the newer one.

import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from '../run';
import { deployDue } from './deploy-due';
import { type GhText, lastPublish } from './last-publish';

setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

const sha = (letter: string): string => letter.repeat(40);
const STEP = 'prove the pushed tags resolve';

/** GitHub over `runs`, newest first: each one's commit, and what its publishing step came to. */
const github = (runs: readonly (readonly [string, string])[], refuse = 'nothing') => {
  const asked: string[] = [];
  const gh: GhText = async (args) => {
    const call = args.join(' ');
    asked.push(call);
    if (call.includes(refuse)) return undefined;
    if (args[0] === 'run') {
      return JSON.stringify(
        runs.map(([commit], id) => ({ id, title: `deploy-social-demo ${commit}` })),
      );
    }
    const [, conclusion] = runs[Number(/runs\/(\d+)\//.exec(call)?.[1])] ?? ['', null];
    return JSON.stringify([
      { name: 'build', conclusion: 'success' },
      { name: STEP, conclusion },
    ]);
  };
  return { asked, last: () => lastPublish('deploy-social-demo.yml', STEP, 'o/r', gh) };
};

describe('unit · ci · the commit a deploy last published', () => {
  test('a green run that published nothing is passed over', async () => {
    const [a, c] = [sha('a'), sha('c')];
    const { last } = github([
      [a, 'skipped'],
      [c, 'success'],
    ]);
    expect(await last()).toBe(c);
  });

  // main is a, b, c. c's ci ends first and publishes; then a's, which is older; then b's.
  test('of three merges whose checks end out of order, only the newest is left standing', async () => {
    const order = [sha('a'), sha('b'), sha('c')];
    const compared = (base: string, head: string): unknown => ({
      status: order.indexOf(head) > order.indexOf(base) ? 'ahead' : 'behind',
      files: ['packages/core/src/errors.ts'],
    });
    const runs: [string, string][] = [];
    for (const commit of [sha('c'), sha('a'), sha('b')]) {
      const base = await github(runs).last();
      const { due } = deployDue('social', base === undefined ? undefined : compared(base, commit));
      runs.unshift([commit, due ? 'success' : 'skipped']);
    }
    expect(runs.filter(([, came]) => came === 'success').map(([commit]) => commit)).toEqual([
      sha('c'),
    ]);
  });

  test('nothing published, or a call refused: no baseline, and never an older one', async () => {
    const runs: [string, string][] = [
      [sha('b'), 'success'],
      [sha('a'), 'success'],
    ];
    expect(await github([[sha('a'), 'skipped']]).last()).toBeUndefined();
    expect(await github(runs, 'run list').last()).toBeUndefined();
    expect(await github(runs, 'runs/0/jobs').last()).toBeUndefined();
  });

  test('ended runs of main alone are asked for', async () => {
    const { asked, last } = github([]);
    await last();
    expect(asked[0]).toContain('--repo o/r --workflow deploy-social-demo.yml --branch main');
    expect(asked[0]).toContain('--status completed');
  });

  // A name that is in no run of the workflow is a baseline never found, and every commit publishes.
  test.each(['deploy-social-demo.yml', 'deploy-docs-site.yml'])(
    '%s asks for it by a job or a step it has, after what publishes',
    async (file) => {
      const text = await Bun.file(`${repoRoot()}/.github/workflows/${file}`).text();
      const { jobs } = Bun.YAML.parse(text) as {
        jobs: Record<string, { name?: string; steps?: { name?: string; run?: string }[] }>;
      };
      const steps = Object.values(jobs).flatMap((job) => job.steps ?? []);
      const due = steps.find((step) => step.run?.includes('scripts/lib/ci/last-publish.ts'))?.run;
      const named = /--workflow (\S+) \\?\s*--published '([^']+)'/.exec(due ?? '');
      expect(named?.[1]).toBe(file);
      expect([
        ...Object.entries(jobs).map(([id, job]) => job.name ?? id),
        ...steps.map((step) => step.name),
      ]).toContain(named?.[2]);
      expect(due).not.toContain('--status success');
    },
  );

  test('it imports nothing: it runs beside a registry credential, with no install', async () => {
    const text = await Bun.file(`${repoRoot()}/scripts/lib/ci/last-publish.ts`).text();
    expect(text).not.toMatch(/^import /m);
    expect(text).not.toMatch(/\b(?:require|import)\(/);
  });
});
