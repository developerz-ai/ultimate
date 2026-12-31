// The shape of `.github/workflows/bench.yml` that keeps its weekly figures arriving: triggers that
// actually fire, and a pull-request step whose refusal names what it needs and what that costs. Reads
// the REAL workflow — each assertion is one a quiet edit to it would break with nothing red.

import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { tempTrees } from '../../packages/testing/src/temp-tree';
import { CLAIMS, CLAIMS_FILE } from '../lib/bench-claims-table';
import { REPO_SCAN_TIMEOUT_MS, repoRoot, run } from '../lib/run';

setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

const trees = tempTrees();
afterAll(() => trees.dispose());

interface Step {
  readonly id?: string;
  readonly name?: string;
  readonly if?: string;
  readonly run?: string;
  readonly uses?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly with?: Readonly<Record<string, unknown>>;
}

interface Job {
  readonly needs?: string;
  readonly if?: string;
  readonly permissions?: Readonly<Record<string, string>>;
  readonly outputs?: Readonly<Record<string, string>>;
  readonly steps?: readonly Step[];
}

interface Workflow {
  readonly on?: Readonly<Record<string, unknown>>;
  readonly env?: Readonly<Record<string, string>>;
  readonly jobs?: Readonly<Record<string, Job>>;
}

const workflow = Bun.YAML.parse(
  await Bun.file(`${repoRoot()}/.github/workflows/bench.yml`).text(),
) as Workflow;
const steps = workflow.jobs?.['bench']?.steps ?? [];
const publish = workflow.jobs?.['publish'];
const pr = publish?.steps?.find((step) => step.run?.includes('gh pr create'));
/** The step's shell without its comment lines: asked of the code, never the prose. */
const prShell = (pr?.run ?? '')
  .split('\n')
  .filter((line) => !/^\s*#/.test(line))
  .join('\n');

describe('unit · bench.yml fires on triggers that can fire', () => {
  test('a weekly schedule and a manual dispatch — never `release`', () => {
    // release-tag.yml creates every Release with GITHUB_TOKEN, and an event that token raises
    // starts no workflow run: a `release` trigger here never fired once (no bench run between
    // 2026-11-10 and 31.22.3, twenty-odd Releases later) while the docs said "on each release".
    expect(Object.keys(workflow.on ?? {})).toEqual(['schedule', 'workflow_dispatch']);
  });

  // was: "the job token writes only the branch and the pull request"
  test('the job token writes the branch, the pull request, and the dispatch that gives it CI', () => {
    expect(publish?.permissions).toEqual({
      actions: 'write',
      contents: 'write',
      'pull-requests': 'write',
    });
  });

  // The first hour installs whatever npm serves as `create-ultimate@latest`, scripts and all.
  test('the job that runs the published packages reads only; the one that writes runs none', () => {
    expect(workflow.jobs?.['bench']?.permissions).toEqual({ contents: 'read' });
    // Commands, not the prose of the pull request it writes.
    expect(prShell).not.toMatch(/^\s*(?:bun|bunx|npm|npx)\b/m);
    expect(JSON.stringify(publish)).not.toContain('setup');
  });
});

describe('unit · a new measurement supersedes the last one', () => {
  test('one fixed branch, force-pushed, and an open pull request is updated, never doubled', () => {
    // A branch per run left #1140 and #1172 open side by side, each unmergeable by the next week.
    expect(prShell).toContain("BRANCH='bench/re-measured'");
    expect(prShell).not.toContain('BRANCH="bench/');
    expect(prShell).toContain('git push --force');
    expect(prShell).toContain('gh pr list --head "$BRANCH" --state open');
    expect(prShell).toContain('gh pr edit "$OPEN"');
    // The `exit 0` is what keeps an updated pull request from falling through to a refused create.
    expect(prShell).toMatch(/gh pr edit "\$OPEN" --body "\$BODY"\n\s+exit 0\n/);
    expect(prShell).toContain('if ! gh pr create');
    expect(prShell.indexOf('gh pr edit "$OPEN"')).toBeLessThan(
      prShell.indexOf('if ! gh pr create'),
    );
  });
});

describe('unit · the pull request carries the pages that state its figures', () => {
  const published = (workflow.env?.['PUBLISHED'] ?? '').trim().split('\n');
  const measured = steps.flatMap((step) => [...(step.run ?? '').matchAll(/--out (\S+)/g)]);

  // A page left off the list keeps last week's figure, and the pull request is red as opened (#2155).
  test('the files are the results it measures and every page a claim of theirs is on', () => {
    const results = measured.map(([, file]) => file ?? '');
    const pages = CLAIMS.filter((claim) => results.includes(claim.file)).map(
      (claim) => claim.doc ?? CLAIMS_FILE,
    );
    expect(results).toHaveLength(3);
    expect([...published].sort()).toEqual([...new Set([...results, ...pages])].sort());
  });

  test('the pages are written once everything is measured, and reach `publish` unwritten too', () => {
    const write = steps.findIndex((step) => step.run?.includes('scripts/bench-claims.ts --write'));
    const last = steps.findLastIndex((step) => step.run?.includes('--out '));
    expect(write).toBeGreaterThan(last);
    expect(write).toBeLessThan(steps.length - 1);
    expect(steps[write]?.id).toBe('pages');
    expect(workflow.jobs?.['bench']?.outputs).toEqual({
      pages: `\${{ steps.pages.outcome }}`,
    });
    expect(pr?.env?.['PAGES']).toBe(`\${{ needs.bench.outputs.pages }}`);
  });
});

// A load run whose server never answers writes no file. Last week's was still on the disk, and went
// into the pull request beside this week's first hour.
describe('unit · figures of two weeks are never published together', () => {
  const published = workflow.env?.['PUBLISHED'] ?? '';
  const results = published.split('\n').filter((file) => file.endsWith('.json'));
  /** Whether the step's shell went well over the results, one not written, and which are left. */
  const shell = async (step: Step | undefined, unwritten = '') => {
    const cwd = await trees.make('bench-measured-');
    for (const file of results.filter((one) => one !== unwritten))
      await Bun.write(`${cwd}/${file}`, 'last week');
    const env = { PATH: process.env['PATH'] ?? '', PUBLISHED: published };
    const script = (step?.run ?? 'exit 9').replace(/^.*first-hour\.ts.*$/m, '');
    const { ok } = await run(['bash', '-e', '-o', 'pipefail', '-c', script], { cwd, env });
    const left = await Promise.all(results.map((file) => Bun.file(`${cwd}/${file}`).exists()));
    return { ok, left: results.filter((_file, at) => left[at]) };
  };

  test('the committed results are gone before anything is measured', async () => {
    const first = steps.find((step) => step.run?.includes('scripts/bench/first-hour.ts'));
    expect(results).toHaveLength(3);
    expect(await shell(first)).toEqual({ ok: true, left: [] });
  });

  test('with one of the three not written, the pages and the upload do not run', async () => {
    const measured = steps.find((step) => step.id === 'measured');
    expect((await shell(measured)).ok).toBe(true);
    for (const file of results) expect((await shell(measured, file)).ok, file).toBe(false);
    const last = steps.findLastIndex((step) => step.run?.includes('--out '));
    expect(steps.indexOf(measured as Step)).toBe(last + 1);
  });
});

describe('unit · a refused pull request names what it needs and what that costs', () => {
  test('gh pr create is guarded, and its failure prints the exact fix and fails the run', () => {
    expect(pr?.if).toBeUndefined();
    expect(prShell).toContain('if ! gh pr create');
    expect(prShell).toContain('::error::');
    expect(prShell).toContain('needs GitHub Actions allowed to create pull requests');
    expect(prShell).toContain('required reviews must come from CODEOWNERS');
    expect(prShell).toContain(`gh pr create --head \${BRANCH} --fill`);
    // The approve switch also lets any workflow's token approve a pull request, defeating a
    // one-review branch protection: it is never the printed remedy.
    expect(prShell).not.toContain('can_approve_pull_request_reviews');
    expect(prShell).toContain('exit 1');
    expect(prShell).not.toContain('|| true');
  });
});

describe('unit · a first hour measures a release the registry already serves', () => {
  const registry = steps.find((step) => step.id === 'registry');
  const firstHour = steps.find((step) => step.run?.includes('scripts/bench/first-hour.ts'));

  test('the wait comes before the first hour and hands it the version it checked', () => {
    const waitAt = steps.indexOf(registry as Step);
    const firstHourAt = steps.indexOf(firstHour as Step);
    expect(waitAt).toBeGreaterThanOrEqual(0);
    expect(firstHourAt).toBeGreaterThanOrEqual(0);
    expect(waitAt).toBeLessThan(firstHourAt);
    expect(registry?.run).toContain('application/vnd.npm.install-v1+json');
    // bash -e with pipefail: a lookup that fails must be one more poll, never the step's end.
    expect(registry?.run).toMatch(/v="\$\(curl [^\n]*\)" \|\| v=''/);
    expect(registry?.run).toContain('>> "$GITHUB_OUTPUT"');
    expect(firstHour?.env?.['VERSION']).toBe(`\${{ steps.registry.outputs.version }}`);
    expect(firstHour?.run).toContain('--version "$VERSION"');
  });

  // The figures cross jobs as one artifact, uploaded by a red first hour too. Behind a red registry
  // wait `pages` is skipped, and so is `publish`: the artifact in the run is an earlier attempt's.
  test('the results reach the publishing job, red first hour or not', () => {
    const upload = steps.find((step) => step.uses?.startsWith('actions/upload-artifact@'));
    const download = publish?.steps?.find((step) =>
      step.uses?.startsWith('actions/download-artifact@'),
    );
    expect(steps.indexOf(upload as Step)).toBe(steps.length - 1);
    expect(upload?.with).toMatchObject({
      name: 'bench-results',
      path: `\${{ env.PUBLISHED }}`,
      overwrite: true,
    });
    // Never the checkout: what the published packages left in it would run beside a writing token.
    expect(download?.with).toEqual({
      name: 'bench-results',
      path: `\${{ runner.temp }}/bench-results`,
    });
    expect(publish?.needs).toBe('bench');
    const came = (outcome: string): string => `needs.bench.outputs.pages == '${outcome}'`;
    expect(publish?.if).toBe(`\${{ always() && (${came('success')} || ${came('failure')}) }}`);
  });

  test('no always() step runs past a red wait, on a results file this job did not write', () => {
    const always = steps.filter((step) => step.if?.includes('always()'));
    expect(always.length).toBeGreaterThan(0);
    const whole = steps.findIndex((step) => step.id === 'measured');
    for (const step of always) {
      const after = steps.indexOf(step) > whole ? 'measured' : 'registry';
      expect(step.if).toBe(`\${{ always() && steps.${after}.outcome == 'success' }}`);
    }
  });
});
