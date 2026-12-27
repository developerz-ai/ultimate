// `vanished-tests`: a test title present at the base and gone at HEAD, per directory. A warning
// when the directory's own source changed too (tests leave with their code), `X_TEST_VANISHED`
// when it did not — a split or rewrite that dropped cases, the shape that lost 19 tests in mail
// and render with only a review bot noticing.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun exposes no tmpdir().
import { TEMP_TREE_GIT_ENV, tempTrees } from '../packages/testing/src/temp-tree';
import { run } from './lib/run';
import { check, renamedTitles, vanishedGaps, vanishedTests } from './vanished-tests';

describe('vanishedGaps', () => {
  test('a title gone from a directory whose source did not change is an error', () => {
    const gaps = vanishedGaps(
      new Map([['packages/mail/src', { base: ['a', 'b', 'b'], head: ['a', 'b'] }]]),
      new Set(),
    );
    expect(gaps).toEqual([{ dir: 'packages/mail/src', title: 'b', blocking: true }]);
  });

  test('the same loss beside a changed or deleted source file is a warning', () => {
    const gaps = vanishedGaps(
      new Map([['packages/mail/src', { base: ['a'], head: [] }]]),
      new Set(['packages/mail/src']),
    );
    expect(gaps).toEqual([{ dir: 'packages/mail/src', title: 'a', blocking: false }]);
  });

  test('a title that moved to another file of the same directory, or was added, is no gap', () => {
    const gaps = vanishedGaps(
      new Map([['packages/render/src', { base: ['x', 'y'], head: ['y', 'x', 'z'] }]]),
      new Set(),
    );
    expect(gaps).toEqual([]);
  });
});

const trees = tempTrees();
afterAll(() => trees.dispose());

const git = async (cwd: string, ...args: string[]) => {
  const ran = await run(['git', ...args], { cwd, env: { ...Bun.env, ...TEMP_TREE_GIT_ENV } });
  if (!ran.ok) expect.unreachable(`git ${args.join(' ')}: ${ran.output}`);
};

const SUITE = "test('sends', () => {});\ntest('retries', () => {});\ntest('bounces', () => {});\n";

async function repo(): Promise<string> {
  const dir = trees.make('vanished-tests-');
  await git(dir, 'init', '-q', '-b', 'work');
  await Bun.write(`${dir}/packages/mail/src/send.ts`, 'export const send = 1;\n');
  await Bun.write(`${dir}/packages/mail/src/send.test.ts`, SUITE);
  await git(dir, 'add', '.');
  await git(dir, 'commit', '-q', '-m', 'base');
  await git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  return dir;
}

