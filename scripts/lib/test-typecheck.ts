// The I/O half of `scripts/test-typecheck-gate.ts`: compile `tsconfig.tests.json` — every
// `packages/*/src/**/*.test.ts` and every `packages/*/e2e/**`, the files the shipped package
// configs exclude — and attribute each diagnostic to the package whose tests it belongs to.
// No new dependency: the repo's own `typescript` devDependency is the compiler.

// why: Bun makes no directory, and copies, renames and removes no file, without a shell.
import { copyFile, mkdir, rename, rm } from 'node:fs/promises';
// why: Bun ships no path joiner.
import { dirname, join } from 'node:path';
import { localBin } from './local-bin';
import { LONG_RUN_TIMEOUT_MS, run } from './run';

/** The one program that reads test sources. `noEmit` there is what keeps `dist/` out of this. */
export const TESTS_TSCONFIG = 'tsconfig.tests.json';

/**
 * What the compiler checked last time, so a file that nothing touched since is not checked again.
 * It keys on each file's content and the compiler's version, as `tsc -b` does for every package. One
 * program over 6,000 test files was 82 CPU-seconds on each preflight and each local gate; 14 when
 * nothing changed. A CI runner starts without it and checks everything.
 */
export const TESTS_BUILD_INFO = 'node_modules/.cache/ultimate-test-typecheck/tests.tsbuildinfo';

export interface TestDiagnostic {
  /** Repo-relative, so `at` opens the file. */
  readonly file: string;
  readonly line: number;
  readonly code: number;
  readonly text: string;
}

/**
 * Full path, not the basename `scripts/lib/readme-fences.ts` captures: that check compiles one
 * flat fixture directory and the file name IS the identity, while here the DIRECTORY is what says
 * which package's ratchet a diagnostic counts against.
 */
const DIAGNOSTIC = /^(\S+?)\((\d+),\d+\): error TS(\d+): (.*)$/gm;

export const parseDiagnostics = (output: string): readonly TestDiagnostic[] =>
  [...output.matchAll(DIAGNOSTIC)].map((match) => ({
    file: (match[1] ?? '').replaceAll('\\', '/'),
    line: Number(match[2]),
    code: Number(match[3]),
    text: match[4] ?? '',
  }));

/**
 * The package a diagnostic belongs to, or `undefined` for a file outside `packages/`. Read off the
 * path rather than off the tsconfig, because a diagnostic can land in a file the tests IMPORT —
 * and one in `packages/entity/src/repo.ts` is entity's to answer for either way.
 */
export const packageOf = (file: string): string | undefined => {
  const parts = file.split('packages/');
  const tail = parts.length > 1 ? parts[parts.length - 1] : undefined;
  const name = tail?.split('/')[0];
  return name === undefined || name.length === 0 ? undefined : name;
};

export const countByPackage = (
  diagnostics: readonly TestDiagnostic[],
): Readonly<Record<string, number>> => {
  const counts: Record<string, number> = Object.create(null);
  for (const diagnostic of diagnostics) {
    const pkg = packageOf(diagnostic.file);
    if (pkg === undefined) continue;
    counts[pkg] = (counts[pkg] ?? 0) + 1;
  }
  return counts;
};

export interface TestTypecheckRun {
  readonly diagnostics: readonly TestDiagnostic[];
  readonly counts: Readonly<Record<string, number>>;
  /** Non-empty when `tsc` itself could not run — a missing binary, a config it refused. */
  readonly failure: string | undefined;
}

interface BuildInfo {
  /** What the compiler is told of it. */
  readonly flags: readonly string[];
  readonly close: (keep: boolean) => Promise<void>;
}

/** No cache to be had: the compiler checks everything and keeps nothing. */
const NO_BUILD_INFO: BuildInfo = { flags: [], close: async () => undefined };

/**
 * The compiler's own copy of the cache, handed back whole: agents share a checkout, and two runs
 * writing one file would leave a torn one. The last to finish wins; either is a true record of a
 * tree that was. `keep` false drops it: a killed compiler's is half a record.
 *
 * It saves time and decides nothing, so a place it cannot be written to (a read-only directory, a
 * full disk) costs that time again, before the compile and after it, and never the answer.
 */
async function privateBuildInfo(root: string): Promise<BuildInfo> {
  const shared = join(root, TESTS_BUILD_INFO);
  const path = `${shared}.${String(process.pid)}-${crypto.randomUUID()}`;
  const drop = (): Promise<void> => rm(path, { force: true }).catch(() => undefined);
  try {
    await mkdir(dirname(shared), { recursive: true });
    if (await Bun.file(shared).exists()) await copyFile(shared, path);
    // Empty, it is a full check too, and asks now whether the compiler could write it at all.
    else await Bun.write(path, '');
  } catch {
    await drop();
    return NO_BUILD_INFO;
  }
  return {
    flags: ['--incremental', '--tsBuildInfoFile', path],
    close: async (keep) => {
      if (keep) await rename(path, shared).catch(drop);
      else await drop();
    },
  };
}

/**
 * Compile and attribute. The one impure step.
 *
 * A non-zero exit with nothing this can attribute is `tsc` refusing to run (TS18003 — no inputs, a
 * missing binary, a config error), and reporting that as "every test typechecks" is the false
 * green this whole check exists to remove.
 */
export async function runTestTypecheck(root: string): Promise<TestTypecheckRun> {
  const info = await privateBuildInfo(root);
  // A compiler over every test file in the tree: the long deadline, never the git-sized default.
  const result = await run(
    [localBin(root, 'tsc'), '--noEmit', ...info.flags, '-p', join(root, TESTS_TSCONFIG)],
    { cwd: root, timeoutMs: LONG_RUN_TIMEOUT_MS },
  ).catch((cause: unknown) => ({
    // A compiler that will not SPAWN — no `bun install` yet — throws out of `Bun.spawn`, and an
    // uncaught throw here takes the whole `manifest` step down with a stack instead of a finding.
    ok: false,
    timedOut: false,
    output: `node_modules/.bin/tsc could not be started: ${cause instanceof Error ? cause.message : 'unknown failure'}`,
  }));
  await info.close(!result.timedOut);
  const diagnostics = parseDiagnostics(result.output);
  return {
    diagnostics,
    counts: countByPackage(diagnostics),
    // A compile killed at its deadline reported only some diagnostics: unscanned, never in-ratchet.
    failure:
      !result.timedOut && (result.ok || diagnostics.length > 0)
        ? undefined
        : result.output.slice(0, 400),
  };
}
