// The guard-refresh rule's git half, over a recorded git: which tags bound the ranges (a bump
// PR's untagged newest section and a release never tagged skipped, a tagless origin refused), a
// tag fetched only when origin holds it and never at depth in a full clone, and an unanswerable
// tag reported rather than read as clean.

import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { SHIPPED_GUARD_NAMES } from '../../packages/cli/src/guards-shipped-names';
import { parseChangelog } from './changelog-sections';
import type { GitRunner } from './git-fetch';
import { guardRefreshFindings, releaseBounds, treeImporters } from './guard-refresh-git';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './run';

setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

const CHANGELOG = parseChangelog(
  '# Unreleased\n\nx\n\n## 31.4.2 - 2026-11-12\n\nx\n\n## 31.4.1 - 2026-11-11\n\nx\n\n## 31.4.0 - 2026-11-10\n\nx\n',
);

const T = 'packages/cli/src/templates';

/** A git whose local tags, shallowness and diffs are given; every call is recorded. */
function fakeGit(state: {
  tags: Set<string>;
  shallow?: boolean;
  diffs?: Record<string, string>;
  /** `git show <ref>:<path>`, keyed `<ref>:<path>`; absent answers as a failed show. */
  shows?: Record<string, string>;
}): {
  readonly runner: GitRunner;
  readonly calls: string[][];
} {
  const calls: string[][] = [];
  const runner: GitRunner = async (command) => {
    calls.push([...command]);
    const args = command.slice(1);
    const answer = (ok: boolean, output = '') => ({
      command,
      ok,
      code: ok ? 0 : 1,
      output,
      durationMs: 0,
      timedOut: false,
    });
    if (args[0] === 'rev-parse' && args[1] === '--is-shallow-repository') {
      return answer(true, state.shallow === true ? 'true' : 'false');
    }
    if (args[0] === 'rev-parse') {
      const tag = /refs\/tags\/([^^]+)/.exec(args.at(-1) ?? '')?.[1] ?? '';
      return answer(state.tags.has(tag));
    }
    if (args[0] === 'fetch') {
      const tag = /refs\/tags\/([^:]+):/.exec(args.at(-1) ?? '')?.[1];
      if (tag !== undefined) state.tags.add(tag);
      return answer(true);
    }
    if (args[0] === 'show') {
      const shown = state.shows?.[args[1] ?? ''];
      return answer(shown !== undefined, shown ?? '');
    }
    if (args[0] === 'diff') {
      const refs = args.slice(3, args.indexOf('--')).join(' ');
      return answer(true, state.diffs?.[refs] ?? '');
    }
    return answer(false);
  };
  return { runner, calls };
}

describe('releaseBounds', () => {
  test('a bump PR`s newest section is untagged on origin: the one below it is the latest', async () => {
    const { runner } = fakeGit({ tags: new Set(['v31.4.1', 'v31.4.0']) });
    const probe = async (tag: string) => tag !== 'v31.4.2';
    expect(await releaseBounds('/r', CHANGELOG, runner, probe)).toEqual({
      latest: '31.4.1',
      previous: '31.4.0',
    });
  });

  test('a tag origin holds and this clone lacks is fetched — never at depth into a full clone', async () => {
    const { runner, calls } = fakeGit({ tags: new Set(['v31.4.1']) });
    const bounds = await releaseBounds('/r', CHANGELOG, runner, async (tag) => tag !== 'v31.4.2');
    expect(bounds).toEqual({ latest: '31.4.1', previous: '31.4.0' });
    const fetches = calls.filter((call) => call[1] === 'fetch');
    expect(fetches.map((call) => call.at(-1))).toEqual(['+refs/tags/v31.4.0:refs/tags/v31.4.0']);
    expect(fetches.flat()).not.toContain('--depth=1');
  });

  test('in a shallow clone the fetch is depth 1', async () => {
    const { runner, calls } = fakeGit({ tags: new Set(['v31.4.1']), shallow: true });
    await releaseBounds('/r', CHANGELOG, runner, async (tag) => tag !== 'v31.4.2');
    expect(calls.find((call) => call[1] === 'fetch')).toContain('--depth=1');
  });

  test('a remote that cannot answer is X_RELEASE_TAG_UNREACHABLE, never a clean read', async () => {
    const { runner } = fakeGit({ tags: new Set() });
    const bounds = await releaseBounds('/r', CHANGELOG, runner, async () => undefined);
    expect('finding' in bounds && bounds.finding.code).toBe('X_RELEASE_TAG_UNREACHABLE');
    expect('finding' in bounds && bounds.finding.fix).toStartWith('git fetch --no-tags origin ');
  });
});