describe('vanishedTests, over a real repository', () => {
  test('a split that drops a case is X_TEST_VANISHED; the moved ones are not', async () => {
    const dir = await repo();
    await Bun.write(`${dir}/packages/mail/src/send.test.ts`, "test('sends', () => {});\n");
    await Bun.write(`${dir}/packages/mail/src/send-retry.test.ts`, "test('retries', () => {});\n");
    const result = await vanishedTests(dir);
    expect(result.ok).toBe(false);
    expect(result.findings.map((finding) => [finding.code, finding.at])).toEqual([
      ['X_TEST_VANISHED', 'packages/mail/src'],
    ]);
    expect(result.findings[0]?.cause).toContain('bounces');
    expect(result.warnings).toEqual([]);
  });

  test('a case leaving with its deleted source is a warning, and the run is ok', async () => {
    const dir = await repo();
    await Bun.write(`${dir}/packages/mail/src/send.test.ts`, "test('sends', () => {});\n");
    await Bun.write(`${dir}/packages/mail/src/send.ts`, 'export const send = 2;\n');
    const result = await vanishedTests(dir);
    expect(result.ok).toBe(true);
    expect(result.findings).toEqual([]);
    expect(result.warnings.map((finding) => finding.cause)).toEqual([
      expect.stringContaining('retries'),
      expect.stringContaining('bounces'),
    ]);
  });

  test('a deleted test file counts at the base; an explicit base ref is honoured', async () => {
    const dir = await repo();
    await run(['git', 'rm', '-q', 'packages/mail/src/send.test.ts'], { cwd: dir });
    const result = await vanishedTests(dir, 'HEAD');
    expect(result.findings.map((finding) => finding.code)).toEqual(
      Array(3).fill('X_TEST_VANISHED'),
    );
  });

  test('a base that names no commit is refused by its name, never read as nothing vanished', async () => {
    const dir = await repo();
    await run(['git', 'rm', '-q', 'packages/mail/src/send.test.ts'], { cwd: dir });
    const result = await vanishedTests(dir, 'no-such-ref');
    expect(result.ok).toBe(false);
    expect(result.findings.map((finding) => finding.code)).toEqual(['X_PREFLIGHT_BASE_MISSING']);
    expect(result.findings[0]?.cause).toContain('no-such-ref');
    expect(result.findings[0]?.cause).toContain('has no such commit');
    // Nothing to fetch makes it one: the ref is what has to change.
    expect(result.findings[0]?.fix).not.toContain('git fetch');
    // Without its base the run would compare with another commit, and may be green for that.
    expect(result.findings[0]?.fix).toStartWith('git for-each-ref ');
    expect(result.findings[0]?.fix).toEndWith('with that --base');
    expect(result.findings[0]?.fix).toContain('no-such-ref');
    // Nothing was compared, so nothing is counted as vanished.
    const { ok, summary } = await check(dir, 'no-such-ref');
    expect({ ok, summary }).toEqual({ ok: false, summary: 'no test file was compared' });
  });

  test('a base git has and a listing that failed is told as that, never as a missing commit', async () => {
    const dir = await repo();
    // An index git cannot read: the ref resolves, and neither the diff nor `ls-files` answers.
    await Bun.write(`${dir}/.git/index`, 'not an index');
    const [finding, ...rest] = (await vanishedTests(dir, 'HEAD')).findings;
    expect(rest).toEqual([]);
    expect(finding?.code).toBe('X_PREFLIGHT_BASE_MISSING');
    expect(finding?.cause).not.toContain('no such commit');
    expect(finding?.cause).toContain('git could not list what changed since HEAD');
    expect(finding?.fix).toStartWith('git diff --name-only HEAD');
    expect(finding?.fix).toEndWith('scripts/vanished-tests.ts --base HEAD');
  });

  test('no base is refused, never read as nothing vanished', async () => {
    const dir = await repo();
    await git(dir, 'update-ref', '-d', 'refs/remotes/origin/main');
    const result = await vanishedTests(dir);
    expect(result.ok).toBe(false);
    expect(result.findings[0]?.code).toBe('X_PREFLIGHT_BASE_MISSING');
    expect(result.findings[0]?.fix).toStartWith('git fetch --no-tags origin ');
  });
});

/** The red-exit titles PR #1747 renamed without a `// was:` marker. */
const RED_TITLES = [
  'a merge touching .github/workflows/ is never pushed with the job token, and is handed on',
  'a conflict with no twin open files one issue, and the run is red',
  'a blocked week goes red, files an issue and leaves the twin open',
  'a red merge job still reports, and leaves a clean week green',
];
const GREEN_TITLES = [
  'a merge touching .github/workflows/ is never pushed with the job token, and is green',
  'a conflict with no twin open files one issue, and the run is green',
  'a blocked week goes green, files an issue and leaves the twin open',
  'a failed-but-not-cancelled merge still reports, and leaves a clean week green',
];

async function nextSyncRepo(): Promise<string> {
  const dir = await repo();
  await Bun.write(`${dir}/.github/workflows/next-sync.yml`, 'name: next sync\n');
  await Bun.write(
    `${dir}/scripts/next-sync-workflow-run.test.ts`,
    [
      "import { readWorkflow } from './lib/ci-workflow-read';",
      "const workflow = await readWorkflow('next-sync.yml');",
      ...RED_TITLES.map((title) => `test(${JSON.stringify(title)}, () => {});`),
    ].join('\n'),
  );
  await git(dir, 'add', '.');
  await git(dir, 'commit', '-q', '-m', 'next sync tests');
  await git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  return dir;
}

/** The renamed file's HEAD text: every title new, no `// was:` marker. */
const renamedNextSyncText = [
  "import { readWorkflow } from './lib/ci-workflow-read';",
  "const workflow = await readWorkflow('next-sync.yml');",
  ...GREEN_TITLES.map((title) => `test(${JSON.stringify(title)}, () => {});`),
].join('\n');

