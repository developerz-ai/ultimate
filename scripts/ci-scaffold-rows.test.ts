// A push that reuses the green run of its pull request runs the scaffolds that run left out: its rows
// may have been three of eleven. Which passed is read off that run's own jobs, and a doubt is all.

import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { chmod } from 'node:fs/promises'; // why: Bun has no chmod.
import { join } from 'node:path'; // why: Bun exposes no path-join primitive.
import { tempTree } from '@ultimat3/testing';
import { outstandingScaffolds } from './ci-scaffold-rows';
import { SCAFFOLD_ROWS, SCAFFOLD_SAMPLE } from './lib/ci/scaffold-matrix';
import { expr, jobOf, readWorkflow, text } from './lib/ci-workflow-read';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './lib/run';
import { evaluateIf } from './lib/workflow-if';

setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

const ci = await readWorkflow('ci.yml');
const smoke = jobOf(ci, 'scaffold-smoke');
const tested = jobOf(ci, 'tested');
const step = (tested.steps ?? []).find((one) => one.id === 'scaffold');
const every = SCAFFOLD_ROWS.map((row) => row.app);
const rest = every.filter((app) => !SCAFFOLD_SAMPLE.includes(app));
const passed = (apps: readonly string[]) => apps.map((app) => `scaffold-smoke (${app})`);
const apps = (names: readonly string[]) => outstandingScaffolds(names).map((row) => row.app);

describe('unit · ci-scaffold-rows · the rows a reused run has not passed', () => {
  test('after a sample the others, after every row none, and after no row at all every one', () => {
    expect(rest.length).toBeGreaterThan(3);
    expect(apps(['verify', ...passed(SCAFFOLD_SAMPLE)])).toEqual(rest);
    expect(apps(passed(every))).toEqual([]);
    expect(apps(['verify', 'gate (static)'])).toEqual(every);
    expect(apps([])).toEqual(every);
  });

  // The job that never expanded, a row of another job, and a row by half its name are no row.
  test('only the job of that very row says that it passed', () => {
    expect(apps([`scaffold-smoke (${expr('matrix.app')})`, 'demoapp', 'x (demoapp)'])).toEqual(
      every,
    );
    expect(apps(['scaffold-smoke (demoapp) x'])).toEqual(every);
  });
});

describe('unit · ci.yml · scaffold-smoke on a push that reuses a run', () => {
  const runs = (own: Readonly<Record<string, string>>) => {
    const outputs = Object.entries(own).map(([name, value]) => [`needs.${name}`, value]);
    return evaluateIf(text(smoke.if), {
      'github.event_name': 'push',
      ...Object.fromEntries(outputs),
    });
  };

  test('runs where rows are left out, and is skipped where none is, or the diff is prose', () => {
    const answered = { 'tested.outputs.tested': 'true' };
    const left = { ...answered, 'tested.outputs.scaffold': '{"include":[]}' };
    expect(runs(answered)).toBe(false);
    expect(runs(left)).toBe(true);
    expect(runs({ ...left, 'changes.outputs.heavy': 'false' })).toBe(false);
    expect(runs({ 'tested.outputs.tested': 'false' })).toBe(true);
    expect(runs({})).toBe(true);
    expect(runs({ 'changes.outputs.heavy': 'false' })).toBe(false);
  });

  test('the left-out rows are its matrix where there are some, and the diff`s where not', () => {
    const matrix: unknown = smoke.strategy?.matrix;
    expect(matrix).toBe(
      expr('fromJSON(needs.tested.outputs.scaffold || needs.changes.outputs.scaffold)'),
    );
    const outputs: unknown = (tested as Readonly<Record<string, unknown>>)['outputs'];
    expect(outputs).toEqual({
      tested: expr('steps.tested.outputs.tested'),
      scaffold: expr('steps.scaffold.outputs.rows'),
    });
  });
});

describe.skipIf(process.platform === 'win32')('live process · the step that asks', () => {
  /** The step over a stand-in for `gh` that prints `names`, or fails. */
  const answered = async (names: readonly string[] | undefined): Promise<readonly string[]> => {
    await using tree = tempTree('scaffold-rows-');
    const gh = join(tree.path, 'bin/gh');
    // Half a list is no list: what it does name is not taken for all that passed.
    const says =
      names === undefined
        ? "echo 'scaffold-smoke (multiapp)'; exit 1"
        : `cat <<'E'\n${names.join('\n')}\nE`;
    await Bun.write(gh, `#!/bin/sh\necho "$*" > "$RUNNER_TEMP/asked"\n${says}\n`);
    await chmod(gh, 0o755);
    const output = join(tree.path, 'output');
    const child = tree.spawn(['bash', '-e', '-c', text(step?.run)], {
      cwd: repoRoot(),
      env: {
        ...Bun.env,
        PATH: `${join(tree.path, 'bin')}:${Bun.env['PATH'] ?? ''}`,
        RUNNER_TEMP: tree.path,
        GITHUB_OUTPUT: output,
        GITHUB_REPOSITORY: 'o/r',
        RUN: '77',
      },
    });
    expect(await child.exited).toBe(0);
    expect(await Bun.file(join(tree.path, 'asked')).text()).toContain(
      'repos/o/r/actions/runs/77/jobs?per_page=100',
    );
    const rows = (await Bun.file(output).text()).trim().replace(/^rows=/, '');
    if (rows === '') return [];
    return (JSON.parse(rows) as { include: { app: string }[] }).include.map((row) => row.app);
  };

  test('hands over what is left, nothing when nothing is, and every row when GitHub is silent', async () => {
    expect(await answered(passed(SCAFFOLD_SAMPLE))).toEqual(rest);
    expect(await answered(passed(every))).toEqual([]);
    expect(await answered(undefined)).toEqual(every);
  });

  test('asked only of a run that is reused, by its number, for what succeeded', () => {
    expect(step?.if).toBe("steps.tested.outputs.tested == 'true'");
    expect(step?.env).toEqual({
      GH_TOKEN: expr('github.token'),
      RUN: expr('steps.tested.outputs.run'),
    });
    expect(text(step?.run)).toContain('select(.conclusion == "success")');
    const ask = (tested.steps ?? []).find((one) => one.id === 'tested');
    expect(text(ask?.run)).toContain('.data.run');
  });
});
