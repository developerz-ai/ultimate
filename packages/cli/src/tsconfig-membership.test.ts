// tsc's root-file rule, as the preflight asks it of the CURRENT config: `files`, then `include`
// (a bare directory is its whole tree) minus `exclude` (by default the package and output dirs).

import { describe, expect, test } from 'bun:test';
import { isMember } from './tsconfig-membership';

const none = { files: undefined, include: undefined, exclude: undefined };

describe('unit · isMember', () => {
  test('no lists: everything under the project but the package and output dirs', () => {
    const at = (source: string): boolean => isMember(source, none, { outDir: '/p/dist' }, '/p');
    expect(at('/p/src/deep/a.ts')).toBe(true);
    expect(at('/p/node_modules/x/a.ts')).toBe(false);
    expect(at('/p/dist/a.ts')).toBe(false);
    expect(at('/q/a.ts')).toBe(false);
  });

  test('a bare include is a directory tree; an explicit exclude replaces the defaults', () => {
    const lists = { files: undefined, include: ['/p/src'], exclude: ['/p/src/**/*.test.ts'] };
    const at = (source: string): boolean => isMember(source, lists, { outDir: '/p/src/gen' }, '/p');
    expect(at('/p/src/deep/a.ts')).toBe(true);
    expect(at('/p/src/deep/a.test.ts')).toBe(false);
    expect(at('/p/lib/a.ts')).toBe(false);
    // A wildcard never reaches a dot-named directory or file, as tsc's `--showConfig` lists it.
    expect(at('/p/src/.hidden/c.ts')).toBe(false);
    expect(at('/p/src/gen/a.ts')).toBe(true);
  });

  test('files alone admit only themselves; an excluded file stays out of include', () => {
    expect(isMember('/p/a.ts', { ...none, files: ['/p/a.ts'] }, {}, '/p')).toBe(true);
    expect(isMember('/p/b.ts', { ...none, files: ['/p/a.ts'] }, {}, '/p')).toBe(false);
    const excluded = { files: undefined, include: ['/p/src'], exclude: ['/p/src/old.ts'] };
    expect(isMember('/p/src/old.ts', excluded, {}, '/p')).toBe(false);
    expect(isMember('/p/src/new.ts', excluded, {}, '/p')).toBe(true);
  });
});
