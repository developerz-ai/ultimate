// The app's own workflow, read by `x doctor` and so by `x upgrade`: a job that runs the gate over a
// checkout of one commit is named with the line it is missing. The line is pasted here as printed
// and run in the clone a runner holds, and the break is seen after it.

import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
// why: Bun ships no path joiner.
import { join } from 'node:path';
import type { RouteFact } from '@ultimat3/manifest';
import { buildManifest, MANIFEST_FILENAME } from '@ultimat3/manifest';
import type { TempTree } from '@ultimat3/testing';
import { TEMP_TREE_GIT_ENV, tempTree } from '@ultimat3/testing';
import { writeAppManifest } from './app-manifest';
import { reportDoctor } from './cmd-doctor';
import { probe } from './cmd-doctor-fixture';
import { git } from './cmd-upgrade-fixture';
import { ciCheckoutWarnings } from './doctor-ci-checkout';
import { exec } from './exec';
import type { Finding } from './output';
import { renderJson } from './output';
import { CI_WORKFLOW_PATH, githubFiles } from './templates/github/ci.yml';
import { CONTRACT_BASE_STEP } from './templates/github/ci-scope';
import { names } from './templates/naming';
import { contractDiffOutcome } from './verify-contract-diff';

// Two cases spawn a dozen `git`s: seconds on a loaded runner, never bun's default five.
setDefaultTimeout(60_000);

let tree: TempTree;
beforeEach(async () => {
  tree = tempTree('x-doctor-ci-');
  await Bun.write(join(tree.path, '.git/HEAD'), 'ref: refs/heads/main\n');
  await app(tree.path);
});
afterEach(() => tree.dispose());

const app = async (dir: string, scripts: Readonly<Record<string, string>> = {}) => {
  await Bun.write(join(dir, MANIFEST_FILENAME), '{}\n');
  const all = { verify: 'x verify', ...scripts };
  await Bun.write(join(dir, 'package.json'), JSON.stringify({ name: 'demo', scripts: all }));
};

const asked = async (text: string, file = CI_WORKFLOW_PATH): Promise<readonly Finding[]> => {
  await Bun.write(join(tree.path, file), text);
  return ciCheckoutWarnings(tree.path);
};

/** `${{ … }}`, as a workflow spells it. */
const expression = (text: string): string => ['$', `{{ ${text} }}`].join('');

const STEPS = ['- uses: actions/checkout@v5', '- run: bun install', '- run: bun run verify'];
/** A workflow of one job, `gate`. */
const workflow = (steps: readonly string[] = STEPS, on = 'push', job = ''): string =>
  `name: ci\non: ${on}\njobs:\n  gate:\n    runs-on: ubuntu-latest\n${job}    steps:\n${steps
    .map((step) => `      ${step}\n`)
    .join('')}`;

const scaffolded = String(
  githubFiles(names('demo-app')).find((one) => one.path === CI_WORKFLOW_PATH)?.contents,
);

