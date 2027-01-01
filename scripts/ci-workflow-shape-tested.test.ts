// The shape that lets a push to main reuse the green pull-request run of the same tree (plan 101,
// 33-ops-ci): one `tested` job asks `x ci tested`, every job it may skip carries exactly one `if`
// on its answer, a release commit never asks, and the demo publish accepts a skipped app gate
// only beside a green `tested`. Split from `ci-workflow-shape.test.ts` at its ceiling.

import { describe, expect, setDefaultTimeout, test } from 'bun:test';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { tempTree } from '@ultimat3/testing';
import { recordedTrees, TESTED_TREE_ARTIFACT } from '../packages/cli/src/ci-tested';
import { expr, type Job, jobOf, readWorkflow, text } from './lib/ci-workflow-read';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './lib/run';

setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

const ci = await readWorkflow('ci.yml');
const job = (name: string): Job => jobOf(ci, name);
const needsOf = (target: Job): readonly string[] =>
  typeof target.needs === 'string' ? [target.needs] : [...(target.needs ?? [])];
const record = (value: unknown): Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};

/**
 * Every job a green PR run of the same tree already answered. `compose-deploy` and `macos` are in
 * it: both run on a pull request too, on the same bytes, and neither asks anything of `main`.
 * `PATH_SKIPPED` are reused the same way, and skipped too when `changes` proved the diff prose.
 * `packages` is reused and not among those: where nothing is, its shards start and each asks for
 * itself whether the diff is prose (`ci-workflow-changes.test.ts`).
 */
const REUSED = ['gate', 'reference-app-verify', 'packages'] as const;
const PATH_SKIPPED = ['fault-drills', 'container', 'windows', 'macos'] as const;
/** Skipped for prose as those are, except for a page it executes (`deploys`, `ci-changes.ts`). */
const DEPLOY_SKIPPED = ['compose-deploy'] as const;

/**
 * Never reused: `deploy-proof` keeps its own due rule; `tested` and `changes` are questions;
 * `flaky` reruns a pull request's changed tests and `release-rehearsal` stamps the next minor
 * over them, and both run on nothing else. `verify` and `packages-merge` fold their parts' output.
 * `scaffold-smoke` runs the rows the reused run left out (`ci-scaffold-rows.test.ts`).
 */
const OWN_RULE = [
  'tested',
  'changes',
  'scaffold-smoke',
  'deploy-proof',
  'verify',
  'packages-merge',
  'flaky',
  'release-rehearsal',
] as const;

const REUSE_IF = "needs.tested.outputs.tested != 'true'";
const PATH_IF = "needs.changes.outputs.heavy != 'false'";
const DEPLOY_IF = "needs.changes.outputs.deploys != 'false'";

