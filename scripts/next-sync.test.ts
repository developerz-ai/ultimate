// `scripts/next-sync.ts`, run against a throwaway origin: what it merges alone (a clean week, version
// stamps, bun.lock, a major already squashed into main), where it stops for a person, how a re-run
// continues, and every refusal.

import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
// why: Bun ships no path joiner.
import { join } from 'node:path';
import { tempTrees } from '../packages/testing/src/temp-tree';
import type { ScriptResult } from './lib/log';
import { REPO_SCAN_TIMEOUT_MS, type RunResult } from './lib/run';
import { nextSync, SYNC_BRANCH, type SyncData } from './next-sync';
import { type Files, type SyncRepos, syncRepos } from './next-sync-fixture';
import { restamped } from './next-sync-resolve';
import { majorReleases } from './next-sync-shipped';

setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

const trees = tempTrees();
afterAll(() => trees.dispose());
const repos = async (files: Files): Promise<SyncRepos> =>
  syncRepos(await trees.make('next-sync-'), files);

const dataOf = (result: ScriptResult): SyncData => {
  if (result.data === undefined) return expect.unreachable(JSON.stringify(result.findings));
  return result.data as SyncData;
};
const read = (at: SyncRepos, path: string): Promise<string> => Bun.file(join(at.work, path)).text();

/** An app manifest and the workspace it pins; `floor` is the one fact that is no version stamp. */
const app = (version: string, floor: string): string =>
  `${JSON.stringify({ name: 'app', version: '0.0.0', devDependencies: { '@types/bun': floor, '@ultimat3/scraping': version, '@ultimat3/testing': version } }, null, 2)}\n`;
const own = (version: string): string =>
  `${JSON.stringify({ name: '@ultimat3/core', version, license: 'MIT' }, null, 2)}\n`;

/** `bun` answered here, so no test resolves a package; everything else really runs. */
const withBun = (
  at: SyncRepos,
  bun: (command: readonly string[]) => Promise<boolean>,
): { exec: SyncRepos['exec']; ran: string[] } => {
  const ran: string[] = [];
  const exec = async (command: readonly string[]): Promise<RunResult> => {
    if (command[0] !== 'bun') return at.exec(command);
    ran.push(command.join(' '));
    const ok = await bun(command);
    const output = ok ? '' : 'error: lockfile had changes';
    return { command, code: ok ? 0 : 1, ok, output, durationMs: 0, timedOut: false };
  };
  return { exec, ran };
};

