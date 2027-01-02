// The shape of `.github/workflows/registry-audit.yml` that keeps its daily alarm loud and single:
// the issue step provisions its own `registry-drift` label BEFORE its first `gh issue` call,
// reads a failed create as already-exists only when an exact-label `gh api` lookup confirms, and
// dies loudly otherwise; an open alarm is retitled while dirty and closed by the first clean run.
// Reads the REAL workflow — each assertion is one a quiet edit to it would break with nothing red.

import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { ROW_COMMANDS } from './health';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './lib/run';

const REGISTRY_AUDIT_WORKFLOW = '.github/workflows/registry-audit.yml';

// Reads the real workflow, so it runs on the repo-scan backstop rather than Bun's 5000ms
// default — see `REPO_SCAN_TIMEOUT_MS`.
setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

interface Step {
  readonly id?: string;
  readonly name?: string;
  readonly if?: string;
  readonly uses?: string;
  readonly run?: string;
  readonly with?: Readonly<Record<string, unknown>>;
  readonly 'continue-on-error'?: boolean;
  readonly 'timeout-minutes'?: number;
}

interface Job {
  readonly if?: string;
  readonly 'timeout-minutes'?: number;
  readonly permissions?: Readonly<Record<string, string>>;
  readonly steps?: readonly Step[];
}

interface Workflow {
  readonly on?: {
    readonly schedule?: readonly { readonly cron?: string }[];
    readonly workflow_dispatch?: unknown;
  };
  readonly permissions?: Readonly<Record<string, string>>;
  readonly concurrency?: { readonly group?: string };
  readonly jobs?: Readonly<Record<string, Job>>;
}

// The health table's `automation-alarms` row reads what this workflow files, so the label is read
// out of `ROW_COMMANDS` — the workflow and the row must answer from one label, never two.
const alarmsCommand = ROW_COMMANDS['automation-alarms'];
const label = /--label\s+(\S+)/.exec(alarmsCommand)?.[1] ?? '';