describe('unit · ci.yml · a push a green PR run already tested', () => {
  test('every job is either reused through tested, or named here with its own rule', () => {
    const named: readonly string[] = [...REUSED, ...PATH_SKIPPED, ...DEPLOY_SKIPPED, ...OWN_RULE];
    expect(Object.keys(ci.jobs ?? {}).filter((name) => !named.includes(name))).toEqual([]);
    expect(named.filter((name) => ci.jobs?.[name] === undefined)).toEqual([]);
  });

  // The demo publish reads a skipped app gate as reused, and that is sound only while a skip has
  // ONE cause: `tested` said true. A red, timed-out or cancelled `tested` must widen the gate, so
  // the condition opens with `!cancelled()` — a bare `needs.…` expression carries an implicit
  // `success()`, and every job below a red `tested` was skipped, not run.
  test('each reused job needs tested (and changes, if prose can skip it), and its one if is the answer', () => {
    for (const name of REUSED) {
      expect({ [name]: needsOf(job(name)) }).toEqual({ [name]: ['tested'] });
      expect({ [name]: job(name).if }).toEqual({ [name]: expr(`!cancelled() && ${REUSE_IF}`) });
    }
    for (const name of [...PATH_SKIPPED, ...DEPLOY_SKIPPED]) {
      const skip = name === 'compose-deploy' ? DEPLOY_IF : PATH_IF;
      expect({ [name]: needsOf(job(name)) }).toEqual({ [name]: ['tested', 'changes'] });
      expect({ [name]: job(name).if }).toEqual({
        [name]: expr(`!cancelled() && ${REUSE_IF} && ${skip}`),
      });
    }
  });

  test('verify still merges when a part is red, and is skipped only by tested', () => {
    expect([...needsOf(job('verify'))].sort()).toEqual(['gate', 'tested']);
    expect(job('verify').if).toBe(expr(`!cancelled() && ${REUSE_IF}`));
  });

  // A red shard must still reach the merge: a part it never wrote is named there, never skipped. So
  // must shards that measured nothing: each says on its receipt that the diff is prose, and the merge
  // is green only when all of them do. Where one could not read the diff and ran, it is red and names
  // what the others did not run (`ci-workflow-shape-coverage.test.ts` runs both).
  test('packages-merge folds when a shard is red, and is skipped only when its shards are', () => {
    expect([...needsOf(job('packages-merge'))].sort()).toEqual(['packages', 'tested']);
    expect(job('packages-merge').if).toBe(expr(`!cancelled() && ${REUSE_IF}`));
  });

  test('a red or cancelled tested job runs everything: the reuse condition is evaluated past it', () => {
    // GitHub's job status functions: `success()` is implied unless the `if` names one, and
    // `!cancelled()` is the one that admits a failed `needs` and refuses a cancelled workflow.
    for (const name of [...REUSED, ...PATH_SKIPPED, ...DEPLOY_SKIPPED, 'verify'] as const) {
      const condition = text(job(name).if);
      expect({ [name]: condition.startsWith(expr('!cancelled() &&').slice(0, -3)) }).toEqual({
        [name]: true,
      });
      expect({ [name]: /\b(always|success|failure)\(\)/.test(condition) }).toEqual({
        [name]: false,
      });
    }
  });

  test('deploy-proof never inherits a PR run: no needs on tested, its own if unchanged', () => {
    expect(needsOf(job('deploy-proof'))).toEqual([]);
    expect(text(job('deploy-proof').if)).not.toContain('tested');
  });

  test('tested waits on nothing, and exposes the command`s answer as its output', () => {
    const tested = job('tested');
    expect(needsOf(tested)).toEqual([]);
    // Skipped off a push, and a skipped `needs` resolves at once: on a pull request no part waits
    // on a runner for an answer only a push asks (`ci-workflow-shape-critical-path.test.ts`).
    expect(tested.if).toBe("github.event_name == 'push'");
    expect(record(record(tested)['outputs'])['tested']).toBe(expr('steps.tested.outputs.tested'));
    expect(tested.permissions).toEqual({
      contents: 'read',
      actions: 'read',
      'pull-requests': 'read',
    });
    const ask = (tested.steps ?? []).find((step) => step.id === 'tested');
    expect(text(ask?.run)).toContain('bun run x -- ci tested --repo "$GITHUB_REPOSITORY" --json');
    expect(text(ask?.run)).toContain('.data.tested');
    expect(ask?.env?.['GH_TOKEN']).toBe(expr('github.token'));
  });

  // The merge a pull request's run tested is named nowhere once it is merged, so the run says it
  // itself: 7 of 50 pushes to main ran everything over a tree a green run had just tested
  // (2026-12-25). After the verdict and under its success alone: a red one records nothing.
  test('verify records the tree it tested, after a green verdict and never on a push', () => {
    const steps = job('verify').steps ?? [];
    const verdict = steps.findIndex((step) => text(step.run).includes('scripts/verify.ts merge'));
    const names = steps.findIndex((step) => step.id === 'tree');
    const upload = steps.findIndex((step) =>
      text(step.with?.['name']).startsWith(TESTED_TREE_ARTIFACT),
    );
    expect(verdict).toBeGreaterThanOrEqual(0);
    expect(names).toBeGreaterThan(verdict);
    expect(upload).toBe(names + 1);
    // The commit every job of the run checked out, a re-run's too: never a ref that may have moved.
    expect(text(steps[names]?.run)).toContain("git rev-parse 'HEAD^{tree}'");
    // The base is the merge's first parent, which a checkout of one commit does not hold.
    expect(steps[0]?.with?.['fetch-depth']).toBe(2);
    for (const at of [names, upload]) {
      // No status function in it, so `success()` is implied: a red merge above skips both.
      expect(steps[at]?.if).toBe("github.event_name != 'push'");
    }
    const { name, overwrite, ...rest } = steps[upload]?.with ?? {};
    expect(name).toBe(`${TESTED_TREE_ARTIFACT}${expr('steps.tree.outputs.tree')}`);
    // A re-run of `verify` tests the same commit, and two artifacts of one name are refused.
    expect(overwrite).toBe(true);
    expect(rest['if-no-files-found']).toBe('error');
    // A run can be re-run for 30 days, and a re-run of one failed job makes it a fresh green one
    // without another `verify`. With its record gone it would be read by its head's tree.
    expect(rest['retention-days']).toBeGreaterThan(30);
  });

  // The step itself, over the merge GitHub makes of a pull request: the head has the code its base
  // got too, so the run saw one page move. The base has a file the head has not, so the merge is the
  // tree of neither. What the step writes is what `x ci tested` reads.
  test('the record of a pull request names the merge and the base it was a change of', async () => {
    const run = text((job('verify').steps ?? []).find((step) => step.id === 'tree')?.run);
    await using tree = tempTree('x-tested-tree-');
    const sh = async (script: string, env: Readonly<Record<string, string>> = {}) => {
      const child = Bun.spawn(['bash', '-euo', 'pipefail', '-c', script], {
        cwd: tree.path,
        env: { ...tree.gitEnv, RUNNER_TEMP: tree.path, ...env },
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 30_000,
      });
      const [out, err, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect([code, err]).toEqual([0, '']);
      return out.trim();
    };
    const save = 'git add . && git -c commit.gpgsign=false commit -qm';
    await sh(`git init -q -b main; touch a.md a.ts; ${save} start; git checkout -qb pr
      echo code > a.ts; echo page > a.md; ${save} change; git checkout -q main
      echo code > a.ts; touch base.ts; ${save} 'the same code'
      git -c commit.gpgsign=false merge -q --no-ff -m merge pr`);
    const trees = await sh("git rev-parse 'HEAD^{tree}' 'HEAD^1^{tree}' 'HEAD^2^{tree}'");
    const [merged, base] = trees.split('\n');
    expect(new Set(trees.split('\n')).size).toBe(3);
    const recorded = async (event: string) => {
      const output = join(tree.path, `${event}.txt`);
      await sh(run, { GITHUB_EVENT_NAME: event, GITHUB_OUTPUT: output });
      const name = (await Bun.file(output).text()).trim().replace(/^tree=/, TESTED_TREE_ARTIFACT);
      return recordedTrees({ total: 1, names: [name] });
    };
    expect(await recorded('pull_request')).toEqual({
      trees: [{ tree: merged ?? '', base: base ?? '' }],
      complete: true,
    });
    // Asked for by hand it runs everything, whatever changed.
    expect((await recorded('workflow_dispatch')).trees).toEqual([{ tree: merged ?? '' }]);
  });

  // Only a push asks, and never a release commit: release.yml reads ci.yml's whole run, so the
  // commit it publishes from must be a run of everything. A release commit is RELEASE_SUBJECT's,
  // read by the very command release-tag.yml's `subject` step runs — never a prefix of it.
  // The job's own `if` is a push's, so no step repeats it.
  test('tested is a push`s job, and the ask is behind RELEASE_SUBJECT', async () => {
    const steps = job('tested').steps ?? [];
    expect(steps.slice(0, 2).map((step) => text(step.uses).split('@')[0])).toEqual([
      'actions/checkout',
      './.github/actions/setup',
    ]);
    const subject = steps.find((step) => step.id === 'subject');
    const releaseTag = await readWorkflow('release-tag.yml');
    const theirs = (jobOf(releaseTag, 'prepare').steps ?? []).find((step) => step.id === 'subject');
    expect(text(subject?.run)).toContain('RELEASE_SUBJECT');
    expect(text(subject?.run).trim()).toBe(text(theirs?.run).trim());
    expect(subject?.env?.['MESSAGE']).toBe(expr('github.event.head_commit.message'));
    const ask = steps.find((step) => step.id === 'tested');
    expect(ask?.if).toBe("steps.subject.outputs.release == 'false'");
    const subjectAt = steps.indexOf(subject ?? {});
    expect(subjectAt).toBeGreaterThanOrEqual(0);
    expect(subjectAt).toBeLessThan(steps.indexOf(ask ?? {}));
  });

  // The real command, run: a scoped `chore(deps): release` is a release, so it asks nothing.
  test.each([
    ['chore: release 30.0.0 (#980)', 'true'],
    ['chore(deps): release 30.0.1 (#981)', 'true'],
    ['release: 30.0.2', 'true'],
    ['chore: release notes wording (#982)', 'false'],
    ['feat: a change (#983)', 'false'],
  ])('the subject step reads %p as release=%s', async (message, release) => {
    const run = text((job('tested').steps ?? []).find((step) => step.id === 'subject')?.run);
    const script = /bun -e "((?:[^"\\]|\\.)*)"/.exec(run)?.[1];
    expect(script).toBeDefined();
    const child = Bun.spawn([process.execPath, '-e', script ?? ''], {
      cwd: repoRoot(),
      env: { ...Bun.env, MESSAGE: `${message}\n\nbody` },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    expect([code, out.trim()]).toEqual([0, `release=${release}`]);
  });

  // A missing or rotated ULTIMATE_PRIVATE_NAMES is #970's red on a push to main; a reuse would
  // skip the part that says so. The ask gets a BOOLEAN, never the secret, and answers false.
  test('an empty private-names secret answers false before anything is asked', () => {
    const ask = (job('tested').steps ?? []).find((step) => step.id === 'tested');
    expect(ask?.env?.['PRIVATE_NAMES_SET']).toBe(expr("secrets.ULTIMATE_PRIVATE_NAMES != ''"));
    const run = text(ask?.run);
    const guard = run.indexOf('if [ "$PRIVATE_NAMES_SET" != true ]; then');
    expect(guard).toBeGreaterThanOrEqual(0);
    const branch = run.slice(guard, run.indexOf('fi', guard));
    expect(branch).toContain('echo "tested=false" >> "$GITHUB_OUTPUT"');
    expect(branch).toContain('exit 0');
    expect(guard).toBeLessThan(run.indexOf('x -- ci tested'));
    const secretSteps = (job('tested').steps ?? [])
      .filter((step) => JSON.stringify(step).includes('secrets.'))
      .map((step) => step.id);
    expect(secretSteps).toEqual(['tested']);
  });
});

