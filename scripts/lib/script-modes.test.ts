// A script with modes: what the mode that was asked for does not take is refused, before the script
// reads or writes anything. Judged on literal lines and never run: on a regression each of them is a
// write to a pull request, minutes of suites, or a bench.

import { describe, expect, test } from 'bun:test';
import { RENDER_BENCH_KNOWN } from '../bench/render-html.bench';
import { PR_THREADS_KNOWN } from '../pr-threads';
import { APP_GATE_KNOWN } from '../reference-app-unpin';
import { RELEASE_KNOWN } from '../release';
import type { KnownFlags } from './args';
import { parseScriptArgs } from './args';
import { COVERAGE_KNOWN } from './coverage-units';
import { PIN_EDIT_FLAGS } from './pin-edit-main';
import { RATCHET_FLAGS } from './ratchet';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './run';
import { VERIFY_KNOWN } from './verify-args';

const TABLES: Readonly<Record<string, KnownFlags>> = {
  'scripts/bench/render-html.bench.ts': RENDER_BENCH_KNOWN,
  'scripts/lib/coverage-units.ts': COVERAGE_KNOWN,
  'scripts/lib/pin-edit-main.ts': PIN_EDIT_FLAGS,
  'scripts/lib/ratchet.ts': RATCHET_FLAGS,
  'scripts/lib/verify-args.ts': VERIFY_KNOWN,
  'scripts/pr-threads.ts': PR_THREADS_KNOWN,
  'scripts/reference-app-unpin.ts': APP_GATE_KNOWN,
  'scripts/release.ts': RELEASE_KNOWN,
};

/** What `line` is refused with: the cause, and the fix without the `bun run <this file>` before it. */
const refused = (line: string, known: KnownFlags): readonly [cause: string, rest: string] => {
  try {
    parseScriptArgs(line.split(' '), known);
  } catch (error) {
    const { code, cause, fix } = error as { code: string; cause: string; fix: string };
    expect(code).toBe('X_CLI_BAD_FLAG');
    return [cause, fix.split(' ').slice(3).join(' ')];
  }
  return expect.unreachable(`${line} was accepted`);
};

