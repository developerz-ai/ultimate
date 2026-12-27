// What `bun run preflight` runs for a diff, decided purely: the units it touched (each a package
// directory or `scripts`), the cheap ratchets, coverage per touched unit, the touched test files
// twice in one process, the serve-graph test when a `packages/*/src` file moved — and which findings
// are this diff's, so a teammate's red in a shared checkout is printed beside the verdict.

import { LOCAL_CORE_CAP } from '../packages/cli/src/heavy-cores';
import { rerunPaths } from './lib/ci/rerun-changed';
import { unitOfName } from './lib/coverage-parts';
import { UNIT_TIMEOUT_MS } from './lib/coverage-schedule';
import type { Finding } from './lib/log';
import { DEFAULT_RUN_TIMEOUT_MS, LONG_RUN_TIMEOUT_MS } from './lib/run';

/** The ratchets cheap enough to run on every preflight: seconds each, whole tree. */
export const PREFLIGHT_RATCHETS = [
  'fix-prose',
  'fix-shell-arg',
  'node-imports',
  'secret-compare',
  'proto-index',
  'spawn-timeout',
  'url-pathname',
  'test-bare-error',
  'test-real-sleep',
  'test-slow',
  'factory-names',
  'test-typecheck-gate',
  // Not a ratchet: a test case gone from a directory whose code did not change (`X_TEST_VANISHED`).
  'vanished-tests',
] as const;

/** The one of them that starts a compiler: it reserves memory and runs alone. */
const COMPILES = 'test-typecheck-gate';

/** The rest: one process answers for all of them (`preflight-ratchets.ts`). */
export type CheapRatchet = Exclude<(typeof PREFLIGHT_RATCHETS)[number], typeof COMPILES>;

/** The names as they are typed, and the bound on the one process: twelve whole-tree scans. */
export const cheapBatch = (names: readonly string[]) => ({
  command: ['bun', 'run', 'scripts/preflight-ratchets.ts', ...names],
  timeoutMs: LONG_RUN_TIMEOUT_MS,
});

/**
 * The binaries every step reaches through `node_modules`: a checkout without them is a checkout
 * nobody ran `bun install` in, and the step that notices points at a file the diff never touched.
 */
export const TOOLCHAIN_BINS = ['node_modules/.bin/tsc', 'node_modules/.bin/biome'] as const;

/** The refusal for the binaries `exists` could not find, or none when the toolchain is whole. */
export function toolchainFinding(missing: readonly string[]): Finding | undefined {
  if (missing.length === 0) return undefined;
  return {
    code: 'X_PREFLIGHT_TOOLCHAIN_MISSING',
    cause: `${missing.join(', ')} not found: this checkout was never installed, so every step would read a missing compiler as a teammate's red and preflight would answer green over nothing`,
    fix: 'bun install   # then: bun run preflight',
  };
}

/**
 * Runs per touched test file, in one process. Two is the least that catches a process-wide memo:
 * a `logged` Set in pool-worker.ts and a template memo in test-database.ts each passed one run and
 * reached CI's `flaky` job (`--rerun-each 5`) red. Two runs, not five: this is a modest machine.
 */
export const PREFLIGHT_RERUN_EACH = 2;
/** Files rerun at most; the rest are named in the step's name, never dropped silently. */
export const PREFLIGHT_RERUN_CAP = 20;

export interface RerunTargets {
  /** `./`-anchored, sorted: what `bun test` is handed. */
  readonly paths: readonly string[];
  /** Past the cap, not rerun. */
  readonly skipped: number;
}

const TEST_FILE = /\.test\.tsx?$/;
const SOURCE_FILE = /\.tsx?$/;

/**
 * The tests that hold a generated file to its sources, by what they read: the forms of the shipped
 * guards, the codemod of a changed template, the page of guards. They stand beside none of it, so each
 * went red in CI alone. They are run, never repaired: a checkout is shared, and what is written from it
 * holds everybody's half-done work. Each one's own red names the command.
 */
