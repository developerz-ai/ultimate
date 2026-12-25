// Decides which files `x test` runs: discovery, the `--filter`/type/`--sample` narrowing, and the
// validation behind the type positional and `--sample`. Selection only — nothing here splits a
// shard or spawns a process, so a wrong file list is always this file's bug and never a race.

// why: Bun ships no path API: `join` builds the host-separator path from the scan root to a hit.
// Sizing is Bun's own (`Bun.file().size`), so nothing here reaches for `node:fs`.
import { join } from 'node:path';
import { nearestName, renderFixShellArg } from '@ultimat3/core';
import { TEST_TYPES } from '@ultimat3/testing';
import { BadFlagError } from './errors';
import type { ParsedArgs } from './parse';
import { flagString } from './parse';
import { isPathUnder } from './path-segments';
import { posixRelative } from './posix-path';
import { quoteArg } from './shell-quote';
import { isIgnoredTestPath } from './test-ignores';
import { withoutGitIgnored } from './verify-git-ignored';
import type { TestType } from './verify-tests';
import { ownerOf } from './verify-tests';

export interface TestFile {
  readonly path: string;
  readonly bytes: number;
}

/**
 * `.tsx` too. A JSX test was silently outside the gate's parallel steps — `discoverTests` never
 * yielded it, so `runParallel` spawned `bun test` over an explicit file list that did not include
 * it and the step reported green over a file that never executed, while `bun run test` at the root
 * ran it and failed. `testStepCommand`'s own ignore patterns already say `.test.*`.
 */
const TEST_GLOB = '**/*.test.{ts,tsx}';

/**
 * The root `test` script's ignore list, kept identical so `x test` and `bun run test` see one
 * suite — `test-ignores.ts` holds it, and the serial steps' argv projects the same policy. `e2e/`
 * is NOT on it: an opt-in suite that the gate runs but `x test` silently drops is a suite nobody
 * runs until CI says so.
 */
/**
 * File size stands in for duration: cheap to read, and it correlates far better than file count.
 * `type`, when given, narrows to exactly the files verify-tests.ts would run for that suite — one
 * owner per path, decided by `ownerOf` there and never a second time here.
 *
 * `filter` is one substring or several: a path is kept when it contains ANY of them, so an app's
 * scoped runner hands `x test` every affected slice at once instead of one process per slice.
 */
export async function discoverTests(
  root: string,
  filter?: string | readonly string[],
  type?: TestType,
): Promise<readonly TestFile[]> {
  const filters = filter === undefined ? undefined : typeof filter === 'string' ? [filter] : filter;
  const files: TestFile[] = [];
  // `dot: true`: a hook's test under `.claude/hooks/` is a test; `.git` and `.x` are refused by the
  // one ignore policy below (`test-ignores.ts`), never by the glob.
  const glob = new Bun.Glob(TEST_GLOB);
  for await (const found of glob.scan({ cwd: root, absolute: false, dot: true })) {
    const path = found.split('\\').join('/');
    if (isIgnoredTestPath(path)) continue;
    if (filters !== undefined && !filters.some((part) => path.includes(part))) continue;
    if (type !== undefined && !belongsToType(path, type)) continue;
    files.push({ path, bytes: Bun.file(join(root, path)).size });
  }
  // Minus what git ignores (`verify-git-ignored.ts`): a scratch copy under `tmp/` is not the suite,
  // for `x test` and `x verify` alike.
  const kept = new Set(
    await withoutGitIgnored(
      root,
      files.map((file) => file.path),
    ),
  );
  return kept.size === files.length ? files : files.filter((file) => kept.has(file.path));
}

// Not localeCompare: its ordering depends on the machine's locale, and the split must not.
export const bySizeThenPath = (a: TestFile, b: TestFile): number =>
  b.bytes - a.bytes || (a.path > b.path ? 1 : -1);

/**
 * `--sample`'s deterministic slice, reusing the same (size desc, path asc) order `planShards`
 * relies on for sharding — never a random sample, so a rerun keeps the same N files. It exists for
 * the eval loop: that suite is the slowest one, and an agent iterating on a prompt needs a fast
 * partial signal long before the full type finishes. That is exactly why a sampled run is NOT a
 * gate — a pass over the first N files says nothing about the files left out, which is why the
 * result names what actually ran (`cli.test.sampled`, `data.sample`) instead of a plain pass that
 * reads like the whole type went green.
 */
export function sampleFiles(files: readonly TestFile[], sample: number): readonly TestFile[] {
  return [...files].sort(bySizeThenPath).slice(0, sample);
}

