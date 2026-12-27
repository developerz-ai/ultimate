// A push that reuses the green run of its pull request runs the scaffolds that run left out: its rows
// may have been three of eleven. Which passed is read off that run's own jobs, and a doubt is all.

import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { chmod } from 'node:fs/promises'; // why: Bun has no chmod.
import { join } from 'node:path'; // why: Bun exposes no path-join primitive.
import { tempTree } from '@ultimat3/testing';
import { outstandingScaffolds, scaffoldVerdict } from './ci-scaffold-rows';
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

/** What the job does with the outputs it needs: the rows it runs, or undefined where it is skipped. */
const ranBy = (own: Readonly<Record<string, string>>): readonly string[] | undefined => {
  const context = Object.fromEntries(
    Object.entries(own).map(([name, value]) => [`needs.${name}`, value]),
  );
  const run = evaluateIf(text(smoke.if), { 'github.event_name': 'push', ...context });
  expect(run, 'extend scripts/lib/workflow-if.ts to read it').toBeDefined();
  if (run !== true) return undefined;
  const [, one = '', other = '', written = ''] =
    /^\$\{\{ fromJSON\(([\w.]+) \|\| ([\w.]+) \|\| '([^']+)'\) \}\}$/.exec(
      text(smoke.strategy?.matrix),
    ) ?? [];
  const matrix = JSON.parse(context[one] || context[other] || written) as {
    include: { app: string }[];
  };
  return matrix.include.map((row) => row.app);
};
/** What `changes` hands every push of code. */
const CHANGES = {
  'changes.outputs.heavy': 'true',
  'changes.outputs.scaffold': JSON.stringify({ include: SCAFFOLD_ROWS }),
};

describe('unit · ci.yml · scaffold-smoke on a push', () => {
  test('that reuses no run, or whose question gave no answer, runs every row', () => {
    expect(ranBy(CHANGES)).toEqual(every);
    expect(ranBy({ ...CHANGES, 'tested.outputs.tested': 'false' })).toEqual(every);
    // The step died, or was never reached: a run is reused, and nobody said what it left out.
    expect(ranBy({ ...CHANGES, 'tested.outputs.tested': 'true' })).toEqual(every);
    expect(ranBy({ ...CHANGES, 'changes.outputs.heavy': 'false' })).toBeUndefined();
  });

  test('where neither job answered, runs the rows the workflow has written out: all of them', () => {
    expect(ranBy({ 'tested.outputs.tested': 'true' })).toEqual(every);
    expect(text(smoke.strategy?.matrix)).toContain(
      `'${JSON.stringify({ include: SCAFFOLD_ROWS })}'`,
    );
  });

  test('the answer is an output of `tested`, and a word where nothing is left', () => {
    const outputs: unknown = (tested as Readonly<Record<string, unknown>>)['outputs'];
    expect(outputs).toEqual({
      tested: expr('steps.tested.outputs.tested'),
      scaffold: expr('steps.scaffold.outputs.verdict'),
    });
    expect(scaffoldVerdict([])).toBe('all');
    expect(scaffoldVerdict(SCAFFOLD_ROWS)).toBe(JSON.stringify({ include: SCAFFOLD_ROWS }));
  });
});

describe.skipIf(process.platform === 'win32')('live process · the step that asks', () => {
  /** The step over a stand-in for `gh` that prints `names`, or fails. */
  const answered = async (names: readonly string[] | undefined): Promise<string> => {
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
    return /^verdict=(.+)\n$/.exec(await Bun.file(output).text())?.[1] ?? '';
  };

  // Through the job's own `if` and matrix: what the step writes is what the rows are read from.
  test('what it answers is what the job runs: the rest, nothing, or every row where GitHub is silent', async () => {
    const ran = async (names: readonly string[] | undefined) =>
      ranBy({
        ...CHANGES,
        'tested.outputs.tested': 'true',
        'tested.outputs.scaffold': await answered(names),
      });
    expect(await ran(passed(SCAFFOLD_SAMPLE))).toEqual(rest);
    expect(await ran(passed(every))).toBeUndefined();
    expect(await ran(undefined)).toEqual(every);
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
