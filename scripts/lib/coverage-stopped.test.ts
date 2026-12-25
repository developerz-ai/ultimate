// A unit killed at its deadline leaves its whole output in `.x/verify-stopped/`, and its finding says
// where: the last lines alone rarely name the file that hung.

import { afterAll, expect, test } from 'bun:test';
import { join } from 'node:path'; // why: Bun exposes no path-join primitive.
import { tempTrees } from '@ultimat3/testing';
import { keptWords } from './coverage-stopped';

const trees = tempTrees();
afterAll(() => trees.dispose());

const stopped = (root: string, output: string) =>
  keptWords({
    root,
    name: 'cli#4/4',
    command: ['bun', 'test', '--coverage', './a.test.ts'],
    output,
    timeoutMs: 450_000,
  });

test('unit · a stopped unit`s output is kept whole and named, a cut unit`s part by its place', async () => {
  const root = trees.make('coverage-stopped-');
  const words = await stopped(root, '(pass) first\n(pass) last\n');
  const [, path = ''] = /^; everything it printed: (\S+)$/.exec(words) ?? [];
  expect(path).toMatch(/^\.x\/verify-stopped\/coverage-cli-4-4-[0-9a-f]{8}\.log$/);
  const kept = await Bun.file(join(root, path)).text();
  expect(kept).toStartWith('$ bun test --coverage ./a.test.ts   # stopped after 450000 ms\n');
  expect(kept).toContain('(pass) first\n(pass) last');
});

test('unit · a unit that printed nothing leaves no file and no words', async () => {
  expect(await stopped(trees.make('coverage-stopped-'), '')).toBe('');
});

test('unit · a disk that refuses is said, and changes no verdict', async () => {
  const root = trees.make('coverage-stopped-');
  await Bun.write(join(root, '.x/verify-stopped'), 'a file where the folder goes');
  expect(await stopped(root, '(pass) first\n')).toStartWith(
    '; what it printed could not be kept: ',
  );
});