describe('unit · next-sync · what needs no person', () => {
  test('a next that already holds main is current, and nothing is merged', async () => {
    const at = await repos({ 'a.txt': 'one\n' });
    await at.push('next', 'a break', { 'b.txt': 'break\n' });
    const result = await nextSync(at.work, at.exec);
    expect(result.ok).toBe(true);
    expect(dataOf(result).state).toBe('current');
    expect(dataOf(result).tip).toBe(await at.g(at.origin, 'rev-parse', 'refs/heads/next'));
  });

  test('a clean week is one merge commit on its own branch, holding both sides, unpushed', async () => {
    const at = await repos({ 'a.txt': 'one\n' });
    const next = await at.push('next', 'a break', { 'b.txt': 'break\n' });
    const main = await at.push('main', 'a fix', { 'a.txt': 'fixed\n' });
    const data = dataOf(await nextSync(at.work, at.exec));
    expect(data.state).toBe('merged');
    expect(await at.g(at.work, 'branch', '--show-current')).toBe(SYNC_BRANCH);
    expect(await at.g(at.work, 'log', '-1', '--format=%P', data.tip)).toBe(`${next} ${main}`);
    expect(await read(at, 'a.txt')).toBe('fixed\n');
    expect(await read(at, 'b.txt')).toBe('break\n');
    expect(await at.g(at.origin, 'rev-parse', 'refs/heads/next')).toBe(next);
  });

  test("a package.json takes main's stamps and keeps next's own edit beside them", async () => {
    // next-sync run 50612975968: `@types/bun` moved on next, the pins on the two lines below on main.
    const at = await repos({
      'app/package.json': app('1.0.0', '1.4.4'),
      'core/package.json': own('1.0.0'),
    });
    await at.push('next', 'the floor', { 'app/package.json': app('1.0.0', '1.5.0') });
    await at.push('main', 'release', {
      'app/package.json': app('1.0.1', '1.4.4'),
      'core/package.json': own('1.0.1'),
    });
    const data = dataOf(await nextSync(at.work, at.exec));
    expect(data).toMatchObject({ state: 'merged', resolved: ['app/package.json'], files: [] });
    expect(await read(at, 'app/package.json')).toBe(app('1.0.1', '1.5.0'));
    expect(await read(at, 'core/package.json')).toBe(own('1.0.1'));
    expect(await at.g(at.work, 'status', '--porcelain')).toBe('');
  });

  test("a conflicted bun.lock starts from main's, is regenerated, then read back frozen", async () => {
    const at = await repos({ 'bun.lock': 'base\n' });
    await at.push('next', 'a dep', { 'bun.lock': 'next\n' });
    await at.push('main', 'a bump', { 'bun.lock': 'main\n' });
    const { exec, ran } = withBun(at, async (command) => {
      const lock = Bun.file(join(at.work, 'bun.lock'));
      if (command.join(' ') === 'bun install --lockfile-only') {
        await Bun.write(lock, `${await lock.text()}regenerated\n`);
      }
      return true;
    });
    const data = dataOf(await nextSync(at.work, exec));
    expect(data).toMatchObject({ state: 'merged', resolved: ['bun.lock'] });
    expect(ran).toEqual([
      'bun install --lockfile-only',
      'bun run scripts/lockfile-pins.ts --write',
      'bun install --lockfile-only --frozen-lockfile',
    ]);
    expect(await at.g(at.work, 'show', 'HEAD:bun.lock')).toBe('main\nregenerated');
  });

  test('a major squashed into main is joined first: no conflict, and later breaks survive', async () => {
    const at = await repos({ 'a.txt': 'one\n', 'b.txt': 'one\n' });
    const cut = await at.push('next', 'the break', { 'a.txt': 'next\n' });
    // The release PR carried next's commits plus its own; main holds one squash of it all.
    await at.g(at.work, 'push', '--quiet', 'origin', `${cut}:refs/heads/chore`);
    const head = await at.push('chore', 'the bump', { 'a.txt': 'next, reviewed\n' });
    await at.g(at.work, 'push', '--quiet', 'origin', `${head}:refs/pull/5/head`);
    await at.push('main', 'chore: release 2.0.0 (#5)', { 'a.txt': 'next, reviewed\n' });
    await at.push('main', 'a fix', { 'a.txt': 'next, reviewed, fixed\n' });
    await at.push('next', 'the next break', { 'b.txt': 'parked\n' });
    const data = dataOf(await nextSync(at.work, at.exec));
    expect(data).toMatchObject({ state: 'merged', files: [] });
    expect(data.shipped).toMatchObject({ version: '2.0.0', pr: '5', tip: cut });
    expect(await read(at, 'a.txt')).toBe('next, reviewed, fixed\n');
    expect(await read(at, 'b.txt')).toBe('parked\n');
  });

  test('a major cut from main carried nothing of next, so it is no base to join', async () => {
    const at = await repos({ 'a.txt': 'one\n' });
    const base = await at.g(at.origin, 'rev-parse', 'refs/heads/main');
    await at.g(at.work, 'push', '--quiet', 'origin', `${base}:refs/pull/5/head`);
    await at.push('next', 'a break', { 'a.txt': 'next\n' });
    await at.push('main', 'chore: release 2.0.0 (#5)', { 'a.txt': 'main\n' });
    const data = dataOf(await nextSync(at.work, at.exec));
    expect(data.shipped).toBeUndefined();
    expect(data).toMatchObject({ state: 'blocked', files: ['a.txt'] });
  });
});