/**
 * verify-tests.ts owns the one definition of what a file's test type is, and `ownerOf` IS that
 * definition — one owner per path, `unit` for anything no typed rule claims. Re-deciding it here
 * would be a second answer, and the two would disagree the first time a suite's naming rule
 * changed: a file both of them claimed would run in two steps of one gate.
 *
 * Asked lazily, and that is load-bearing: verify-tests.ts imports this module (the gate's test
 * steps select their files through `discoverTests`), so the two form a cycle. Anything here that
 * READ that module at import time would evaluate inside its temporal dead zone, and whichever side
 * is imported first dies with "Cannot access 'TEST_TYPES' before initialization" — measured by
 * `bun run manifest`, which imports the CLI and took the crash.
 */
export function belongsToType(path: string, type: TestType): boolean {
  return ownerOf(path) === type;
}

/**
 * A path as somebody types or pastes it (`./a.test.ts`, `/app/a.test.ts`, `a.test.ts:12:5`), as the
 * `--filter` that finds it: a substring of a path from the root, which holds no line.
 */
export function filterPath(raw: string, root: string): string {
  const path = raw.replace(/(?::\d+){1,2}$/, '').replace(/^\.\//, '');
  return isPathUnder(root, path) ? posixRelative(root, path) : path;
}

/** A test file by its name, with or without the line an editor or a runner puts after it. */
const TEST_FILE = /\.test\.tsx?(?::\d+){0,2}$/;

/**
 * The positional now means exactly one thing — one of the six test types — a deliberate breaking
 * change from the old free-text filter positional. `undefined` means "every type," today's
 * whole-suite behaviour, unchanged.
 */
export function readType(raw: string | undefined, root: string): TestType | undefined {
  if (raw === undefined) return undefined;
  const known: readonly string[] = TEST_TYPES;
  if (known.includes(raw)) return raw as TestType;
  const suggestion = nearestName(raw, known);
  // `x test apps/web/app/post/service.test.ts`, as every other runner reads it: the files asked for.
  if (suggestion === undefined && (raw.includes('/') || TEST_FILE.test(raw))) {
    throw new BadFlagError({
      flag: 'type',
      command: 'test',
      reason: `"${raw}" is a path, and the word after "x test" is a test type (${TEST_TYPES.join(', ')})`,
      fix: `x test --filter ${quoteArg(filterPath(raw, root))}`,
    });
  }
  throw new BadFlagError({
    flag: 'type',
    command: 'test',
    reason: `"${raw}" is not a test type (known: ${TEST_TYPES.join(', ')})`,
    fix: `x test ${renderFixShellArg(suggestion ?? TEST_TYPES[0], '<type>')}`,
  });
}

/**
 * `--sample` exists for the eval loop: it is the slowest suite, and an agent iterating on a prompt
 * needs a fast partial signal long before the full type finishes. A sampled run is therefore NOT a
 * gate — the caller has to be told it ran a subset, which is why a sampled result carries its own
 * summary line and `data.sample` instead of quietly reporting a subset as if it were everything.
 */
export function readSample(args: ParsedArgs): number | undefined {
  const raw = flagString(args, 'sample');
  if (raw === undefined) return undefined;
  const value = /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : Number.NaN;
  if (!Number.isInteger(value) || value < 1) {
    throw new BadFlagError({
      flag: 'sample',
      command: 'test',
      reason: `expects an integer >= 1, got "${raw}"`,
      fix: 'x test eval --sample 5',
    });
  }
  return value;
}

/**
 * `--filter`'s value as the list `discoverTests` matches: comma-separated, each item trimmed. An
 * empty item is refused rather than dropped — `''` is a substring of every path, so `a,,b` would
 * quietly widen a narrowed run back to the whole suite.
 */
export function readFilters(raw: string | undefined): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  const items = raw.split(',').map((item) => item.trim());
  if (items.some((item) => item === '')) {
    const kept = items.filter((item) => item !== '');
    throw new BadFlagError({
      flag: 'filter',
      command: 'test',
      reason: `"${raw}" holds an empty path, and an empty substring matches every test file`,
      fix:
        kept.length === 0
          ? 'x test --json'
          : `x test --filter ${renderFixShellArg(kept.join(','), '<path,path>')}`,
    });
  }
  return items;
}

/** The selection, as `NoTestFilesError` wants it: only the parts the caller actually asked for. */
export function missingSelection(
  type: TestType | undefined,
  filter: string | undefined,
): { type?: TestType; filter?: string } {
  return {
    ...(type === undefined ? {} : { type }),
    ...(filter === undefined ? {} : { filter }),
  };
}