const text = await Bun.file(`${repoRoot()}/${REGISTRY_AUDIT_WORKFLOW}`).text();
const workflow = Bun.YAML.parse(text) as Workflow;
const steps = workflow.jobs?.['audit']?.steps ?? [];
// The step whose run touches issues — found by content, so a rename stays quiet.
const issue = steps.find((step) => step.run?.includes('gh issue'));
/** The step's shell without its comment lines: ordering is asked of the code, never the prose. */
const shell = (issue?.run ?? '')
  .split('\n')
  .filter((line) => !/^\s*#/.test(line))
  .join('\n');
/** Where in `shell` the first occurrence of `needle` is, -1 when absent. */
const at = (needle: string): number => shell.indexOf(needle);

describe('unit · registry-audit.yml runs daily and holds the write its alarm needs', () => {
  test('one audit job, on a schedule and a manual dispatch and nothing else', () => {
    expect(Object.keys(workflow.jobs ?? {})).toEqual(['audit']);
    expect(Object.keys(workflow.on ?? {})).toEqual(['schedule', 'workflow_dispatch']);
    expect(workflow.on?.schedule?.[0]?.cron).toBe('17 6 * * *');
  });

  test('nothing at the top; on the job, what its steps need and no more', () => {
    expect(workflow.permissions).toEqual({});
    // The label and the issue are written by steps of the audit job; its block without
    // `issues: write` would break both with nothing else red.
    expect(workflow.jobs?.['audit']?.permissions).toEqual({
      contents: 'read',
      issues: 'write',
      actions: 'read',
    });
  });

  test('every --label the step writes is the one the health row reads', () => {
    expect(label).toBe('registry-drift');
    const written = [...shell.matchAll(/--label\s+(\S+)/g)].map((match) => match[1] ?? '');
    expect(written.length).toBeGreaterThan(0);
    for (const one of written) expect(one).toBe(label);
  });
});

describe('unit · the audit stays non-gating, and its failure is what files the issue', () => {
  test('two continue-on-error steps: the wait, and the audit itself, that its outcome keys on', () => {
    const [waiting, auditing, ...more] = steps.filter((step) => step['continue-on-error'] === true);
    expect(more).toEqual([]);
    expect(waiting).toBe(steps[0] as Step);
    expect(auditing?.id).toBe('audit');
    expect(auditing?.run).toContain('scripts/registry-audit.ts --json');
    expect(auditing?.run).toContain('set -o pipefail');
  });

  // `gh` 2.108.0 over an answer that stops halfway was still waiting after 100 s: it has no limit of its
  // own, and the wait held the job until the job's ended it, with npm never asked.
  test('a wait that hangs ends before the job does, past its own half hour', () => {
    const limit = steps[0]?.['timeout-minutes'] ?? Number.POSITIVE_INFINITY;
    expect(limit).toBeGreaterThan(30);
    expect(limit).toBeLessThanOrEqual((workflow.jobs?.['audit']?.['timeout-minutes'] ?? 0) - 10);
  });

  test('the issue step runs only when the audit failed, and refuses loudly itself', () => {
    expect(issue).toBeDefined();
    expect(issue?.if).toBe("steps.audit.outcome == 'failure'");
    expect(issue?.['continue-on-error']).toBeUndefined();
  });

  test('the badge step fails the run on the same outcome', () => {
    const badge = steps.at(-1);
    expect(badge?.if).toBe("steps.audit.outcome == 'failure'");
    expect(badge?.run).toBe('exit 1');
  });
});

// The event's commit stamps the version before the release the first step waited for, which npm serves
// by then: an alarm about a release that went well.
test('unit · the tree audited is the branch after the wait, never the event`s commit', () => {
  const checkout = steps.find((step) => step.uses?.startsWith('actions/checkout@'));
  expect(steps.indexOf(checkout as Step)).toBeGreaterThan(0);
  expect(checkout?.with?.['ref']).toBe(
    ['$', '{{ steps.wait.outputs.sha || github.ref }}'].join(''),
  );
});

// The wait answers with a commit of `main`, and the alarm is about `main`: a run dispatched from another
// branch would audit `main` under that branch's name, or file `main`'s alarm on that branch's version.
test('unit · a dispatch from another branch audits nothing, and cancels no audit of main', () => {
  expect(workflow.jobs?.['audit']?.if).toBe("github.ref == 'refs/heads/main'");
  expect(workflow.concurrency?.group).toBe(['registry-audit-$', '{{ github.ref }}'].join(''));
});

describe('unit · the issue step provisions the label before its first gh issue call', () => {
  test('create, then confirm, then the dedupe — the provisioning is the first gh command', () => {
    const create = at(`gh label create ${label}`);
    expect(create).toBeGreaterThanOrEqual(0);
    expect(shell.slice(0, create)).not.toContain('gh ');
    expect(at('gh issue')).toBeGreaterThan(create);
    const confirm = at(`gh api "repos/\${GITHUB_REPOSITORY}/labels/${label}"`);
    expect(create).toBeLessThan(confirm);
    expect(confirm).toBeLessThan(at(`gh issue list --label ${label}`));
  });

  test('a failed create is already-exists only when the exact-label lookup confirms it', () => {
    expect(shell).toContain(
      `if ! err="$(gh label create ${label} --color d73a4a` +
        ` --description 'npm does not serve what this tree stamps' 2>&1)"; then`,
    );
    expect(shell).toContain(
      `gh api "repos/\${GITHUB_REPOSITORY}/labels/${label}"` +
        ` >/dev/null 2>&1 || { printf '%s\\n' "$err" >&2; exit 1; }`,
    );
    // gh ships no `label view` (list/create/delete/edit/clone only): a fallback to it fails every
    // daily repeat once the label exists, and the open alarm stops being updated.
    expect(shell).not.toContain('gh label view');
  });

  test('nothing on the provisioning path swallows a failure — no `|| true` in the step', () => {
    expect(shell).not.toContain('|| true');
  });
});

describe('unit · one open alarm at a time', () => {
  test('an open issue gets a comment; a create only when the open list came back empty', () => {
    expect(shell).toContain(`gh issue list --label ${label} --state open --limit 1`);
    expect(shell).toContain("--jq '.[0].number // empty'");
    expect(at('if [ -n "$existing" ]; then')).toBeGreaterThan(at(`gh issue list --label ${label}`));
    expect(at('gh issue comment "$existing"')).toBeGreaterThan(at('if [ -n "$existing" ]; then'));
    expect(at(`gh issue create --label ${label}`)).toBeGreaterThan(
      at('gh issue comment "$existing"'),
    );
  });
});

// The alarm follows the registry both ways: a dirty run retitles the open issue to TODAY's gap (a
// title frozen at the first morning's count misstates every later one), and a clean run closes it.
// Before this, the workflow could only open or comment, so an alarm outlived the gap it named.
const closer = steps.find((step) => step.run?.includes('gh issue close'));
const closerShell = (closer?.run ?? '')
  .split('\n')
  .filter((line) => !/^\s*#/.test(line))
  .join('\n');

describe('unit · the alarm is retitled while dirty and closed once clean', () => {
  test('an open issue is retitled to the current summary before it is commented on', () => {
    const edit = at(`gh issue edit "$existing" --title "registry: $summary"`);
    const branch = at('if [ -n "$existing" ]; then');
    expect(branch).toBeGreaterThanOrEqual(0);
    expect(edit).toBeGreaterThan(branch);
    expect(edit).toBeLessThan(at('gh issue comment "$existing"'));
  });

  test('a clean run, and only a clean run, closes every open alarm with the run that proved it', () => {
    expect(closer).toBeDefined();
    expect(closer?.if).toBe("steps.audit.outcome == 'success'");
    expect(closer?.['continue-on-error']).toBeUndefined();
    expect(closerShell).toContain(
      `open="$(gh issue list --label ${label} --state open --json number --jq '.[].number')"`,
    );
    expect(closerShell).toContain('for number in $open; do');
    expect(closerShell).toContain('gh issue close "$number" --reason completed --comment');
    expect(closerShell).toContain(`actions/runs/\${GITHUB_RUN_ID}`);
    // The list is captured, never piped into the loop: without `pipefail` a failed list would
    // pipe nothing, the loop would close nothing, and the step would still be green.
    expect(closerShell).not.toContain('| while');
    expect(closerShell).not.toContain('|| true');
  });

  test('the closing step runs before the badge step, and the badge never fires on success', () => {
    const index = steps.indexOf(closer as Step);
    const opener = steps.indexOf(issue as Step);
    expect(opener).toBeGreaterThanOrEqual(0);
    expect(index).toBeGreaterThan(opener);
    expect(index).toBeLessThan(steps.length - 1);
    expect(steps.at(-1)?.if).toBe("steps.audit.outcome == 'failure'");
  });
});