// 31.22.2 was stamped and never tagged (its CI was red); 31.22.3 shipped everything in it. The
// sections around an untagged release, newest first.
const SKIPPED = parseChangelog(
  '# Unreleased\n\nx\n\n## 31.4.4 - 2026-11-14\n\nx\n\n## 31.4.3 - 2026-11-14\n\nx\n\n## 31.4.2 - 2026-11-13\n\nx\n\n## 31.4.1 - 2026-11-12\n\nx\n\n## 31.4.0 - 2026-11-11\n\nx\n',
);

describe('releaseBounds, around a release never tagged', () => {
  test('an untagged section below the one being cut: the next older tag is the latest', async () => {
    const { runner } = fakeGit({ tags: new Set(['v31.4.2', 'v31.4.1', 'v31.4.0']) });
    const probe = async (tag: string) => tag !== 'v31.4.4' && tag !== 'v31.4.3';
    expect(await releaseBounds('/r', SKIPPED, runner, probe)).toEqual({
      latest: '31.4.2',
      previous: '31.4.1',
    });
  });

  test('an untagged section below the latest tag: the previous bound is the next older tag', async () => {
    const { runner } = fakeGit({ tags: new Set(['v31.4.3', 'v31.4.1']) });
    const probe = async (tag: string) => tag === 'v31.4.3' || tag === 'v31.4.1';
    expect(await releaseBounds('/r', SKIPPED, runner, probe)).toEqual({
      latest: '31.4.3',
      previous: '31.4.1',
    });
  });

  test('a clone and an origin holding no release tag at all still refuse', async () => {
    const { runner } = fakeGit({ tags: new Set() });
    const asked: string[] = [];
    const probe = async (tag: string) => {
      asked.push(tag);
      return false;
    };
    const bounds = await releaseBounds('/r', SKIPPED, runner, probe);
    expect('finding' in bounds && bounds.finding.code).toBe('X_RELEASE_TAG_UNREACHABLE');
    // Bounded: a tagless origin is not asked for every version the changelog has ever named.
    expect(asked).toEqual(['v31.4.4', 'v31.4.3', 'v31.4.2']);
  });

  test('a latest tag with no tagged release within reach below it refuses, never one range', async () => {
    const { runner } = fakeGit({ tags: new Set(['v31.4.4']) });
    const bounds = await releaseBounds('/r', SKIPPED, runner, async (tag) => tag === 'v31.4.4');
    expect('finding' in bounds && bounds.finding.code).toBe('X_RELEASE_TAG_UNREACHABLE');
  });

  test('a tag origin cannot answer for, met while walking past an untagged one, still refuses', async () => {
    const { runner } = fakeGit({ tags: new Set(['v31.4.1', 'v31.4.0']) });
    const probe = async (tag: string) =>
      tag === 'v31.4.2' ? undefined : tag !== 'v31.4.4' && tag !== 'v31.4.3';
    const bounds = await releaseBounds('/r', SKIPPED, runner, probe);
    expect('finding' in bounds && bounds.finding.cause).toStartWith('v31.4.2 bounds');
  });
});

