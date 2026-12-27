// The app's own workflow, read by `x doctor` and so by `x upgrade`: a job that runs the gate over a
// checkout of one commit is named with the line it is missing, and one that needs no word gets none.
// The line itself, run in the clone a runner holds: `doctor-ci-checkout-run.test.ts`.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
// why: Bun ships no path joiner.
import { join } from 'node:path';
import { MANIFEST_FILENAME } from '@ultimat3/manifest';
import type { TempTree } from '@ultimat3/testing';
import { tempTree } from '@ultimat3/testing';
import { reportDoctor } from './cmd-doctor';
import { probe } from './cmd-doctor-fixture';
import { ciCheckoutWarnings } from './doctor-ci-checkout';
import {
  appIn,
  askedOf,
  expression,
  GATE,
  STEPS,
  scaffolded,
  stepOf,
  workflow,
} from './doctor-ci-checkout-fixture';
import type { Finding } from './output';
import { renderJson } from './output';
import { CI_WORKFLOW_PATH } from './templates/github/ci.yml';
import { CONTRACT_BASE_STEP } from './templates/github/ci-scope';

let tree: TempTree;
beforeEach(async () => {
  tree = tempTree('x-doctor-ci-');
  await Bun.write(join(tree.path, '.git/HEAD'), 'ref: refs/heads/main\n');
  await appIn(tree.path);
});
afterEach(() => tree.dispose());

const asked = (text: string): Promise<readonly Finding[]> => askedOf(tree.path, text);

/** `text` with `step` pasted above the first line that runs the gate, at that line's indent. */
const pasted = (text: string, step: string, gate: string): string =>
  text.replace(
    new RegExp(`^( *)${gate}`, 'm'),
    (line, indent: string) => `${indent}${step}\n${line}`,
  );