/** The step a fix prints, which is the whole of it: what names the file is a comment of YAML's. */
const stepOf = (warnings: readonly Finding[]): string => {
  expect(warnings).toHaveLength(1);
  return warnings[0]?.fix ?? expect.unreachable('the fix holds no step');
};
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
    await app(tree.path, scripts);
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

  test('two commits serve a push and not a pull request, which has no base branch by name', async () => {
    const steps = [
      '- uses: actions/checkout@v5',
      '  with: { fetch-depth: 2 }',
      '- run: bun run verify',
    ];
    expect(await asked(workflow(steps, '[push]'))).toEqual([]);
    const [warning] = await asked(workflow(steps, '[push, pull_request]'));
    expect(warning?.cause).toContain('2 commits');
    expect(await asked(workflow(steps, '\n  pull_request:\n    branches: [main]'))).toHaveLength(1);
  });

  test('an app in a folder of the repository, by the path its reader opens', async () => {
    const dir = join(tree.path, 'apps/shop');
    await app(dir);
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

  test('a local action that fetches', async () => {
    const action =
      'runs:\n  using: composite\n  steps:\n    - run: git fetch origin main\n      shell: bash\n';
    await Bun.write(join(tree.path, '.github/actions/base/action.yml'), action);
    const steps = [STEPS[0] ?? '', '- uses: ./.github/actions/base', STEPS[2] ?? ''];
    expect(await asked(workflow(steps))).toEqual([]);
    expect(
      await asked(workflow([STEPS[0] ?? '', '- uses: ./.github/actions/gone', STEPS[2] ?? ''])),
    ).toHaveLength(1);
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

const route = (url: string): RouteFact => ({
  url,
  render: 'ssr',
  offline: 'network-only',
  hydrate: 'never',
  revalidateTags: [],
  surface: 'site',
});
const built = (...urls: readonly string[]) =>
  buildManifest({ app: { name: 'fixture', version: '1.0.0' }, routes: urls.map(route) });

describe.skipIf(process.platform === 'win32')(
  'x doctor · its line, run as a runner runs it',
  () => {
    /**
     * A repository, and what `actions/checkout` leaves of one ref of it at depth 1. `pushed` is a
     * push of two commits with the break in the first, and the event file GitHub leaves of it.
     */
    const checkout = async (ref: string, as: string, pushed: boolean) => {
      const origin = join(tree.path, 'origin');
      await git(tree.path, 'init', '-q', '-b', 'trunk', origin);
      const commit = async (message: string, ...urls: readonly string[]): Promise<string> => {
        await writeAppManifest(origin, built(...urls));
        await Bun.write(join(origin, 'message.txt'), message);
        await git(origin, 'add', '-A');
        await git(origin, '-c', 'commit.gpgsign=false', 'commit', '-qm', message);
        return (await git(origin, 'rev-parse', 'HEAD')).trim();
      };
      const start = await commit('published', '/posts', '/about');
      if (ref !== 'trunk') await git(origin, 'checkout', '-qb', ref);
      await commit('the break', '/posts');
      const event = join(tree.path, 'event.json');
      if (pushed) {
        await commit('a readme', '/posts');
        await Bun.write(event, JSON.stringify({ ref: `refs/heads/${ref}`, before: start }));
      }
      const dir = join(tree.path, 'runner');
      await git(tree.path, 'init', '-q', dir);
      await git(dir, 'remote', 'add', 'origin', `file://${origin}`);
      await git(dir, 'fetch', '-q', '--no-tags', '--depth=1', 'origin', `+refs/heads/${ref}:${as}`);
      await git(dir, 'checkout', '-q', '--detach', as);
      return { dir, env: pushed ? { GITHUB_EVENT_NAME: 'push', GITHUB_EVENT_PATH: event } : {} };
    };

    const FOLDER = [
      '- uses: actions/checkout@v5',
      '  with: { path: runner }',
      '- working-directory: runner',
      '  run: bun run verify',
    ];
    test.each([
      ['a push, line alone', 'trunk', 'refs/remotes/origin/trunk', workflow(), undefined],
      ['a checkout in a folder', 'trunk', 'refs/remotes/origin/trunk', workflow(FOLDER), undefined],
      [
        'a push, with the job token',
        'trunk',
        'refs/remotes/origin/trunk',
        scaffolded.replace(CONTRACT_BASE_STEP, ''),
        undefined,
      ],
      [
        'a pull request',
        'feature',
        'refs/remotes/pull/1/merge',
        workflow(STEPS, 'pull_request'),
        { GITHUB_BASE_REF: 'trunk' },
      ],
    ])('%s: the break is seen after it', async (_name, ref, as, text, pull) => {
      const [step] = Bun.YAML.parse(stepOf(await asked(text))) as [
        { readonly run: string; readonly 'working-directory'?: string },
      ];
      const { dir, env: event } = await checkout(ref, as, pull === undefined);
      const env = { CI: 'true', ...event, ...pull };
      const before = await contractDiffOutcome(dir, exec, built('/posts'), env);
      expect(before.findings[0]?.cause).toStartWith('not judged, nothing was compared');
      // A step stands where it says, from the workspace, which is the checkout unless that has a path.
      const workspace = text.includes('path: runner') ? tree.path : dir;
      const ran = await exec(['bash', '-eo', 'pipefail', '-c', step.run], {
        cwd: join(workspace, step['working-directory'] ?? '.'),
        env: TEMP_TREE_GIT_ENV,
      });
      expect([ran.code, ran.ok ? '' : ran.stderr]).toEqual([0, '']);
      const { findings, warnings } = await contractDiffOutcome(dir, exec, built('/posts'), env);
      const told = [...findings.map((one) => one.cause), ...(warnings ?? [])];
      expect(told).toEqual([expect.stringContaining('/about')]);
    });
  },
);
