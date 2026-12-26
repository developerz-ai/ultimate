// A refusal hands back a command, and somebody pastes it. It may do less than the line that was
// refused and never more: `--check --write --json=false` came back without its `--check`, and wrote.

import { describe, expect, test } from 'bun:test';
import type { Typed } from './script-typed';
import { asSwitch, keepOne, renamed, spelled, typedOf } from './script-typed';

const line = (text: string): readonly string[] => text.split(' ').filter((word) => word !== '');
const again = (typed: readonly Typed[] | undefined): string | undefined =>
  typed === undefined ? undefined : spelled(typed).join(' ');

describe('unit · a line is read once, and spelled so that it reads the same', () => {
  test('words, bare flags, and a value after a space or an equals sign', () => {
    expect(typedOf(line('a --write --base HEAD --only=x=y b --json'))).toEqual([
      { word: 'a' },
      { name: 'write', value: true, glued: false },
      { name: 'base', value: 'HEAD', glued: false },
      { name: 'only', value: 'x=y', glued: true },
      { word: 'b' },
      { name: 'json', value: true, glued: false },
    ]);
  });

  test('words come first, so no bare flag takes one for its value', () => {
    expect(again([{ name: 'write', value: true, glued: false }, { word: 'a' }])).toBe('a --write');
  });
});

describe('unit · a switch that was given a value', () => {
  const fixed = (text: string, name: string) => again(asSwitch(typedOf(line(text)), name));

  test('ON is the bare switch, OFF is none, and every other word of the line stays', () => {
    expect(fixed('--bump minor --dry-run=true', 'dry-run')).toBe('--bump minor --dry-run');
    expect(fixed('--check --write=false src', 'write')).toBe('src --check');
    // The value of the last `--json` was looked for behind the first, and `--check` was cut for it.
    expect(fixed('--json --check --write --json=true', 'json')).toBe('--check --write --json');
  });

  test('a word it swallowed is a word of the line again, in its place', () => {
    expect(fixed('--json merge x.json', 'json')).toBe('merge x.json --json');
  });

  test('told both, or glued to a word that is neither, no command is the one that was meant', () => {
    expect(fixed('--json --check --write --json=false', 'json')).toBeUndefined();
    expect(fixed('--dry-run --write --dry-run=no', 'dry-run')).toBeUndefined();
    // One file was asked for: the bare switch writes them all.
    expect(fixed('--write=src/a.ts', 'write')).toBeUndefined();
  });
});

describe('unit · one flag given several values', () => {
  const fixed = (text: string, name: string, takesValue: boolean) =>
    again(keepOne(typedOf(line(text)), name, takesValue));

  test('the last value stays where it was, and nothing else moves', () => {
    expect(fixed('--base a --write --base=b --base a --json', 'base', true)).toBe(
      '--write --base a --json',
    );
    expect(fixed('--base --base HEAD', 'base', true)).toBe('--base HEAD');
    expect(fixed('--base HEAD --base', 'base', true)).toBe('--base HEAD');
    expect(fixed('--only a --only b', 'only', false)).toBe('--only b');
  });

  test('bare once and valued once says two things of a flag that may be either', () => {
    expect(fixed('--explain --explain=no', 'explain', false)).toBeUndefined();
    expect(fixed('--explain=no --explain', 'explain', false)).toBeUndefined();
    expect(fixed('--write=no --write=yes', 'write', false)).toBeUndefined();
  });
});

test('unit · a renamed flag keeps its value and its place', () => {
  const typed = typedOf(line('--bsae HEAD --json --bsae=x'));
  expect(spelled(renamed(typed, 'bsae', 'base')).join(' ')).toBe('--base HEAD --json --base=x');
});

test('unit · whatever was typed, the command handed back asks for nothing that was not', () => {
  const words = [
    'src',
    '--check',
    '--write',
    '--write=no',
    '--write=yes',
    '--json',
    '--json=false',
  ];
  const flagsOf = (typed: readonly Typed[]) => typed.flatMap((one) => ('name' in one ? [one] : []));
  let commands = 0;
  const judge = (argv: readonly string[]): void => {
    const typed = typedOf(argv);
    for (const name of ['json', 'write', 'check'])
      for (const fix of [asSwitch(typed, name), keepOne(typed, name, false)]) {
        if (fix === undefined) continue;
        commands += 1;
        const read = typedOf(spelled(fix));
        const others = (all: readonly Typed[]) => flagsOf(all).filter((one) => one.name !== name);
        // Read back, every other flag says what it said, `--check` and `--dry-run` with the rest.
        expect(others(read), argv.join(' ')).toEqual(others(typed));
        // And this one is on only where nobody said off, and gone only where nobody said on: a
        // `--dry-run` left out is more than was asked, as a `--write` put in is.
        const times = (all: readonly Typed[]) =>
          flagsOf(all)
            .filter((one) => one.name === name)
            .map((one) => String(one.value));
        const left = times(read);
        const refuted = left.length === 0 ? /^(?:true|yes)$/ : /^(?:no|false)$/;
        if (left.length === 0 || left.includes('true'))
          expect(
            times(typed).filter((value) => refuted.test(value)),
            argv.join(' '),
          ).toEqual([]);
      }
  };
  const all = (prefix: readonly string[], left: number): void => {
    judge(prefix);
    if (left > 0) for (const word of words) all([...prefix, word], left - 1);
  };
  all([], 4);
  expect(commands).toBeGreaterThan(5_000);
});