describe('unit · deploy-social-demo.yml · a skipped app gate is accepted only beside tested', () => {
  test('the verdict step names tested as the one job whose success explains a skip', async () => {
    const deploy = await readWorkflow('deploy-social-demo.yml');
    const verdict = (jobOf(deploy, 'build').steps ?? []).find(
      (step) => step.env?.['CHECK'] !== undefined,
    );
    const by = text(verdict?.env?.['REUSED_BY']);
    expect(by).toBe('tested');
    expect(ci.jobs?.[by]).toBeDefined();
    const run = text(verdict?.run);
    // Skipped is read only through REUSED_BY's success; nothing else turns "no verdict" green.
    expect(run).toContain('"skipped"');
    expect(run).toContain('$REUSED_BY');
    expect(run.match(/skipped/g)?.length).toBe(run.match(/"skipped"/g)?.length);
  });
});

describe('unit · ci.yml · the private-names wiring #970 added survives the reuse', () => {
  // A reused push skips `gate`, so the REQUIRED flag runs on every push that is not reused — a
  // release commit always — and on no other step: the secret reaches the boundaries part alone.
  test('the secret and its REQUIRED flag ride the boundaries part`s step, required on a push to main', () => {
    const steps = (job('gate').steps ?? []).filter(
      (step) => step.env?.['ULTIMATE_PRIVATE_NAMES'] !== undefined,
    );
    expect(steps).toHaveLength(1);
    expect(steps[0]?.env?.['ULTIMATE_PRIVATE_NAMES']).toBe(
      expr("contains(matrix.only, 'boundaries') && secrets.ULTIMATE_PRIVATE_NAMES || ''"),
    );
    // The repositories secret rides the same step under the same gate, and no flag requires it.
    expect(steps[0]?.env?.['ULTIMATE_PRIVATE_REPOS']).toBe(
      expr("contains(matrix.only, 'boundaries') && secrets.ULTIMATE_PRIVATE_REPOS || ''"),
    );
    expect(steps[0]?.env?.['ULTIMATE_PRIVATE_NAMES_REQUIRED']).toBe(
      expr(
        "contains(matrix.only, 'boundaries') && github.event_name == 'push' && github.ref == 'refs/heads/main' && '1' || ''",
      ),
    );
    // Each secret's VALUE reaches the boundaries part alone; `tested` reads only whether NAMES is set.
    const elsewhere = Object.entries(ci.jobs ?? {}).filter(
      ([name, target]) =>
        JSON.stringify(name === 'gate' ? { ...target, steps: [] } : target)
          .replaceAll("secrets.ULTIMATE_PRIVATE_NAMES != ''", '')
          .match(
            /secrets\.ULTIMATE_PRIVATE_(NAMES|REPOS)|ULTIMATE_PRIVATE_NAMES_REQUIRED|ULTIMATE_PRIVATE_REPOS/,
          ) !== null,
    );
    expect(elsewhere).toEqual([]);
  });
});