describe('unit · next-sync · where it stops for a person', () => {
  test('a source conflict is named, stamps beside it are resolved, and a re-run finishes', async () => {
    const at = await repos({ 'a.txt': 'one\n', 'package.json': app('1.0.0', '1.4.4') });
    await at.push('next', 'a break', { 'a.txt': 'next\n', 'package.json': app('1.0.0', '1.5.0') });
    await at.push('main', 'a fix', { 'a.txt': 'main\n', 'package.json': app('1.0.1', '1.4.4') });
    const result = await nextSync(at.work, at.exec);
    expect(result.ok).toBe(false);
    expect(dataOf(result)).toMatchObject({
      state: 'blocked',
      resolved: ['package.json'],
      files: ['a.txt'],
    });
    expect(result.findings?.[0]).toMatchObject({ code: 'X_NEXT_SYNC_BLOCKED', at: 'a.txt' });
    expect(result.findings?.[0]?.fix).toContain('git add a.txt && bun run scripts/next-sync.ts');

    await Bun.write(join(at.work, 'a.txt'), 'both\n');
    await at.g(at.work, 'add', 'a.txt');
    const done = dataOf(await nextSync(at.work, at.exec));
    expect(done.state).toBe('merged');
    expect(await read(at, 'a.txt')).toBe('both\n');
    await at.g(at.work, 'merge-base', '--is-ancestor', 'origin/main', 'HEAD');
    // Run once more, it keeps the merge it made rather than starting over.
    expect(dataOf(await nextSync(at.work, at.exec)).tip).toBe(done.tip);
  });

  test('a manifest whose own fact moved on both sides is left as git wrote it, its lock too', async () => {
    const at = await repos({ 'bun.lock': 'base\n', 'package.json': app('1.0.0', '1.4.4') });
    await at.push('next', 'the floor', {
      'bun.lock': 'next\n',
      'package.json': app('1.0.0', '1.5.0'),
    });
    await at.push('main', 'a bump', {
      'bun.lock': 'main\n',
      'package.json': app('1.0.1', '1.4.9'),
    });
    const { exec, ran } = withBun(at, async () => true);
    const data = dataOf(await nextSync(at.work, exec));
    expect(data).toMatchObject({
      state: 'blocked',
      resolved: [],
      files: ['package.json', 'bun.lock'],
    });
    expect(ran).toEqual([]);
    expect(await read(at, 'package.json')).toContain('<<<<<<<');
    // The sides it merged were temporary files at the root.
    expect(await at.g(at.work, 'ls-files', '--others')).toBe('');
  });

  test('a manifest deleted on one side is a person’s', async () => {
    const at = await repos({ 'a.txt': 'one\n', 'x/package.json': app('1.0.0', '1.4.4') });
    await at.push('next', 'the package goes', { 'x/package.json': '' });
    await at.push('main', 'release', { 'x/package.json': app('1.0.1', '1.4.4') });
    expect(dataOf(await nextSync(at.work, at.exec)).files).toEqual(['x/package.json']);
  });
});

