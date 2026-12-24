// What a workflow's token may do, and what runs beside it: nothing writes at the top level, a job
// whose token can change the repository runs no dependency's install script, a checkout keeps no
// credential, and a `workflow_run` job builds only a commit this repository pushed. Every REAL
// workflow, so a new one is held the day it lands; a mutated copy proves each rule can go red.

import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { type Job, type Step, text } from './lib/ci-workflow-read';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './lib/run';
import { evaluateIf } from './lib/workflow-if';

setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

interface Workflow {
  readonly on?: unknown;
  readonly permissions?: unknown;
  readonly jobs?: Readonly<Record<string, Job>>;
}

const record = (value: unknown): Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};

const dir = `${repoRoot()}/.github/workflows`;
const files = [...new Bun.Glob('*.{yml,yaml}').scanSync(dir)].sort();
const sources = new Map(
  await Promise.all(files.map(async (f) => [f, await Bun.file(`${dir}/${f}`).text()] as const)),
);

/**
 * The scopes whose write moves the repository, a run of it, or a package: a dependency's install
 * script beside one of these can publish as this repository. `issues` and the read scopes cannot.
 */
const MOVES = ['contents', 'actions', 'packages', 'id-token', 'pull-requests', 'deployments'];
const writes = (permissions: unknown): readonly string[] =>
  permissions === 'write-all'
    ? ['write-all']
    : Object.entries(record(permissions)).flatMap(([scope, level]) =>
        level === 'write' ? [scope] : [],
      );

/** A step that can run a dependency's code: the setup composite, or an install with its scripts. */
const installs = (step: Step): boolean =>
  text(step.uses) === './.github/actions/setup' ||
  text(step.run)
    .split('\n')
    .some(
      (line) =>
        /^\s*(?:bun (?:install|add|update)|npm (?:ci|install|i)|bunx|npx|bun x)\b/.test(line) &&
        !line.includes('--ignore-scripts'),
    );

/** A commit another workflow's run names, in a context a checkout may read. */
const FOREIGN_REF = /github\.event\.workflow_run\.(?:head_sha|head_branch|pull_requests)/;

/** The run a fork's pull request starts, green: what no `workflow_run` job may act on. */
const FORK_RUN = {
  'github.repository': 'owner/repo',
  'github.event_name': 'workflow_run',
  'github.event.workflow_run.conclusion': 'success',
  'github.event.workflow_run.event': 'pull_request',
  'github.event.workflow_run.head_branch': 'main',
  'github.event.workflow_run.head_repository.full_name': 'fork/repo',
  'vars.DOCS_SITE_ORIGIN': 'https://example.test',
};
/** `startsWith`/`endsWith` calls answer true: the widest a condition could be. */
const admits = (condition: string, context: Readonly<Record<string, string>>): boolean =>
  evaluateIf(condition.replace(/\b(?:starts|ends)With\([^()]*\)/g, 'true'), context) !== false;

function gaps(file: string, source: string): readonly string[] {
  const workflow = Bun.YAML.parse(source) as Workflow;
  const found: string[] = [];
  if (workflow.permissions === undefined) found.push(`${file} declares no top-level permissions`);
  for (const scope of writes(workflow.permissions)) {
    found.push(`${file} grants ${scope}: write to every job: move it to the job that needs it`);
  }
  for (const [name, job] of Object.entries(workflow.jobs ?? {})) {
    const at = `${file}:${name}`;
    const steps = job.steps ?? [];
    const moves = writes(job.permissions).filter((s) => s === 'write-all' || MOVES.includes(s));
    for (const step of steps) {
      if (moves.length > 0 && installs(step)) {
        found.push(
          `${at} installs dependencies beside ${moves.join(', ')}: write — \`${step.name ?? step.uses ?? 'step'}\``,
        );
      }
      if (!text(step.uses).startsWith('actions/checkout@')) continue;
      if (step.with?.['persist-credentials'] !== false) found.push(`${at} keeps its token on disk`);
      if (!FOREIGN_REF.test(text(step.with?.['ref']))) continue;
      const others = { ...FORK_RUN, 'github.event.workflow_run.event': 'push' };
      const red = {
        ...others,
        'github.event.workflow_run.head_repository.full_name': 'owner/repo',
        'github.event.workflow_run.conclusion': 'failure',
      };
      for (const [what, run] of Object.entries({
        'a fork`s pull request': FORK_RUN,
        'a fork`s push': others,
        'a red run': red,
      })) {
        if (admits(text(job.if), run)) found.push(`${at} checks out the commit of ${what}`);
      }
    }
  }
  return found;
}