describe('x doctor · a workflow that runs the gate over one commit', () => {
  test('is named, with its job and the line to paste, and is then left alone', async () => {
    const warnings = await asked(workflow());
    expect(warnings.map(({ code, at }) => [code, at])).toEqual([
      ['X_MANIFEST_BREAKING', '.github/workflows/ci.yml'],
    ]);
    expect(warnings[0]?.cause).toContain('job gate of .github/workflows/ci.yml');
    expect(warnings[0]?.cause).toContain('checks out one commit');
    expect(warnings[0]?.fix).toEndWith(
      '   # in .github/workflows/ci.yml, job gate, above the step that runs the gate',
    );
    const step = stepOf(warnings);
    expect(step).toStartWith('- run: git fetch ');
    expect(await asked(pasted(workflow(), step, '- run: bun run verify'))).toEqual([]);
  });

  test('the workflow `x new` wrote before 33.3.0: the job token rides with the line, and today’s is quiet', async () => {
    expect(await asked(scaffolded)).toEqual([]);
    const older = scaffolded.replace(CONTRACT_BASE_STEP, '');
    expect(older).not.toBe(scaffolded);
    const warnings = await asked(older);
    // Its checkout keeps no credential, and a private repository answers none.
    const step = stepOf(warnings);
    expect(step).toContain('GH_TOKEN');
    const next = older.replace('      - run: bun run setup\n', (line) => `${line}      ${step}\n`);
    expect(await asked(next)).toEqual([]);
  });

  test('`x doctor` stays green and lists it', async () => {
    await Bun.write(join(tree.path, CI_WORKFLOW_PATH), workflow());
    const result = await reportDoctor(probe({ root: tree.path }));
    expect(result.ok).toBe(true);
    const { data } = JSON.parse(renderJson(result)) as {
      data: { warnings: (Finding & { readonly advice?: boolean })[] };
    };
    const [own] = await ciCheckoutWarnings(tree.path);
    const told = data.warnings.find((one) => one.at === CI_WORKFLOW_PATH);
    expect([told?.cause, told?.fix]).toEqual([own?.cause, own?.fix]);
    // Nothing is red without it, on this major: `x upgrade` keeps it apart from what an app owes.
    expect(told?.advice).toBe(true);
  });

  test.each([
    [
      'a script that runs the gate through another',
      ['- run: bun run ci'],
      { ci: 'biome ci && bun run verify' },
    ],
    ['the binary by its path', ['- run: ./node_modules/.bin/x verify --json'], {}],
    [
      'a block of several lines',
      ['- run: |', '    bun run setup', '    bunx x verify \\', '      --json'],
      {},
    ],
    [
      'a list of steps that holds contract-diff',
      ['- run: bunx x verify --only lint,contract-diff'],
      {},
    ],
    ['a fetch below the gate', ['- run: bunx x verify', '- run: git fetch origin main'], {}],
    ['a fetch behind the gate, in its step', ['- run: bunx x verify && git fetch origin main'], {}],
    [
      'a fetch behind the gate, in a script',
      ['- run: bun run ci'],
      { ci: 'bun run verify; git fetch origin main' },
    ],
    [
      'a fetch that only says what it would do',
      ['- run: git fetch --dry-run origin main', GATE],
      {},
    ],
    ['a fetch step switched off', ['- { if: false, run: git fetch origin main }', GATE], {}],
    [
      'a fetch step switched off by an expression',
      [`- { if: "${expression('false')}", run: git fetch origin main }`, GATE],
      {},
    ],
    [
      'a comment that says fetch',
      ['- run: |', '    # git fetch origin main', '    bunx x verify'],
      {},
    ],
    [
      'a line that prints a fetch',
      ["- run: echo 'git fetch origin main'; printf '%s' \"git pull\"", '- run: bunx x verify'],
      {},
    ],
  ])('%s', async (_name, gate, scripts) => {
    await appIn(tree.path, scripts);
    expect(await asked(workflow(['- uses: actions/checkout@v5', ...gate]))).toHaveLength(1);
  });

  test('a fetch step under a matrix condition, in a job with no matrix: it never runs', async () => {
    const steps = [
      '- uses: actions/checkout@v5',
      "- if: contains(matrix.only, 'contract-diff')",
      '  run: git fetch --unshallow origin main',
      '- run: bun run verify',
    ];
    const [warning] = await asked(workflow(steps));
    expect(warning?.cause).toContain('no matrix');
    const matrix = `    strategy:\n      matrix: ${expression('fromJSON(inputs.parts)')}\n`;
    expect(await asked(workflow(steps, 'push', matrix))).toEqual([]);
  });

  test('a gate that never runs is not the one that is judged', async () => {
    const dead = ['- if: matrix.fetch', '  run: bunx x verify'];
    const live = ['- run: git fetch origin main', '- run: bunx x verify'];
    expect(await asked(workflow([STEPS[0] ?? '', ...dead, ...live]))).toEqual([]);
    expect(await asked(workflow([STEPS[0] ?? '', ...dead, '- run: bunx x verify']))).toHaveLength(
      1,
    );
    // Nor is a checkout that never runs the one it stands in.
    const whole = '- { uses: actions/checkout@v4, if: matrix.fetch, with: { fetch-depth: 0 } }';
    const both = [STEPS[0] ?? '', whole, '- run: bunx x verify'];
    expect(await asked(workflow(both))).toHaveLength(1);
    // An operator inside of a text is none.
    const quoted = `- { if: "contains('a && matrix.fetch && b', 'a')", run: bunx x verify }`;
    expect(await asked(workflow([STEPS[0] ?? '', quoted]))).toHaveLength(1);
  });

  test('a condition is dead only where every way through it needs a matrix value', async () => {
    const under = (condition: string): Promise<readonly Finding[]> =>
      asked(
        workflow([
          '- uses: actions/checkout@v5',
          `- if: ${condition}`,
          '  run: git fetch --unshallow origin main',
          '- run: bun run verify',
        ]),
      );
    const only = "contains(matrix.only, 'contract-diff')";
    for (const dead of [
      'matrix.fetch',
      "matrix.part == 'gate'",
      expression(`!cancelled() && ${only}`),
      `${only} || matrix.fetch`,
    ]) {
      expect((await under(dead))[0]?.cause).toContain('no matrix');
    }
    // No matrix makes each of these true, or leaves it to the run.
    for (const live of [
      `github.event_name == 'push' || ${only}`,
      "matrix.part != 'lint'",
      expression('!matrix.skip'),
      "matrix.part == ''",
    ]) {
      expect(await under(live)).toEqual([]);
    }
  });

  test('a fetch counts in the checkout the gate runs in, and nowhere else', async () => {
    const own = ['- uses: actions/checkout@v5', '  with: { path: app }'];
    const gate = ['- working-directory: app', '  run: bun run verify'];
    const fetched = '- run: git fetch origin main';
    // Above the checkout, and beside it.
    const above = [STEPS[0] ?? '', fetched, ...own, ...gate];
    const beside = [STEPS[0] ?? '', ...own, fetched, ...gate];
    for (const steps of [above, beside]) {
      const text = workflow(steps);
      const warnings = await asked(text);
      expect(warnings[0]?.cause).toContain('checks out one commit');
      // The step stands in that checkout, so it is the one that counts.
      expect(await asked(pasted(text, stepOf(warnings), '- working-directory: app'))).toEqual([]);
    }
    const bare = [
      '- uses: actions/checkout@v5',
      '  with: { path: app, persist-credentials: false }',
    ];
    const [step] = Bun.YAML.parse(stepOf(await asked(workflow([...bare, ...gate])))) as [Finding];
    expect(step).toMatchObject({
      'working-directory': 'app',
      env: { GH_TOKEN: expect.anything() },
    });
    const inside = [...own, '- working-directory: app', '  run: git fetch origin main', ...gate];
    expect(await asked(workflow(inside))).toEqual([]);
    // Where the line itself says another folder, it may be the one.
    for (const run of ['git -C app fetch origin main', 'cd app && git fetch origin main']) {
      expect(await asked(workflow([...own, `- run: ${run}`, ...gate]))).toEqual([]);
    }
  });

  test('the step names its checkout where the steps of the workflow start in another folder', async () => {
    const starts = (folder: string, holder = ''): string =>
      `${holder}defaults: { run: { working-directory: ${folder} } }\n`;
    const gate = ['- working-directory: .', '  run: bun run verify'];
    const root = workflow([STEPS[0] ?? '', ...gate]);
    const folder = async (text: string): Promise<unknown> => {
      const warnings = await asked(text);
      expect(await asked(pasted(text, stepOf(warnings), '- working-directory: '))).toEqual([]);
      return (Bun.YAML.parse(stepOf(warnings)) as [Readonly<Record<string, unknown>>])[0][
        'working-directory'
      ];
    };
    expect(await folder(root)).toBeUndefined();
    expect(await folder(`${starts('dist')}${root}`)).toBe('.');
    expect(await folder(workflow([STEPS[0] ?? '', ...gate], 'push', starts('dist', '    ')))).toBe(
      '.',
    );
    // There already.
    const own = ['- uses: actions/checkout@v5', '  with: { path: app }'];
    const inside = workflow([...own, '- working-directory: app', '  run: bun run verify']);
    expect(await folder(inside)).toBe('app');
    expect(await folder(`${starts('./app')}${inside}`)).toBeUndefined();
  });

  test('two commits serve a push of one, and no pull request, which has no base branch by name', async () => {
    const deep = (depth: number) => [
      '- uses: actions/checkout@v5',
      `  with: { fetch-depth: ${String(depth)} }`,
      '- run: bun run verify',
    ];
    const [warning] = await asked(workflow(deep(2), '[push, pull_request]'));
    expect(warning?.cause).toContain('2 commits and not the base branch');
    expect(await asked(workflow(deep(2), '\n  pull_request:\n    branches: [main]'))).toHaveLength(
      1,
    );
    // A push of several is compared by its last commit alone.
    const push = await asked(workflow(deep(2), '[push]'));
    expect(push[0]?.cause).toBe(
      'not judged as a whole: job gate of .github/workflows/ci.yml checks out 2 commits, so contract-diff compares the last commit alone of a push of 2 or more, where the manifest before it can be read, and a break in an earlier one is green',
    );
    const after = pasted(workflow(deep(2), '[push]'), stepOf(push), '- run: bun run verify');
    expect(await asked(after)).toEqual([]);
    // As far as the pasted line reaches, or for builds of one commit each: nothing to add.
    expect(await asked(workflow(deep(100), '[push]'))).toEqual([]);
    // Either filter of tags alone limits a workflow to tags.
    for (const on of [
      '[workflow_dispatch]',
      '\n  push:\n    tags: ["v*"]',
      '\n  push:\n    tags-ignore: ["v*"]',
    ]) {
      expect(await asked(workflow(deep(2), on))).toEqual([]);
      expect(await asked(workflow(deep(1), on))).toHaveLength(1);
    }
    for (const only of [
      'branches: [main]',
      'branches: [main]\n    tags: ["v*"]',
      'branches-ignore: [wip]\n    tags: ["v*"]',
      'branches: [main]\n    tags-ignore: ["v*"]',
    ]) {
      expect(await asked(workflow(deep(2), `\n  push:\n    ${only}`))).toHaveLength(1);
    }
  });

  test('an app in a folder of the repository, by the path its reader opens', async () => {
    const dir = join(tree.path, 'apps/shop');
    await appIn(dir);
    const steps = [...STEPS.slice(0, 2), '- working-directory: apps/shop', '  run: bun run verify'];
    await Bun.write(join(tree.path, CI_WORKFLOW_PATH), workflow(steps));
    const [warning] = await ciCheckoutWarnings(dir);
    expect(warning?.at).toBe('../../.github/workflows/ci.yml');
    // The step runs the gate of that app, so the one at the root is not asked about it.
    expect(await ciCheckoutWarnings(tree.path)).toEqual([]);
  });
});

