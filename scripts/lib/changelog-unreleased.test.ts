// The unreleased-entry rule, pure and over a real throwaway git repository: shipped source with no
// pending note is refused, and a test-only, docs-only, release or labelled change is not.

import { afterAll, describe, expect, test } from 'bun:test';
import { TEMP_TREE_GIT_ENV, tempTrees } from '../../packages/testing/src/temp-tree';
import { parseChangelog } from './changelog-sections';
import {
  addedUnreleasedEntries,
  eventLabels,
  isShippedSource,
  NO_CHANGELOG_LABEL,
  unreleasedGap,
} from './changelog-unreleased';
import { judgesPullRequest, unreleasedCheck } from './changelog-unreleased-git';
import { run } from './run';

const NOTES = 'docs/changelog/unreleased.md';
const FOLDER = 'docs/changelog/unreleased';
const EMPTY = '# Unreleased\n';
const NOTE = '- The cache bus keeps its subscription across a reconnect.';
const WRITTEN = `${EMPTY}\n### Fixed\n\n${NOTE}\n`;

const input = (over: Partial<Parameters<typeof unreleasedGap>[0]>) =>
  unreleasedGap({
    changed: ['packages/cache/src/bus.ts'],
    added: [],
    base: parseChangelog(EMPTY),
    head: parseChangelog(EMPTY),
    labels: [],
    ...over,
  });

describe('unreleasedGap', () => {
  test('shipped source with no new pending note is X_CHANGELOG_UNRELEASED_EMPTY', () => {
    const finding = input({});
    expect(finding?.code).toBe('X_CHANGELOG_UNRELEASED_EMPTY');
    expect(finding?.cause).toContain('packages/cache/src/bus.ts');
    expect(finding?.fix).toStartWith('git diff --name-only origin/main');
    expect(finding?.fix).toContain('write docs/changelog/unreleased/');
    // `feat/x.md` would be a folder there, which no release reads.
    expect(finding?.fix).toContain('each "/" as "-"');
  });

  test('a new line in unreleased.md answers it', () => {
    expect(input({ head: parseChangelog(WRITTEN) })).toBeUndefined();
  });

  test('a line the base already had is not this change writing one', () => {
    const written = parseChangelog(WRITTEN);
    expect(input({ base: written, head: written })?.code).toBe('X_CHANGELOG_UNRELEASED_EMPTY');
  });

  test('tests, a package README and docs owe no line', () => {
    expect(
      input({
        changed: [
          'packages/cache/src/bus.test.ts',
          'packages/cache/src/bus.live.test.ts',
          'packages/cache/src/bus-fixture.ts',
          'packages/cache/src/fixtures/bus.ts',
          'packages/cache/src/README.md',
          'packages/cache/README.md',
          'wiki/Caching.md',
          'docs/architecture/x.md',
          'scripts/flake-hunt.ts',
        ],
      }),
    ).toBeUndefined();
  });

  test('a release PR — it adds docs/changelog/<version>.md and empties unreleased.md — passes', () => {
    expect(
      input({
        changed: ['packages/cli/src/version.ts', 'docs/changelog/31.30.0.md', NOTES],
        added: ['docs/changelog/31.30.0.md'],
        base: parseChangelog(WRITTEN),
        head: parseChangelog(EMPTY),
      }),
    ).toBeUndefined();
  });

  test('the no-changelog label opts a refactor out', () => {
    expect(input({ labels: ['refactor', NO_CHANGELOG_LABEL] })).toBeUndefined();
  });

  test('no base to diff is refused, never read as owing nothing', () => {
    expect(input({ changed: undefined })?.cause).toContain('no origin/main');
  });
});

describe('the parts', () => {
  test('isShippedSource', () => {
    expect(isShippedSource('packages/core/src/a.ts')).toBe(true);
    expect(isShippedSource('packages/ui/src/button.tsx')).toBe(true);
    expect(isShippedSource('packages/core/src/a.test.ts')).toBe(false);
    expect(isShippedSource('packages/core/src/a-fixture.ts')).toBe(false);
    expect(isShippedSource('packages/core/src/fixture-reader.ts')).toBe(true);
    expect(isShippedSource('packages/core/package.json')).toBe(false);
    expect(isShippedSource('examples/dummy/packages/core/src/a.ts')).toBe(false);
  });

  test('addedUnreleasedEntries reads the pending notes only, and bullets only', () => {
    const released = `${EMPTY}\n## 31.29.0 - 2026-11-15\n\n- an old line\n`;
    const added = (head: string) =>
      addedUnreleasedEntries(parseChangelog(EMPTY), parseChangelog(head));
    expect(added(released)).toEqual([]);
    expect(added(WRITTEN)).toEqual([NOTE]);
  });

  test('eventLabels reads a pull_request payload and nothing else', () => {
    expect(eventLabels({ pull_request: { labels: [{ name: 'a' }, { name: 3 }, {}] } })).toEqual([
      'a',
    ]);
    expect(eventLabels({ push: {} })).toEqual([]);
    expect(eventLabels('nope')).toEqual([]);
  });

  test('a pull request in CI blocks; a local run does not', () => {
    expect(judgesPullRequest({ GITHUB_BASE_REF: 'main' })).toBe(true);
    expect(judgesPullRequest({ GITHUB_BASE_REF: '' })).toBe(false);
    expect(judgesPullRequest({})).toBe(false);
  });
});

