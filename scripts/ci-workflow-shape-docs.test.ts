// The docs site's publish (plan 101, 42-adopt-docs-site): inert until the owner sets
// DOCS_SITE_ORIGIN, started only by a finished ci run on main, publishing only beside the docs
// site's own gate verdict, building at the production origin so robots.txt opens, and restoring no
// cache into the job whose artifact Pages publishes (#1391).
// Split from `ci-workflow-shape.test.ts` at its ceiling.

import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { expr, type Job, jobOf, readWorkflow, text } from './lib/ci-workflow-read';
import { GATED_APPS } from './lib/gated-apps';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './lib/run';

setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

const FILE = 'deploy-docs-site.yml';
const APP = 'dummy/docs-site';
const GATE = "vars.DOCS_SITE_ORIGIN != ''";

const deploy = await readWorkflow(FILE);
const raw: unknown = Bun.YAML.parse(
  await Bun.file(`${repoRoot()}/.github/workflows/${FILE}`).text(),
);
const record = (value: unknown): Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
const jobs = Object.entries(deploy.jobs ?? {});

describe(`unit · ${FILE} · inert until the owner turns it on`, () => {
  test('every job opens its if with the DOCS_SITE_ORIGIN gate', () => {
    expect(jobs.length).toBeGreaterThan(0);
    for (const [, job] of jobs) expect(text(job.if).trim().startsWith(GATE)).toBe(true);
  });

  // No `workflow_dispatch`: a dispatch runs the job in the dispatched ref's context with its cache
  // scope writable, after checking out and running code (code-scanning #164/#165,
  // actions/cache-poisoning/poisonable-step). By hand is a dispatch of ci, which then triggers this.
  test('only a finished ci run on main starts it: never a push, a PR or a dispatch', () => {
    const on = record(record(raw)['on']);
    expect(Object.keys(on)).toEqual(['workflow_run']);
    expect(on['workflow_run']).toEqual({
      workflows: ['ci'],
      types: ['completed'],
      branches: ['main'],
    });
  });

  test('the only write permission is the Pages deploy`s, on the deploy job alone', () => {
    expect(record(raw)['permissions']).toEqual({ contents: 'read', checks: 'read' });
    const writers = jobs.filter(([, job]) =>
      JSON.stringify(job.permissions ?? {}).includes('write'),
    );
    expect(writers.map(([name]) => name)).toEqual(['deploy']);
  });
});

describe(`unit · ${FILE} · publishes only what the docs site's own gate passed`, () => {
  const build: Job = jobOf(deploy, 'build');
  const verdict = (build.steps ?? []).find((step) => step.env?.['CHECK'] !== undefined);

  test('the verdict it reads is the matrix job ci.yml runs for this app', async () => {
    expect(GATED_APPS.map((app) => app.dir)).toContain(APP);
    expect(verdict?.env?.['CHECK']).toBe(`reference-app-verify (${APP})`);
    const ci = await readWorkflow('ci.yml');
    expect(jobOf(ci, 'reference-app-verify').strategy?.matrix?.['app']).toContain(APP);
    expect(verdict?.env?.['REUSED_BY']).toBe('tested');
  });

  test('a skip is accepted only beside tested, as the demo publish accepts it', () => {
    const run = text(verdict?.run);
    expect(run).toContain('"skipped"');
    expect(run).toContain('$REUSED_BY');
    expect(run.match(/skipped/g)?.length).toBe(run.match(/"skipped"/g)?.length);
  });

  test('the build is the app`s own static build, at the production origin', () => {
    const step = (build.steps ?? []).find((one) =>
      text(one.run).includes('x build --target static'),
    );
    expect(step?.['working-directory']).toBe(APP);
    expect(step?.env?.['ULTIMATE_ENV']).toBe('production');
    expect(step?.env?.['SITE_ORIGIN']).toBe(expr('vars.DOCS_SITE_ORIGIN'));
  });
});

describe(`unit · ${FILE} · no unchecked ref and no cache reach the build (#1391)`, () => {
  const build: Job = jobOf(deploy, 'build');
  const steps = build.steps ?? [];
  const at = (match: (step: (typeof steps)[number]) => boolean): number => steps.findIndex(match);

  test('it runs only for a green ci run a push or a dispatch of THIS repository started', () => {
    // A folded scalar keeps the newline before a more-indented line: compare words, not layout.
    const condition = text(build.if).replace(/\s+/g, ' ');
    expect(condition).toContain("github.event.workflow_run.conclusion == 'success'");
    expect(condition).toContain(
      "(github.event.workflow_run.event == 'push' || github.event.workflow_run.event == 'workflow_dispatch')",
    );
    expect(condition).toContain(
      'github.event.workflow_run.head_repository.full_name == github.repository',
    );
    // An `||` at the top level would let one arm skip the others.
    expect(condition.replace(/\([^()]*\)/g, '')).not.toContain('||');
  });

  test('it checks out the commit ci judged, and nothing names the run`s own ref or event', () => {
    const checkout = steps.find((step) => text(step.uses).startsWith('actions/checkout@'));
    expect(checkout?.with?.['ref']).toBe(expr('github.event.workflow_run.head_sha'));
    expect(text(record(raw)['run-name'])).toBe(
      `deploy-docs-site ${expr('github.event.workflow_run.head_sha')}`,
    );
    expect(JSON.stringify(raw)).not.toMatch(/github\.(sha|event_name|ref)\b/);
  });

  test('a dispatched ci run publishes whatever changed: the due step reads ci`s event', () => {
    const due = steps.find((step) => step.id === 'due');
    expect(due?.env?.['EVENT']).toBe(expr('github.event.workflow_run.event'));
    expect(text(due?.run)).toContain('if [ "$EVENT" = workflow_dispatch ]; then');
  });

  test('no step in any job restores a cache: no setup composite, no actions/cache', () => {
    for (const [, job] of jobs) {
      for (const step of job.steps ?? []) {
        expect(text(step.uses)).not.toContain('./.github/actions/setup');
        expect(text(step.uses)).not.toMatch(/^actions\/cache(\/restore)?@/);
      }
    }
    const bun = steps.filter((step) => text(step.uses).startsWith('oven-sh/setup-bun@'));
    expect(bun.map((step) => step.with?.['no-cache'])).toEqual([true]);
  });

  test('it installs from the committed lock, only when due, after Bun and before the build', () => {
    const install = at((step) => text(step.run).includes('bun install'));
    expect(text(steps[install]?.run).trim()).toBe('bun install --frozen-lockfile');
    expect(steps[install]?.if).toBe("steps.due.outputs.due != 'false'");
    expect(install).toBeGreaterThan(at((step) => text(step.uses).startsWith('oven-sh/setup-bun@')));
    expect(install).toBeGreaterThan(at((step) => step.id === 'due'));
    expect(install).toBeLessThan(at((step) => text(step.run).includes('x build --target static')));
  });
});