describe('x doctor · a workflow with nothing to say about', () => {
  test.each([
    [
      'the whole history',
      ['- uses: actions/checkout@v5', '  with: { fetch-depth: 0 }', '- run: bun run verify'],
    ],
    [
      'a depth an expression decides',
      [
        '- uses: actions/checkout@v5',
        `  with: { fetch-depth: "${expression('inputs.depth')}" }`,
        '- run: bun run verify',
      ],
    ],
    [
      'a fetch of its own',
      [
        '- uses: actions/checkout@v5',
        '- run: git fetch --no-tags origin main',
        '- run: bun run verify',
      ],
    ],
    [
      'a fetch in the gate’s own step',
      ['- uses: actions/checkout@v5', '- run: git fetch origin main && bunx x verify'],
    ],
    [
      'a base named by hand',
      [
        '- uses: actions/checkout@v5',
        '- run: git update-ref "refs/remotes/origin/$GITHUB_BASE_REF" HEAD^1',
        '- run: bun run verify',
      ],
    ],
    ['no gate', ['- uses: actions/checkout@v5', '- run: bun test']],
    [
      'a fetch between a gate that is switched off and the one that runs',
      [
        '- uses: actions/checkout@v5',
        '- { if: false, run: bunx x verify }',
        '- run: git fetch origin main',
        '- run: bun run verify',
      ],
    ],
    [
      'a gate that is switched off',
      ['- uses: actions/checkout@v5', '- { if: false, run: bunx x verify }'],
    ],
    [
      'a gate without contract-diff',
      ['- uses: actions/checkout@v5', '- run: bun run verify --only typecheck,lint'],
    ],
    [
      'the plan and the merge',
      [
        '- uses: actions/checkout@v5',
        '- run: bun run verify plan --json',
        '- run: bun run verify merge a.json',
      ],
    ],
    ['no checkout this can read', ['- run: git clone . app', '- run: bun run verify']],
    [
      'a checkout of another repository',
      [
        '- uses: actions/checkout@v5',
        '  with: { repository: acme/tools }',
        '- run: bun run verify',
      ],
    ],
    ['a line that prints the gate', ['- uses: actions/checkout@v5', "- run: echo 'bunx x verify'"]],
    [
      'a fetch behind options and another command',
      [
        '- uses: actions/checkout@v5',
        '- run: timeout 60 git -c protocol.version=2 -C . fetch origin main',
        '- run: bun run verify',
      ],
    ],
  ])('%s', async (_name, steps) => {
    expect(await asked(workflow(steps))).toEqual([]);
  });

  test('a script that fetches, called before the gate or by it', async () => {
    await appIn(tree.path, { base: 'git fetch origin main', ci: 'bun run base && x verify' });
    expect(await asked(workflow([STEPS[0] ?? '', '- run: bun run base', GATE]))).toEqual([]);
    expect(await asked(workflow([STEPS[0] ?? '', '- run: bun run ci']))).toEqual([]);
  });

  test('a job that is switched off', async () => {
    expect(await asked(workflow(STEPS, 'push', '    if: false\n'))).toEqual([]);
  });

  test('a local action that fetches', async () => {
    const action =
      'runs:\n  using: composite\n  steps:\n    - run: git fetch origin main\n      shell: bash\n';
    await Bun.write(join(tree.path, '.github/actions/base/action.yml'), action);
    const steps = [STEPS[0] ?? '', '- uses: ./.github/actions/base', STEPS[2] ?? ''];
    expect(await asked(workflow(steps))).toEqual([]);
    // Its steps start in the workspace, and not in the checkout below it, unless they say so.
    const own = ['- uses: actions/checkout@v5', '  with: { path: app }'];
    const gate = ['- working-directory: app', '  run: bun run verify'];
    expect(await asked(workflow([...own, steps[1] ?? '', ...gate]))).toHaveLength(1);
    const inside = action.replace(
      '      shell: bash',
      '      shell: bash\n      working-directory: app',
    );
    await Bun.write(join(tree.path, '.github/actions/base/action.yml'), inside);
    expect(await asked(workflow([...own, steps[1] ?? '', ...gate]))).toEqual([]);
    expect(
      await asked(workflow([STEPS[0] ?? '', '- uses: ./.github/actions/gone', STEPS[2] ?? ''])),
    ).toHaveLength(1);
  });

  test('a local action is read as its steps: one that is switched off is none, and a gate is one', async () => {
    const act = (...steps: readonly string[]) =>
      Bun.write(
        join(tree.path, '.github/actions/own/action.yml'),
        `runs:\n  using: composite\n  steps:\n${steps.map((step) => `    - ${step}\n`).join('')}`,
      );
    const calls = [STEPS[0] ?? '', '- uses: ./.github/actions/own'];
    await act('{ if: false, run: git fetch origin main, shell: bash }');
    expect(await asked(workflow([...calls, GATE]))).toHaveLength(1);
    await act('{ run: bunx x verify, shell: bash }');
    expect(await asked(workflow(calls))).toHaveLength(1);
    await act('{ run: git fetch origin main, shell: bash }', '{ run: bunx x verify, shell: bash }');
    expect(await asked(workflow(calls))).toEqual([]);
    // What a caller hands in, and a gate in another folder, are not told from the text.
    await act(`{ run: 'bunx x verify --only ${expression('inputs.only')}', shell: bash }`);
    expect(await asked(workflow(calls))).toEqual([]);
    await act('{ working-directory: apps/shop, run: bunx x verify, shell: bash }');
    expect(await asked(workflow(calls))).toEqual([]);
    await appIn(join(tree.path, 'apps/shop'));
    expect(await ciCheckoutWarnings(join(tree.path, 'apps/shop'))).toHaveLength(1);
    // Neither the app at the root nor the one it goes to: a line that leaves its folder says no app.
    await act('{ run: cd apps/shop && bunx x verify, shell: bash }');
    expect(await asked(workflow(calls))).toEqual([]);
    expect(await ciCheckoutWarnings(join(tree.path, 'apps/shop'))).toEqual([]);
    // Where it stays in its folder it says one.
    for (const run of [
      'cd . && bunx x verify',
      "cd './' && bunx x verify",
      'cd "." && bunx x verify',
    ]) {
      await act(`{ run: ${JSON.stringify(run)}, shell: bash }`);
      expect(await asked(workflow(calls)), run).toHaveLength(1);
    }
    // Each step starts anew: the folder of one is not where the next one stands.
    const setup = '{ working-directory: apps/shop, run: bun install, shell: bash }';
    await act(setup, '{ run: bunx x verify, shell: bash }');
    expect(await asked(workflow(calls))).toHaveLength(1);
  });

  test('a step of a local action runs under two conditions: its own and that of the step that calls it', async () => {
    const only = "contains(matrix.only, 'contract-diff')";
    const matrix = `    strategy:\n      matrix: ${expression('fromJSON(inputs.parts)')}\n`;
    for (const [own, caller] of [
      [only, 'always()'],
      ['always()', only],
      [only, only],
    ]) {
      await Bun.write(
        join(tree.path, '.github/actions/base/action.yml'),
        `runs:\n  using: composite\n  steps:\n    - if: ${own ?? ''}\n      run: git fetch origin main\n      shell: bash\n`,
      );
      const steps = [
        STEPS[0] ?? '',
        `- if: ${caller ?? ''}`,
        '  uses: ./.github/actions/base',
        GATE,
      ];
      const [warning] = await asked(workflow(steps));
      expect(warning?.cause, `${own ?? ''} · ${caller ?? ''}`).toContain('no matrix');
      expect(await asked(workflow(steps, 'push', matrix))).toEqual([]);
    }
  });

  test('a file that is no workflow, and an app that commits no manifest', async () => {
    for (const text of ['jobs: [\n', '- a\n', 'jobs:\n  gate: 3\n', ''])
      expect(await asked(text)).toEqual([]);
    await Bun.file(join(tree.path, MANIFEST_FILENAME)).delete();
    expect(await asked(workflow())).toEqual([]);
  });

  test('no .github at all', async () => {
    expect(await ciCheckoutWarnings(tree.path)).toEqual([]);
  });
});