// One owner for every repository: each is removed after the git that ran in it.
const trees = tempTrees();
afterAll(() => trees.dispose());

const git = async (cwd: string, ...args: string[]) => {
  const result = await run(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd,
    env: { ...Bun.env, ...TEMP_TREE_GIT_ENV },
  });
  if (!result.ok) expect.unreachable(`git ${args.join(' ')}: ${result.output}`);
};

/** A repository whose `origin/main` is its first commit: shipped source and an empty changelog. */
async function repo(): Promise<string> {
  const dir = trees.make('changelog-unreleased-');
  await git(dir, 'init', '-q', '-b', 'work');
  await Bun.write(`${dir}/${NOTES}`, EMPTY);
  await Bun.write(`${dir}/packages/cache/src/bus.ts`, 'export const a = 1;\n');
  await git(dir, 'add', '.');
  await git(dir, 'commit', '-q', '-m', 'base');
  await git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  return dir;
}

describe('unreleasedCheck, over a real repository', () => {
  test('an uncommitted source edit with no line is found, and blocks only on a pull request', async () => {
    const dir = await repo();
    await Bun.write(`${dir}/packages/cache/src/bus.ts`, 'export const a = 2;\n');
    const local = await unreleasedCheck(dir, {});
    expect(local.finding?.code).toBe('X_CHANGELOG_UNRELEASED_EMPTY');
    expect(local.blocking).toBe(false);
    expect((await unreleasedCheck(dir, { GITHUB_BASE_REF: 'main' })).blocking).toBe(true);
  });

  test('a committed source edit plus its line passes; an untracked new source file counts', async () => {
    const dir = await repo();
    await Bun.write(`${dir}/packages/cache/src/new.ts`, 'export const b = 1;\n');
    expect((await unreleasedCheck(dir, {})).finding?.cause).toContain('packages/cache/src/new.ts');
    await Bun.write(`${dir}/${NOTES}`, WRITTEN);
    await git(dir, 'add', '.');
    await git(dir, 'commit', '-q', '-m', 'work');
    expect((await unreleasedCheck(dir, {})).finding).toBeUndefined();
  });

  test('a note in a file of its own answers it, and somebody else’s does not', async () => {
    const dir = await repo();
    await Bun.write(`${dir}/${FOLDER}/theirs.md`, `### Fixed\n\n${NOTE}\n`);
    await git(dir, 'add', '.');
    await git(dir, 'commit', '-q', '-m', 'an earlier change');
    await git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    await Bun.write(`${dir}/packages/cache/src/bus.ts`, 'export const a = 3;\n');
    const code = async () => (await unreleasedCheck(dir, {})).finding?.code;
    expect(await code()).toBe('X_CHANGELOG_UNRELEASED_EMPTY');
    // Moved to another name, or its heading changed: still not a note of this change.
    await git(dir, 'mv', `${FOLDER}/theirs.md`, `${FOLDER}/moved.md`);
    expect(await code()).toBe('X_CHANGELOG_UNRELEASED_EMPTY');
    await Bun.write(`${dir}/${FOLDER}/moved.md`, `### Changed\n\n${NOTE}\n`);
    expect(await code()).toBe('X_CHANGELOG_UNRELEASED_EMPTY');
    await Bun.write(`${dir}/${FOLDER}/mine.md`, '### Fixed\n\n- mine.\n');
    expect(await code()).toBeUndefined();
  });

  // A branch from before the folder writes to the shared file, while others have files of their own.
  test('a line in the shared file still answers it beside somebody else’s own note', async () => {
    const dir = await repo();
    await Bun.write(`${dir}/${FOLDER}/theirs.md`, '### Added\n\n- theirs.\n');
    await git(dir, 'add', '.');
    await git(dir, 'commit', '-q', '-m', 'an earlier change');
    await git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    await Bun.write(`${dir}/packages/cache/src/bus.ts`, 'export const a = 3;\n');
    const env = { GITHUB_BASE_REF: 'main' };
    expect((await unreleasedCheck(dir, env)).finding?.code).toBe('X_CHANGELOG_UNRELEASED_EMPTY');
    await Bun.write(`${dir}/${NOTES}`, WRITTEN);
    expect((await unreleasedCheck(dir, env)).finding).toBeUndefined();
  });

  test('a line main already had does not answer for this change', async () => {
    const dir = await repo();
    await Bun.write(`${dir}/${NOTES}`, WRITTEN);
    await git(dir, 'add', '.');
    await git(dir, 'commit', '-q', '-m', 'an earlier change');
    await git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    await Bun.write(`${dir}/packages/cache/src/bus.ts`, 'export const a = 3;\n');
    expect((await unreleasedCheck(dir, {})).finding?.code).toBe('X_CHANGELOG_UNRELEASED_EMPTY');
  });

  // A union merge across a release puts shipped notes back in the file: they are not this change's.
  test('a note a release already shipped does not answer for this change', async () => {
    const dir = await repo();
    await Bun.write(`${dir}/packages/cache/src/bus.ts`, 'export const a = 4;\n');
    await Bun.write(`${dir}/docs/changelog/1.0.0.md`, `## 1.0.0 - 2026-11-10\n\n${NOTE}\n`);
    await git(dir, 'add', 'docs/changelog/1.0.0.md');
    await git(dir, 'commit', '-q', '-m', 'released');
    await git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    await Bun.write(`${dir}/${NOTES}`, WRITTEN);
    expect((await unreleasedCheck(dir, {})).finding?.code).toBe('X_CHANGELOG_UNRELEASED_EMPTY');
  });

  test('the label on the event payload opts out', async () => {
    const dir = await repo();
    await Bun.write(`${dir}/packages/cache/src/bus.ts`, 'export const a = 3;\n');
    const event = `${dir}/.event.json`;
    await Bun.write(
      event,
      JSON.stringify({ pull_request: { labels: [{ name: 'no-changelog' }] } }),
    );
    const env = { GITHUB_BASE_REF: 'main', GITHUB_EVENT_PATH: event };
    expect((await unreleasedCheck(dir, env)).finding).toBeUndefined();
  });

  test('no origin/main at all is refused', async () => {
    const dir = await repo();
    await git(dir, 'update-ref', '-d', 'refs/remotes/origin/main');
    expect((await unreleasedCheck(dir, {})).finding?.cause).toContain('no origin/main');
  });

  /**
   * A checkout whose `origin` remote has `main` but whose `origin/main` remote-tracking
   * ref was never fetched: a CI depth-1 checkout whose `fetch-base` step was skipped.
   */
  async function repoWithOrigin(): Promise<string> {
    const origin = trees.make('changelog-origin-');
    await git(origin, 'init', '-q', '-b', 'main');
    await Bun.write(`${origin}/${NOTES}`, EMPTY);
    await Bun.write(`${origin}/packages/cache/src/bus.ts`, 'export const a = 1;\n');
    await git(origin, 'add', '.');
    await git(origin, 'commit', '-q', '-m', 'origin base');
    await Bun.write(`${origin}/packages/cache/src/bus.ts`, 'export const a = 2;\n');
    await git(origin, 'add', '.');
    await git(origin, 'commit', '-q', '-m', 'origin tip');

    const dir = trees.make('changelog-unreleased-no-origin-');
    await git(dir, 'clone', '-q', '--depth=1', `file://${origin}`, '.');
    await git(dir, 'update-ref', '-d', 'refs/remotes/origin/main');
    return dir;
  }

  test('origin/main missing but fetchable: a clean checkout diffs against main instead of refusing', async () => {
    const dir = await repoWithOrigin();
    const commands: string[][] = [];
    const result = await unreleasedCheck(dir, {}, async (command, options) => {
      commands.push([...command]);
      return run(command, options);
    });
    expect(result.finding).toBeUndefined();
    expect(commands).toContainEqual([
      'git',
      'fetch',
      '--depth=1',
      '--no-tags',
      'origin',
      '+refs/heads/main:refs/remotes/origin/main',
    ]);
  });

  test('origin/main missing but fetchable: a shipped source change with no line still raises', async () => {
    const dir = await repoWithOrigin();
    await Bun.write(`${dir}/packages/cache/src/bus.ts`, 'export const a = 3;\n');
    await git(dir, 'add', '.');
    await git(dir, 'commit', '-q', '-m', 'shipped change');
    const result = await unreleasedCheck(dir, {});
    expect(result.finding?.code).toBe('X_CHANGELOG_UNRELEASED_EMPTY');
    expect(result.finding?.cause).toContain('packages/cache/src/bus.ts');
    expect(result.finding?.fix).toStartWith('git diff --name-only origin/main');
    expect(result.blocking).toBe(false);
  });
});
