// Which changelog entry declares a break, the diff the lock is judged by — each change classified —
// and the lock `--write` writes from it.

import { describe, expect, test } from 'bun:test';
import { parseChangelog } from './changelog-sections';
import { declaredBreak, diffApi, diffSince, nextLock, releasedView } from './public-api-breaks';
import type { ApiSymbol } from './public-api-compat';
import { symbolsOf } from './public-api-surface';

const changelog = (text: string) => [
  ...parseChangelog(text),
  ...parseChangelog('## 1.0.0 - 2026-11-13\n\n- **BREAKING —** (#1) `old` is gone.\n', 'x.md'),
];

describe('public-api-breaks · a declared break', () => {
  test('a BREAKING item under [Unreleased] naming the symbol, on its line or below it', () => {
    const log = changelog(
      '## [Unreleased]\n\n- **BREAKING —** (#1) the renderer\n  now takes `render(width: string)`.\n- other\n',
    );
    expect(declaredBreak(log, '2.0.0', 'render')).toBe(true);
  });

  test('a name only in a following, non-breaking item is not declared', () => {
    const log = changelog('## [Unreleased]\n\n- **BREAKING —** (#1) x\n- `render` got faster\n');
    expect(declaredBreak(log, '2.0.0', 'render')).toBe(false);
  });

  test('a `### BREAKING —` heading covers the items under it', () => {
    const log = changelog(
      '## [Unreleased]\n\n### BREAKING — (#2) renames\n\n- `render` → `paint`\n',
    );
    expect(declaredBreak(log, '2.0.0', 'render')).toBe(true);
  });

  test('a whole word only: `renderAll` does not declare `render`', () => {
    const log = changelog('## [Unreleased]\n\n- **BREAKING —** (#1) `renderAll` changed\n');
    expect(declaredBreak(log, '2.0.0', 'render')).toBe(false);
  });

  // A symbol name is matched as text: `$`, `.` and `\` mean themselves, never a pattern.
  test('a name is literal: every RegExp metacharacter in it, the backslash included', () => {
    const log = changelog('## [Unreleased]\n\n- **BREAKING —** (#1) `aXb` and `7` changed\n');
    expect(declaredBreak(log, '2.0.0', 'a.b')).toBe(false);
    expect(declaredBreak(log, '2.0.0', '\\d')).toBe(false);
    const named = changelog('## [Unreleased]\n\n- **BREAKING —** (#1) `$x`, `a.b`, `\\d`\n');
    for (const name of ['$x', 'a.b', '\\d']) expect(declaredBreak(named, '2.0.0', name)).toBe(true);
  });

  test("the current version's own section counts; an older one does not", () => {
    const log = changelog('## [Unreleased]\n\nNothing yet.\n');
    expect(declaredBreak(log, '1.0.0', 'old')).toBe(true);
    expect(declaredBreak(log, '1.0.1', 'old')).toBe(false);
  });
});

describe('public-api-breaks · the diff', () => {
  const one = (text: string): ApiSymbol =>
    symbolsOf({ x: text })['x'] ?? expect.unreachable('symbolsOf keeps every name');
  const x = {
    before: one('interface X { a : 1 ; }'),
    after: one('interface X { a : 1 ; b ? : 2 ; }'),
  };
  const w = {
    before: one('interface W { a : 1 ; }'),
    after: one('interface W { a : 1 ; b : 2 ; }'),
  };
  const [y, z] = [one('const y : 2'), one('const z : 3')];
  const lock = { '@a/b': { x: x.before, y, w: w.before } };
  const tree = { '@a/b': { x: x.after, w: w.after, z } };

  test('compatible, breaking, removed and added are each found, sorted, with why', () => {
    expect(diffApi(lock, tree)).toEqual({
      breaks: [
        { kind: 'changed', specifier: '@a/b', name: 'w', why: 'required member `b` was added' },
        { kind: 'removed', specifier: '@a/b', name: 'y', why: 'it is no longer exported' },
      ],
      compatible: [{ specifier: '@a/b', name: 'x', why: 'optional `b` added' }],
      added: [{ specifier: '@a/b', name: 'z' }],
    });
  });

  test('--write records compatible changes and keeps an undeclared break as the lock held it', () => {
    const { breaks } = diffApi(lock, tree);
    const next = nextLock(lock, tree, '1.1.0', breaks);
    expect(next.format).toBe(2);
    expect(next.version).toBe('1.1.0');
    expect(next.entries['@a/b']).toEqual({ x: x.after, w: w.before, y, z });
  });

  test('--write leaves no shapeless entry: a held one no tag shaped is marked unrecorded', () => {
    const bare = { '@a/b': { w: { hash: w.before.hash }, y: { hash: y.hash } } };
    const { breaks } = diffApi(bare, tree);
    const next = nextLock(bare, tree, '1.1.0', breaks);
    const shapeless = Object.values(next.entries).flatMap((names) =>
      Object.entries(names).filter(([, symbol]) => symbol.shape === undefined),
    );
    expect(shapeless).toEqual([]);
    expect(next.entries['@a/b']?.['w']).toEqual({
      hash: w.before.hash,
      shape: { kind: 'unrecorded' },
    });
  });
});

