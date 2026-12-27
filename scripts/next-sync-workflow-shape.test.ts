// The shape of `.github/workflows/next-sync.yml` that keeps `next` a branch a major can be cut from:
// weekly, `main` merged in and gated by a dispatched ci.yml, ONE tracking issue (a conflict, or a
// workflow change the job token may not push) found by its exact title and closed by the next clean
// run, write tokens held per job with none of this repository's code beside them, and no expression
// spliced into shell. Reads the REAL workflow.

import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { expr, type Job, readWorkflow, type Step } from './lib/ci-workflow-read';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './lib/run';

setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

interface Shape {
  readonly on?: Readonly<Record<string, unknown>>;
  readonly permissions?: unknown;
  readonly concurrency?: { readonly group?: string; readonly 'cancel-in-progress'?: unknown };
  readonly jobs?: Readonly<Record<string, Job>>;
}

const workflow = (await readWorkflow('next-sync.yml')) as Shape;
const raw = await Bun.file(`${repoRoot()}/.github/workflows/next-sync.yml`).text();
const merge = workflow.jobs?.['merge'];
const push = workflow.jobs?.['push'];
const report = workflow.jobs?.['report'];
const runOf = (job: Job | undefined): string =>
  (job?.steps ?? []).map((step: Step) => step.run ?? '').join('\n');