describe('unit · workflows · least privilege', () => {
  test('every real workflow holds every rule', () => {
    expect(files.length).toBeGreaterThan(15);
    expect([...sources].flatMap(([file, source]) => gaps(file, source))).toEqual([]);
  });

  // OpenSSF Scorecard's Dangerous-Workflow reads these three checkouts as untrusted by their ref
  // alone. They are the ones the rule above evaluates: a fork's run, or a red one, starts none.
  test('the checkouts of another run`s commit are these three, so the rule is not vacuous', () => {
    const foreign = [...sources].flatMap(([file, source]) =>
      Object.values((Bun.YAML.parse(source) as Workflow).jobs ?? {})
        .flatMap((job) => job.steps ?? [])
        .some((step) => FOREIGN_REF.test(text(step.with?.['ref'])))
        ? [file]
        : [],
    );
    expect(foreign).toEqual(['deploy-docs-site.yml', 'deploy-social-demo.yml', 'release-tag.yml']);
  });
});

describe('unit · workflows · a mutated copy goes red', () => {
  const mutate = (file: string, from: string, to: string): readonly string[] => {
    const source = sources.get(file) ?? '';
    expect(source).toContain(from);
    return gaps(file, source.replace(from, to));
  };

  test('a write moved to the top, and permissions left out', () => {
    expect(mutate('wiki.yml', 'permissions: {}', 'permissions:\n  contents: write')).toEqual([
      'wiki.yml grants contents: write to every job: move it to the job that needs it',
    ]);
    expect(mutate('wiki.yml', 'permissions: {}\n', '')).toEqual([
      'wiki.yml declares no top-level permissions',
    ]);
  });

  test('an install beside a token that writes', () => {
    expect(
      mutate(
        'security-channel.yml',
        'bun install --lockfile-only --ignore-scripts',
        'bun install --lockfile-only',
      ),
    ).toEqual([
      'security-channel.yml:floors installs dependencies beside contents, pull-requests, actions: write — `refresh the lockfile for the raised ranges, with no token`',
    ]);
    expect(mutate('release.yml', '--offline --ignore-scripts', '--offline')).toEqual([
      'release.yml:publish installs dependencies beside id-token: write — `upgrade npm`',
    ]);
  });

  // The npm that publishes is not the one Node ships, so it is the one program the job downloads.
  test('the npm that publishes is installed from the bytes a committed hash names', () => {
    const publish = (Bun.YAML.parse(sources.get('release.yml') ?? '') as Workflow).jobs?.[
      'publish'
    ];
    const lines = text((publish?.steps ?? []).find((step) => step.name === 'upgrade npm')?.run)
      .trim()
      .split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(
      /^curl -fsSL .*-o "\$RUNNER_TEMP\/npm\.tgz" https:\/\/registry\.npmjs\.org\/npm\/-\/npm-\d+\.\d+\.\d+\.tgz$/,
    );
    expect(lines[1]).toMatch(/^echo "[0-9a-f]{128} {2}\$RUNNER_TEMP\/npm\.tgz" \| sha512sum -c -$/);
    expect(lines[2]).toBe('npm install -g --offline --ignore-scripts "$RUNNER_TEMP/npm.tgz"');
  });

  test('a checkout that keeps its token', () => {
    expect(mutate('wiki.yml', 'persist-credentials: false', 'persist-credentials: true')).toEqual([
      'wiki.yml:sync keeps its token on disk',
    ]);
  });

  test('a workflow_run job that stops asking whose run it was, or how it ended', () => {
    const own = 'github.event.workflow_run.head_repository.full_name == github.repository';
    expect(mutate('release-tag.yml', own, "'x' == 'x'")).toEqual([
      'release-tag.yml:prepare checks out the commit of a fork`s push',
    ]);
    expect(
      mutate(
        'deploy-docs-site.yml',
        "github.event.workflow_run.conclusion == 'success'",
        "'x' == 'x'",
      ),
    ).toEqual(['deploy-docs-site.yml:build checks out the commit of a red run']);
  });
});