// The lock is judged as the release shipped it, never as the last `--write` left it: a symbol added
// and removed again before any release (`recentEventLoopLagMs`, sweep 101) broke nothing anyone
// compiled against, and neither does a compatible change that is reverted before it ships.
describe('public-api-breaks · between releases', () => {
  const one = (text: string): ApiSymbol =>
    symbolsOf({ x: text })['x'] ?? expect.unreachable('symbolsOf keeps every name');
  const shipped = one('interface X { a : 1 ; }');
  const grown = one('interface X { a : 1 ; b ? : 2 ; }');
  const lag = one('function lag ( ) : number');
  const released = { '@a/b': { x: shipped } };

  test('--write between releases records what each changed symbol was when it shipped', () => {
    const tree = { '@a/b': { x: grown, lag } };
    const next = nextLock(released, tree, '1.0.0', diffApi(released, tree).breaks, '1.0.0');
    expect(next.entries['@a/b']).toEqual({
      x: { ...grown, released: shipped },
      lag: { ...lag, released: null },
    });
  });

  test('an addition removed and a compatible change reverted before the release break nothing', () => {
    const written = nextLock(released, { '@a/b': { x: grown, lag } }, '1.0.0', [], '1.0.0');
    const view = releasedView(written.entries);
    expect(view).toEqual(released);
    const reverted = { '@a/b': { x: shipped } };
    expect(diffApi(view, reverted)).toEqual({ breaks: [], compatible: [], added: [] });
    const rewritten = nextLock(view, reverted, '1.0.0', [], '1.0.0');
    expect(rewritten.entries).toEqual(released);
  });

  // A declared break has not shipped: the release is still the baseline, its `BREAKING —` line is
  // what excuses it until the bump records the tree, and undoing it before then breaks nothing.
  test('a declared break is recorded with what shipped, so reverting it breaks nothing', () => {
    const required = one('interface X { a : 1 ; b : 2 ; }');
    const tree = { '@a/b': { x: required } };
    const next = nextLock(released, tree, '1.0.0', [], '1.0.0');
    expect(next.entries['@a/b']).toEqual({ x: { ...required, released: shipped } });
    const view = releasedView(next.entries);
    expect(view).toEqual(released);
    expect(diffApi(view, tree).breaks.map((change) => change.name)).toEqual(['x']);
    expect(diffApi(view, released)).toEqual({ breaks: [], compatible: [], added: [] });
  });

  // Release `X { a }`, a `--write` recorded `b?`, the tree swapped it for `c?`: compatible against
  // the release, a removal against the record — listed, so `--write` still has something to record.
  test('a compatible change whose record differs from the tree is listed', () => {
    const swapped = one('interface X { a : 1 ; c ? : 3 ; }');
    const recorded = { '@a/b': { x: grown } };
    expect(diffSince(released, recorded, { '@a/b': { x: swapped } }).compatible).toEqual([
      { specifier: '@a/b', name: 'x', why: 'optional `c` added' },
    ]);
    expect(diffSince(released, recorded, recorded).compatible).toEqual([]);
  });

  test('a release bump records the tree as it ships, with no release field left in it', () => {
    const written = nextLock(released, { '@a/b': { x: grown, lag } }, '1.0.0', [], '1.0.0');
    const bumped = nextLock(
      releasedView(written.entries),
      { '@a/b': { x: grown } },
      '1.1.0',
      [],
      '1.0.0',
    );
    expect(bumped.entries).toEqual({ '@a/b': { x: grown } });
  });
});

// `public-api-consumed.ts`: an interface only the framework builds may gain a REQUIRED member — no
// app has an object that lacks it. Anything else on it is still judged, and an unlisted one is not.
describe('public-api-breaks · a consumed-only interface', () => {
  const one = (text: string): ApiSymbol =>
    symbolsOf({ Table: text })['Table'] ?? expect.unreachable('symbolsOf keeps every name');
  const before = one('interface Table { a : 1 ; }');
  const grown = one('interface Table { a : 1 ; b : 2 ; }');
  const retyped = one('interface Table { a : 3 ; b : 2 ; }');

  test('listed, a required member added is compatible, and says why', () => {
    const lock = { '@ultimat3/entity': { Table: before } };
    expect(diffApi(lock, { '@ultimat3/entity': { Table: grown } })).toEqual({
      breaks: [],
      compatible: [
        {
          specifier: '@ultimat3/entity',
          name: 'Table',
          why: 'required `b` added to an interface only the framework builds',
        },
      ],
      added: [],
    });
  });

  test('listed, a member retyped is still a break', () => {
    const lock = { '@ultimat3/entity': { Table: before } };
    const { breaks } = diffApi(lock, { '@ultimat3/entity': { Table: retyped } });
    expect(breaks.map((one) => one.why)).toEqual(['member `a` changed its type']);
  });

  test('the same interface under an unlisted specifier is judged as any other', () => {
    const { breaks } = diffApi({ '@a/b': { Table: before } }, { '@a/b': { Table: grown } });
    expect(breaks.map((one) => one.why)).toEqual(['required member `b` was added']);
  });
});