/** An `echo` of ONE quoted text that runs nothing: it only names a command for a person to run. */
const SAYS = /^\s*echo (?:'[^']*'|"(?:[^"\\`$]|\\.|\$(?!\())*")$/;
/** What a step executes: its lines without the comments and the texts it only prints. */
const executed = (script: string): string =>
  script
    .split('\n')
    .filter((line) => !/^\s*#/.test(line) && !SAYS.test(line))
    .join('\n');
/** The one tracking issue's title: the workflow finds, comments on and closes it by this. */
const TITLE = 'next-sync: main is not merged into next';

describe('unit · next-sync.yml runs weekly and on dispatch, never on a push', () => {
  test('a weekly schedule and a manual dispatch, nothing else', () => {
    expect(Object.keys(workflow.on ?? {}).sort()).toEqual(['schedule', 'workflow_dispatch']);
    const [entry] = (workflow.on?.['schedule'] as readonly { cron?: string }[] | undefined) ?? [];
    // Minute, hour, any day of the month, any month, ONE day of the week.
    expect(entry?.cron).toMatch(/^\d+ \d+ \* \* [0-6]$/);
  });

  test('one run at a time, never cancelled half-pushed', () => {
    expect(workflow.concurrency?.['cancel-in-progress']).toBe(false);
  });
});

describe('unit · next-sync.yml merges main into next and gates the result', () => {
  test('the merge is scripts/next-sync.ts, the one a maintainer runs on a blocked week', () => {
    // No install runs before it: an npm import added to it is red here, never a silent download.
    expect(runOf(merge)).toContain('bun --no-install run scripts/next-sync.ts --json');
    expect(runOf(report)).toContain('bun run scripts/next-sync.ts');
  });

  test('a clean merge is pushed to next and ci.yml dispatched there', () => {
    expect(push?.needs).toBe('merge');
    expect(push?.if).toBe("needs.merge.outputs.state == 'merged'");
    const script = runOf(push);
    expect(script).toContain('refs/heads/next-sync:refs/heads/next');
    // A push made with the job token starts no workflow; a dispatch is GitHub's exception.
    expect(script).toContain('gh workflow run ci.yml --ref next');
  });

  test('a conflict is never pushed, and handed on as conflicted files', () => {
    const script = runOf(merge);
    expect(script).toContain('blocked) blocked=conflict ;;');
    expect(script).toContain("jq -r '.data.files[]'");
    expect(script).not.toContain('git push');
  });

  test('a merge changing .github/workflows/ is never pushed with the job token', () => {
    // GitHub refuses it: the run would fail with no issue and next fall behind unseen.
    const script = runOf(push);
    expect(script).toContain('git diff --name-only origin/next "$tip" -- .github/workflows/');
    expect(script).toContain("echo 'blocked=workflows'");
    expect(push?.steps?.find((s) => s.run)?.env?.['NEXT_SYNC_TOKEN']).toMatch(
      /^\$\{\{ secrets\.NEXT_SYNC_TOKEN \}\}$/,
    );
  });
});

describe('unit · next-sync.yml files one issue per blocked week, closed by its own clean run', () => {
  // It ran on `success` only, so a red merge job (no `next`, a refused push, a merge that failed
  // with no conflict) filed nothing: `next` fell behind with only a red run nobody reads to say so.
  test('the report runs after the merge, on its failure too, and is told which', () => {
    expect(report?.needs).toEqual(['merge', 'push']);
    expect(report?.if).toBe(expr('!cancelled()'));
    const step = report?.steps?.find((one) => one.run);
    expect(step?.env?.['MERGE_RESULT']).toBe(expr('needs.merge.result'));
    expect(step?.env?.['PUSH_RESULT']).toBe(expr('needs.push.result'));
    expect(step?.env?.['BLOCKED']).toBe(
      expr('needs.merge.outputs.blocked || needs.push.outputs.blocked'),
    );
    expect(step?.env?.['FILES']).toBe(
      expr('needs.merge.outputs.files || needs.push.outputs.files'),
    );
    expect(runOf(report)).toContain(`if [ "$MERGE_RESULT" != 'success' ] ||`);
  });

  test('found by its exact title, then commented on, created once, or closed', () => {
    const script = runOf(report);
    expect(script).toContain(`TITLE='${TITLE}'`);
    expect(script).toContain('gh api --paginate --slurp');
    expect(script).toContain('state=open&creator=github-actions%5Bbot%5D&per_page=100');
    expect(script).toContain('select(.title == $t and .user.login == "github-actions[bot]"');
    expect(script).toContain('(has("pull_request") | not)');
    expect(script).toContain('gh issue comment "$open"');
    expect(script).toContain('gh issue create --title "$TITLE"');
    expect(script).toContain('gh issue close "$open"');
  });

  // was: "a blocked week stays red"
  test('the report exposes the sync status and both job results separately from its exit', () => {
    expect(raw).toContain(
      `name: next-sync evidence main=${expr("needs.merge.outputs.main || 'unknown'")} blocked=${expr("needs.merge.outputs.blocked || needs.push.outputs.blocked || 'none'")}`,
    );
    expect(raw).toContain(`main: ${expr('steps.merge.outputs.main')}`);
    expect(runOf(report)).toContain(
      'next-sync blocked=$BLOCKED merge=$MERGE_RESULT push=$PUSH_RESULT',
    );
    expect(runOf(report)).toContain('>> "$GITHUB_STEP_SUMMARY"');
    expect(report?.steps?.map((step) => step.uses).filter(Boolean)).toEqual([]);
  });
});

describe('unit · next-sync.yml holds least privilege', () => {
  test('read-only at the top; each write on the one job that needs it', () => {
    expect(workflow.permissions).toEqual({ contents: 'read' });
    expect(merge?.permissions).toEqual({ contents: 'read' });
    expect(push?.permissions).toEqual({ contents: 'write', actions: 'write' });
    expect(report?.permissions).toEqual({ issues: 'write' });
  });

  test('no repository code runs beside a write token, no install anywhere, no credential persisted', () => {
    for (const job of [merge, push, report]) {
      for (const step of job?.steps ?? []) {
        expect(step.uses ?? '').not.toContain('./.github/actions/setup');
        const ran = executed(step.run ?? '');
        expect(ran).not.toMatch(/\bbun (install|x)\b|\bbunx\b/);
        if (job !== merge) {
          expect(ran).not.toMatch(/\bbunx?\s/);
          expect(step.uses ?? '').not.toContain('setup-bun');
        }
        if (step.uses?.startsWith('actions/checkout@')) {
          expect(step.with?.['persist-credentials']).toBe(false);
        }
      }
    }
  });

  test('an echo is read as text only when the shell runs nothing beside or inside it', () => {
    for (const line of ["echo 'bun x && y'", 'echo "$commit: bun run x"', '# bun install']) {
      expect(executed(line)).toBe('');
    }
    for (const line of ['echo hi; bun install', 'echo "$(bun run x)"', 'echo "`bun x`"']) {
      expect(executed(line)).toBe(line);
    }
  });

  test('the job that runs the script is handed no token', () => {
    for (const step of merge?.steps ?? []) {
      expect(JSON.stringify(step.env ?? {})).not.toMatch(/token|secret/i);
    }
  });

  test('every expression reaches shell through env, never spliced into run', () => {
    for (const job of [merge, push, report]) {
      for (const step of job?.steps ?? []) expect(step.run ?? '').not.toContain('${{');
    }
    expect(raw).toMatch(/uses: actions\/checkout@[0-9a-f]{40} # v\d/);
  });
});