describe('unit · a flag the mode does not take is refused, and the fix is the line without it', () => {
  test.each([
    ['merge .x/current/a.json b.json --only lint', VERIFY_KNOWN, 'merge .x/current/a.json b.json'],
    ['merge a.json --workers=4 --shard 1/2 --verbose', VERIFY_KNOWN, 'merge a.json --verbose'],
    ['--merge parts --jobs 1 --unit-timeout 60', COVERAGE_KNOWN, '--merge parts'],
    ['--merge parts --all --shard 1/2 --json', COVERAGE_KNOWN, '--merge parts --json'],
    ['--merge parts --package cli', COVERAGE_KNOWN, '--merge parts'],
    ['--heap-only --rows 10 --out a.json', RENDER_BENCH_KNOWN, '--heap-only --rows 10'],
    ['--live-only --out a.json', RENDER_BENCH_KNOWN, '--live-only'],
    ['--check 1.2.3 --bump patch', RELEASE_KNOWN, '--check 1.2.3'],
    ['--unpin core --explain', RATCHET_FLAGS, '--explain'],
    ['--write-pin core --explain', PIN_EDIT_FLAGS, '--explain'],
  ] as const)('%s', (line, known, rest) => {
    const [cause, fix] = refused(line, known);
    expect(fix).toBe(rest);
    // Each that was left out is named, and the mode it was given to.
    const dropped = line.split(' ').filter((word) => /^--/.test(word) && !rest.includes(word));
    for (const flag of dropped) expect(cause).toContain(flag.replace(/=.*/, ''));
    expect(cause).toContain(' takes no --');
    // The line that is handed back is one the script takes.
    expect(() => parseScriptArgs(rest.split(' '), known)).not.toThrow();
  });

  // Less a part of it, each of these would post, resolve or overwrite something else than was asked.
  test.each([
    ['--dump 1234 --out review --dry-run', PR_THREADS_KNOWN, '--dump takes no --dry-run'],
    ['--dump 1234 --head abc --json', PR_THREADS_KNOWN, '--dump takes no --head'],
    ['--dump 5 verdicts.tsv', PR_THREADS_KNOWN, '--dump takes no word beside it'],
    ['--dump 5 a.tsv --head x', PR_THREADS_KNOWN, 'takes no --head and no word beside it'],
    ['--resolve 5 a.tsv --out review', PR_THREADS_KNOWN, '--resolve takes no --out'],
    ['--stamp a.tsv b.tsv --head abc --dry-run', PR_THREADS_KNOWN, '--stamp takes no --dry-run'],
    ['--unpin a:drift --app nope --jobs 2', APP_GATE_KNOWN, 'takes no --app and no --jobs'],
  ] as const)('%s: a line that writes is never handed back', (line, known, says) => {
    const [cause, fix] = refused(line, known);
    expect(cause).toContain(says);
    expect(fix).toBe('--help');
  });

  // The rest would run over more than was asked: the paths are what narrows it.
  test('a path that is no plain word is never left out of the fix: it is --help', () => {
    const argv = ['merge', 'my parts/a.json', '--only', 'lint'];
    expect(() => parseScriptArgs(argv, VERIFY_KNOWN)).toThrow(
      expect.objectContaining({ fix: expect.stringMatching(/ --help$/) }),
    );
  });

  test('two modes at once are two runs, and neither is handed back', () => {
    for (const [line, known] of [
      ['--heap-only --live-only', RENDER_BENCH_KNOWN],
      ['--dump 1 --resolve 1 a.tsv', PR_THREADS_KNOWN],
      ['--resolve 1 a.tsv --stamp b.tsv', PR_THREADS_KNOWN],
    ] as const) {
      const [cause, fix] = refused(line, known);
      expect(cause, line).toContain('two different runs');
      expect(fix, line).toBe('--help');
    }
  });

  test('what a mode takes is left alone, and so is a line with no mode', () => {
    for (const [line, known] of [
      ['--dump 1234 --out review --json', PR_THREADS_KNOWN],
      ['--resolve 5 a.tsv --dry-run', PR_THREADS_KNOWN],
      ['--stamp a.tsv --head abc', PR_THREADS_KNOWN],
      ['merge a.json --verbose --json', VERIFY_KNOWN],
      ['--only unit --shard 1/2 --workers 4', VERIFY_KNOWN],
      ['--all --shard 1/2 --jobs 4', COVERAGE_KNOWN],
      ['--heap-only --rows=1000', RENDER_BENCH_KNOWN],
      ['--rows 10 --out a.json', RENDER_BENCH_KNOWN],
      ['--app examples/dummy --jobs 2', APP_GATE_KNOWN],
      ['--bump patch --dry-run --security x', RELEASE_KNOWN],
      ['--unpin core', RATCHET_FLAGS],
      ['--write-pin core', PIN_EDIT_FLAGS],
    ] as const)
      expect(() => parseScriptArgs(line.split(' '), known), line).not.toThrow();
  });
});

// A mode spelt wrong in its table is asked for by nobody, and a flag spelt wrong is refused.
test('unit · a table of modes names only flags the script declares', () => {
  for (const [path, { names, modes = {} }] of Object.entries(TABLES))
    for (const [mode, { takes }] of Object.entries(modes)) {
      const flags = [...takes, ...(mode.startsWith('--') ? [mode.slice(2)] : [])];
      expect(
        flags.filter((name) => !names.includes(name)),
        `${path}: ${mode}`,
      ).toEqual([]);
    }
});

test(
  'repo · every script that has a table of modes is held above',
  async () => {
    const root = repoRoot();
    const having: string[] = [];
    for (const path of new Bun.Glob('scripts/**/*.ts').scanSync({ cwd: root })) {
      if (path.endsWith('.test.ts')) continue;
      const source = await Bun.file(`${root}/${path}`).text();
      if (/^ {2,}modes: /m.test(source)) having.push(path.replaceAll('\\', '/'));
    }
    expect(having.sort()).toEqual(Object.keys(TABLES).sort());
  },
  REPO_SCAN_TIMEOUT_MS,
);