describe('a test renamed with a changed workflow', () => {
  test('a changed workflow cannot explain a lost test of another workflow in the same file', async () => {
    const dir = await nextSyncRepo();
    const path = `${dir}/scripts/next-sync-workflow-run.test.ts`;
    await Bun.write(
      path,
      "readWorkflow('next-sync.yml');\nreadWorkflow('release-tag.yml');\ntest('release case', () => {});\n",
    );
    await git(dir, 'add', '.');
    await git(dir, 'commit', '-q', '-m', 'mixed coverage');
    await git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    await Bun.write(path, "readWorkflow('next-sync.yml');\nreadWorkflow('release-tag.yml');\n");
    await Bun.write(`${dir}/.github/workflows/next-sync.yml`, 'name: changed\n');
    const result = await vanishedTests(dir);
    expect(result.findings).toHaveLength(1);
    expect(result.warnings).toHaveLength(0);
  });

  test('a moved duplicate cannot explain an unrelated deleted duplicate', async () => {
    const dir = await nextSyncRepo();
    const path = `${dir}/scripts/next-sync-workflow-run.test.ts`;
    await Bun.write(path, "readWorkflow('next-sync.yml');\ntest('x', () => {});\n");
    await Bun.write(`${dir}/scripts/other.test.ts`, "test('x', () => {});\n");
    await git(dir, 'add', '.');
    await git(dir, 'commit', '-q', '-m', 'duplicate coverage');
    await git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    await Bun.write(path, "readWorkflow('next-sync.yml');\n");
    await Bun.write(`${dir}/scripts/other.test.ts`, '');
    await Bun.write(`${dir}/scripts/moved.test.ts`, "test('x', () => {});\n");
    await Bun.write(`${dir}/.github/workflows/next-sync.yml`, 'name: changed\n');
    const result = await vanishedTests(dir);
    expect(result.findings).toHaveLength(1);
    expect(result.warnings).toHaveLength(0);
  });

  test('explicit rename markers account for each renamed title', async () => {
    const dir = await nextSyncRepo();
    await Bun.write(
      `${dir}/scripts/next-sync-workflow-run.test.ts`,
      `${renamedNextSyncText}\n${RED_TITLES.map((title) => `// was: "${title}"`).join('\n')}\n`,
    );
    await Bun.write(`${dir}/.github/workflows/next-sync.yml`, 'name: next sync v2\n');
    const result = await vanishedTests(dir);
    expect(result.ok).toBe(true);
    expect(result.findings).toEqual([]);
    expect(result.warnings).toHaveLength(0);
  });

  test('the same rename without a workflow change still reports X_TEST_VANISHED', async () => {
    const dir = await nextSyncRepo();
    await Bun.write(`${dir}/scripts/next-sync-workflow-run.test.ts`, renamedNextSyncText);
    await Bun.write(`${dir}/.github/workflows/unrelated.yml`, 'name: unrelated\n');
    const result = await vanishedTests(dir);
    expect(result.ok).toBe(false);
    expect(result.findings.map((finding) => finding.code)).toEqual(
      Array(RED_TITLES.length).fill('X_TEST_VANISHED'),
    );
    expect(result.warnings).toEqual([]);
  });

  test('a newly added workflow reference cannot explain old coverage', async () => {
    const dir = await repo();
    await Bun.write(`${dir}/packages/mail/src/send.test.ts`, "readWorkflow('next-sync.yml');\n");
    await Bun.write(`${dir}/.github/workflows/next-sync.yml`, 'name: changed\n');
    const result = await vanishedTests(dir);
    expect(result.findings).toHaveLength(3);
    expect(result.warnings).toHaveLength(0);
  });

  test('duplicate losses remain blocking when a workflow changes', async () => {
    const dir = await nextSyncRepo();
    const path = `${dir}/scripts/next-sync-workflow-run.test.ts`;
    await Bun.write(
      path,
      "readWorkflow('next-sync.yml');\ntest('x', () => {});\ntest('x', () => {});\n",
    );
    await Bun.write(`${dir}/scripts/other.test.ts`, "test('x', () => {});\n");
    await git(dir, 'add', '.');
    await git(dir, 'commit', '-q', '-m', 'duplicate titles');
    await git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    await Bun.write(path, "readWorkflow('next-sync.yml');\ntest('x', () => {});\n");
    await Bun.write(`${dir}/scripts/other.test.ts`, '');
    await Bun.write(`${dir}/.github/workflows/next-sync.yml`, 'name: changed\n');
    const result = await vanishedTests(dir);
    expect(result.warnings).toHaveLength(0);
    expect(result.findings).toHaveLength(2);
  });
});

describe('a test renamed on purpose says what it was called', () => {
  test('a // was: line names the old title, and only that line counts', () => {
    const source = [
      '  // was: "row 857 of the wiki page carries that fix verbatim"',
      "  test('its row on the mcp error page carries that fix verbatim', () => {});",
      '  const note = \'// was: "not a declaration"\';',
    ].join('\n');
    expect(renamedTitles(source)).toEqual(['row 857 of the wiki page carries that fix verbatim']);
  });

  test('the old title it names is no vanished case', () => {
    const titles = new Map([
      [
        'packages/mcp/src',
        { base: ['row 857 of the wiki page'], head: ['row 857 of the wiki page'] },
      ],
    ]);
    expect(vanishedGaps(titles, new Set())).toEqual([]);
  });
});