describe('guardRefreshFindings', () => {
  const diffs = {
    'v31.4.0 v31.4.1': `${T}/guard-bare-error.ts\n${T}/guard-local-binding.ts\n${T}/guard-bare-error.test.ts\n`,
    'v31.4.1': `${T}/guard-raw-motion.ts\n`,
  };
  const options = (runner: GitRunner) => ({
    runner,
    probe: async (tag: string) => tag !== 'v31.4.2',
    shipped: ['bare-error', 'raw-fetch', 'raw-motion'],
    importers: async (stem: string) => (stem === 'local-binding' ? ['raw-fetch'] : []),
  });

  test('templates changed in the release and since it, with no row: one finding per range', async () => {
    const { runner } = fakeGit({ tags: new Set(['v31.4.0', 'v31.4.1']), diffs });
    const findings = await guardRefreshFindings('/r', CHANGELOG, '# Upgrading\n', options(runner));
    expect(findings.map((finding) => finding.code)).toEqual([
      'X_DOC_GUARD_REFRESH_UNSTATED',
      'X_DOC_GUARD_REFRESH_UNSTATED',
    ]);
    expect(findings[0]?.cause).toContain('31.4.0 → 31.4.1: bare-error, raw-fetch');
    expect(findings[1]?.cause).toContain('31.4.1 → unreleased: raw-motion');
  });

  test('with the rows: green', async () => {
    const { runner } = fakeGit({ tags: new Set(['v31.4.0', 'v31.4.1']), diffs });
    const page = [
      '| **31.4.1** changed `bare-error`, `raw-fetch` | `x g guard <name> --force` |',
      '| **31.4.2** changes `raw-motion` | `x g guard raw-motion --force` |',
    ].join('\n');
    expect(await guardRefreshFindings('/r', CHANGELOG, page, options(runner))).toEqual([]);
  });

  // A header sweep rewrapped the leading comment of five generator sources (sweep 8b-2) and the
  // rule demanded upgrade rows for guards whose generated text had not moved a byte.
  test('a change confined to the leading comment block is no guard change; a body change is', async () => {
    const at = (header: string, body: string) =>
      `${header}\n\nimport { guardCode } from './guard';\n${body}\n`;
    const shows = {
      [`v31.4.0:${T}/guard-bare-error.ts`]: at('// old wrap\n// of the header', 'const a = 1;'),
      [`v31.4.1:${T}/guard-bare-error.ts`]: `${at('// new wrap of\n//\n// the header', 'const a = 1;').trimEnd()}`,
      [`v31.4.0:${T}/guard-raw-fetch.ts`]: at('// header', 'const b = 1;'),
      [`v31.4.1:${T}/guard-raw-fetch.ts`]: at('// header', 'const b = 2;'),
    };
    const { runner } = fakeGit({
      tags: new Set(['v31.4.0', 'v31.4.1']),
      diffs: { 'v31.4.0 v31.4.1': `${T}/guard-bare-error.ts\n${T}/guard-raw-fetch.ts\n` },
      shows,
    });
    const findings = await guardRefreshFindings('/r', CHANGELOG, '# Upgrading\n', options(runner));
    expect(findings.map((finding) => finding.cause)).toEqual([
      expect.stringContaining('31.4.0 → 31.4.1: raw-fetch —'),
    ]);
  });
});

describe('unit · guard refresh · the guards a helper is carried by', () => {
  // A helper missed is a guard whose rule changed for every app, and no row said so.
  test('imported, read as text, or carried by another helper: each counts, on this tree', async () => {
    const carriedBy = treeImporters(repoRoot(), SHIPPED_GUARD_NAMES);
    expect(await carriedBy('dockerignore-rules')).toEqual([
      'fixture-in-image',
      'image-excluded-import',
    ]);
    expect(await carriedBy('untranslated-string-scan')).toEqual(['untranslated-string']);
    expect(await carriedBy('raw-motion-ts-scan')).toEqual(
      expect.arrayContaining(['raw-motion-script', 'fixture-in-image']),
    );
    expect(await carriedBy('no-such-helper')).toEqual([]);
  });
});