describe('unit · next-sync · refusals', () => {
  test('a lock that does not read back frozen is refused, and nothing is committed', async () => {
    const at = await repos({ 'bun.lock': 'base\n' });
    const next = await at.push('next', 'a dep', { 'bun.lock': 'next\n' });
    await at.push('main', 'a bump', { 'bun.lock': 'main\n' });
    const { exec } = withBun(at, async (command) => !command.includes('--frozen-lockfile'));
    const result = await nextSync(at.work, exec);
    expect(result.ok).toBe(false);
    expect(result.data).toBeUndefined();
    expect(result.findings?.[0]?.cause).toContain('error: lockfile had changes');
    expect(await at.g(at.work, 'rev-parse', 'HEAD')).toBe(next);
  });

  test('uncommitted work is refused before any branch moves', async () => {
    const at = await repos({ 'a.txt': 'one\n' });
    await at.push('main', 'a fix', { 'a.txt': 'main\n' });
    await Bun.write(join(at.work, 'mine.txt'), 'mine\n');
    const result = await nextSync(at.work, at.exec);
    expect(result.findings?.[0]?.cause).toContain('uncommitted changes');
    expect(await at.g(at.work, 'branch', '--show-current')).toBe('main');
  });

  test('a merge somebody else began is not committed as this one, on any branch', async () => {
    const at = await repos({ 'a.txt': 'one\n' });
    await at.push('next', 'a break', { 'b.txt': 'break\n' });
    const begin = async (): Promise<string> => {
      await at.g(at.work, 'merge', '--quiet', '--no-ff', '--no-commit', 'feature');
      return at.g(at.work, 'rev-parse', 'HEAD');
    };
    await at.g(at.work, 'switch', '--quiet', '-c', 'feature');
    await Bun.write(join(at.work, 'mine.txt'), 'mine\n');
    await at.g(at.work, 'add', '-A');
    await at.g(at.work, 'commit', '--quiet', '-m', 'mine');
    for (const branch of [['main'], ['-C', SYNC_BRANCH, 'origin/next']]) {
      await at.g(at.work, 'switch', '--quiet', ...branch);
      const head = await begin();
      const result = await nextSync(at.work, at.exec);
      expect(result.data).toBeUndefined();
      expect(result.findings?.[0]?.cause).toContain('a merge this script did not begin');
      expect(await at.g(at.work, 'rev-parse', 'HEAD')).toBe(head);
      await at.g(at.work, 'merge', '--abort');
    }
  });

  test('a shipped major whose join conflicts is finished by the re-run, as main is', async () => {
    const at = await repos({ 'a.txt': 'one\n' });
    const cut = await at.push('next', 'the break', { 'a.txt': 'next\n' });
    await at.g(at.work, 'push', '--quiet', 'origin', `${cut}:refs/pull/5/head`);
    await at.push('main', 'chore: release 2.0.0 (#5)', { 'a.txt': 'next, reviewed\n' });
    await at.push('next', 'the next break', { 'a.txt': 'next, parked\n' });
    expect(dataOf(await nextSync(at.work, at.exec))).toMatchObject({
      state: 'blocked',
      files: ['a.txt'],
    });
    await Bun.write(join(at.work, 'a.txt'), 'both\n');
    await at.g(at.work, 'add', 'a.txt');
    expect(dataOf(await nextSync(at.work, at.exec)).state).toBe('merged');
    expect(await read(at, 'a.txt')).toBe('both\n');
  });

  test('an origin with no next names the command that creates it', async () => {
    const at = await repos({ 'a.txt': 'one\n' });
    await at.g(at.origin, 'update-ref', '-d', 'refs/heads/next');
    const result = await nextSync(at.work, at.exec);
    expect(result.findings?.[0]?.fix).toBe('git push origin origin/main:refs/heads/next');
  });
});

describe('unit · next-sync · the pure rules', () => {
  test('restamped moves the own version and exact pins only, never a range', () => {
    const main = '{ "version": "2.0.0", "@ultimat3/core": "2.0.0" }';
    expect(restamped('{ "version": "1.0.0", "@ultimat3/i18n": "1.0.0" }', main)).toBe(
      '{ "version": "2.0.0", "@ultimat3/i18n": "2.0.0" }',
    );
    expect(restamped('{ "@ultimat3/core": "^1.0.0" }', main)).toBe(
      '{ "@ultimat3/core": "^1.0.0" }',
    );
    expect(restamped('{ "a": "1.0.0" }', '{ "b": "2.0.0" }')).toBe('{ "a": "1.0.0" }');
  });

  test('majorReleases reads a squashed X.0.0 release PR, and nothing that only looks like one', () => {
    const line = (sha: string, subject: string): string => `${sha}\x1f${subject}`;
    const log = [
      line('a', 'chore: release 3.0.0 (#12)'),
      line('b', 'chore: release 2.1.0 (#11)'),
      line('c', 'docs: chore: release 2.0.0 (#10)'),
      line('d', 'chore: release 2.0.0'),
      line('e', 'chore: release 2.0.0 (#9)'),
    ].join('\n');
    expect(majorReleases(log)).toEqual([
      { commit: 'a', version: '3.0.0', pr: '12' },
      { commit: 'e', version: '2.0.0', pr: '9' },
    ]);
  });
});