const READERS: readonly (readonly [reads: RegExp, test: string])[] = [
  [/^packages\/cli\/src\/templates\/guard-/, 'packages/cli/src/guards-vendored.test.ts'],
  [/^packages\/cli\/src\/(?:templates|codemods)\//, 'scripts/template-codemods.test.ts'],
  [/^scripts\/(?:lib\/)?[^/]+\.ts$/, 'scripts/guards-doc.test.ts'],
];

/**
 * A changed test file, the `.test.ts`/`.test.tsx` beside each changed source, and the readers of a
 * generated file: sorted, once.
 */
export function rerunCandidates(changed: readonly string[]): string[] {
  const out = changed.flatMap((path) => {
    if (TEST_FILE.test(path)) return [path];
    const readers = READERS.filter(([reads]) => reads.test(path)).map(([, test]) => test);
    if (!SOURCE_FILE.test(path) || path.endsWith('.d.ts')) return readers;
    const stem = path.replace(SOURCE_FILE, '');
    return [`${stem}.test.ts`, `${stem}.test.tsx`, ...readers];
  });
  return [...new Set(out)].sort();
}

/**
 * The candidates that exist and a unit suite owns (CI's rule), capped: every reader, wherever it
 * stands, then those in a touched unit.
 */
export const rerunTargets = (
  changed: readonly string[],
  touched: readonly string[],
  exists: (path: string) => boolean,
): RerunTargets => {
  const reader = (path: string): boolean => READERS.some(([, test]) => test === path);
  const inUnit = rerunCandidates(changed).filter(
    (path) => reader(path) || unitOfPath(path, touched) !== undefined,
  );
  const all = rerunPaths(inUnit, exists);
  // `./`-anchored by now. No other step runs a reader, where coverage runs what is beside a source.
  const readers = all.filter((path) => reader(path.slice(2)));
  const beside = all.filter((path) => !readers.includes(path));
  const paths = [...readers, ...beside].slice(0, PREFLIGHT_RERUN_CAP).sort();
  return { paths, skipped: all.length - paths.length };
};

export const SERVE_GRAPH_TEST = './packages/cli/src/serve-graph.test.ts';

export interface PreflightStep {
  /** What the verdict line calls it: `fix-prose`, `coverage cli`, `serve-graph`. */
  readonly name: string;
  readonly command: readonly string[];
  /** `bun test` answers no JSON document: its exit code is the whole answer. */
  readonly kind: 'script' | 'test';
  /** The heavy steps run one at a time, after the cheap ones. */
  readonly heavy: boolean;
  /**
   * When the step is killed. Past every deadline INSIDE it: the inner one names the suite, the file
   * and the last test, and an outer kill that comes first leaves only a step's name.
   */
  readonly timeoutMs: number;
  /** The cut unit this step measures one part of; judged on the fold, after its last part. */
  readonly partOf?: string;
}

/** What a step gets past the deadline inside it, to start, end what it killed and print. */
const OUTLASTS_MS = DEFAULT_RUN_TIMEOUT_MS;

/** The unit a path belongs to: `packages/<unit>/…` for a gated package, `scripts/…`, or none. */
export function unitOfPath(path: string, units: readonly string[]): string | undefined {
  const [top, name] = path.split('/');
  if (top === 'scripts') return units.includes('scripts') ? 'scripts' : undefined;
  if (top === 'packages' && name !== undefined && units.includes(name)) return name;
  return undefined;
}

/** Every unit the diff touched, sorted. */
export const touchedUnits = (changed: readonly string[], units: readonly string[]): string[] =>
  [...new Set(changed.flatMap((path) => unitOfPath(path, units) ?? []))].sort();

/** A `packages/*\/src` file that appeared or vanished: what moves the boot path's module graph. */
export const movedSource = (
  changed: readonly string[],
  added: readonly string[],
  exists: (path: string) => boolean,
): string[] =>
  changed.filter(
    (path) =>
      /^packages\/[^/]+\/src\//.test(path) &&
      !/\.test\.[cm]?tsx?$/.test(path) &&
      (added.includes(path) || !exists(path)),
  );

export function preflightSteps(input: {
  readonly touched: readonly string[];
  readonly moved: readonly string[];
  readonly rerun?: RerunTargets;
  /** The touched units as coverage runs them (`scheduledNames`): a cut unit is one name a part. */
  readonly scheduled?: readonly string[];
}): readonly PreflightStep[] {
  const ratchets = PREFLIGHT_RATCHETS.map((name): PreflightStep => {
    const command = ['bun', 'run', `scripts/${name}.ts`, '--json'];
    // The compiler this one starts has the long deadline (`lib/test-typecheck.ts`).
    return name === COMPILES
      ? { name, command, kind: 'script', heavy: true, timeoutMs: LONG_RUN_TIMEOUT_MS + OUTLASTS_MS }
      : { name, command, kind: 'script', heavy: false, timeoutMs: DEFAULT_RUN_TIMEOUT_MS };
  });
  const coverage = (input.scheduled ?? input.touched).map((name): PreflightStep => {
    const unit = unitOfName(name);
    // No wider than what the step reserves (`runStep`): by the cores alone `cli#4/4` ran six workers.
    const width = ['--jobs', String(LOCAL_CORE_CAP)];
    return {
      name: `coverage ${name}`,
      command: ['bun', 'run', 'scripts/coverage-gate.ts', '--package', name, ...width, '--json'],
      kind: 'script',
      heavy: true,
      timeoutMs: UNIT_TIMEOUT_MS + OUTLASTS_MS,
      ...(unit === name ? {} : { partOf: unit }),
    };
  });
  const graph: readonly PreflightStep[] =
    input.moved.length === 0
      ? []
      : [
          {
            name: 'serve-graph',
            command: ['bun', 'test', SERVE_GRAPH_TEST],
            kind: 'test',
            heavy: true,
            timeoutMs: LONG_RUN_TIMEOUT_MS,
          },
        ];
  const paths = input.rerun?.paths ?? [];
  const past = input.rerun?.skipped ?? 0;
  const rerun: readonly PreflightStep[] =
    paths.length === 0
      ? []
      : [
          {
            name: `rerun-each ${String(PREFLIGHT_RERUN_EACH)}: ${String(paths.length)} file(s)${past === 0 ? '' : `, ${String(past)} past the cap of ${String(PREFLIGHT_RERUN_CAP)}`}`,
            command: ['bun', 'test', '--rerun-each', String(PREFLIGHT_RERUN_EACH), ...paths],
            kind: 'test',
            heavy: true,
            timeoutMs: LONG_RUN_TIMEOUT_MS,
          },
        ];
  return [...ratchets, ...coverage, ...rerun, ...graph];
}

/**
 * A finding is this diff's when it points into a file the diff changed or a unit it touched; a
 * finding with no place to point at is everyone's, so it counts.
 */
export function isOurs(
  finding: Finding,
  touched: readonly string[],
  changed: readonly string[],
): boolean {
  if (finding.at === undefined || finding.at === '') return true;
  const path = finding.at.replace(/:\d+(?::\d+)?$/, '');
  return changed.includes(path) || unitOfPath(path, touched) !== undefined;
}
