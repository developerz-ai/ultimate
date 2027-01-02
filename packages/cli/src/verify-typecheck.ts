// Which `tsc` invocation the `typecheck` step runs: `-p` with `incremental` for a root with no
// project references (every scaffolded app), `-b` for one that declares them — its only walker.
//
// `tsc -b` decides "up to date" by mtime, and Bun installs a package as HARDLINKS out of its cache,
// carrying the cache's old mtimes — so upgrading a dependency to a version already in the cache
// left every input older than the buildinfo, `-b` skipped the program and reported green while a
// cold CI went red (#450). `-p` with `incremental` re-reads every input and compares content
// hashes, so it cannot be fooled by a date. Neither sees a package that a workspace gained or lost,
// so both start from nothing after an install (`typecheck-install.ts`).

// why: Bun ships no synchronous file read; a package.json once per gate, a source for one finding.
import { readFileSync } from 'node:fs';
// why: Bun ships no path primitive.
import { dirname, join, resolve } from 'node:path';
import { typecheckWidthFlags } from './heavy-weights';
import { notInstalled } from './installed-tool';
import type { MemoryLimit } from './memory-limit';
import { detectMemoryLimit } from './memory-limit';
import type { Finding } from './output';
import { PARENT_RESERVE_BYTES } from './test-workers';
import { checkRootReferences } from './tsconfig-references';
import type { TypeError as CompilerError } from './typecheck-errors';
import { missingKeyIn, typeErrorsIn } from './typecheck-errors';
import { onThisInstall } from './typecheck-install';
import { incompleteReferenceFindings } from './typecheck-references';
import { unlistedPackageFix } from './typecheck-unlisted';
import { readVerifyFloor } from './verify-floor';
import { runTypecheck } from './verify-heavy-steps';
import type { StepOutcome, VerifyContext } from './verify-step';
import { fromExec } from './verify-step';

/**
 * A package dir no reference can name. `checkRootReferences` answers `[]` when the root has no
 * `references` array at all and one finding for this probe when it has one, which is the one
 * question asked here — without a second JSONC parser beside the one that file owns.
 */
const PROBE = '\u0000x-verify-typecheck-probe';

/** True when the root tsconfig declares `references`: a build graph that only `-b` can walk. */
export const usesProjectReferences = async (root: string): Promise<boolean> =>
  (await checkRootReferences(root, [PROBE])).length > 0;

/**
 * The argv after `bunx`. A root with references keeps `-b` — the framework's 32 projects are only
 * reachable that way, and `tsc -b` rebuilds a project whose own sources moved. A root without them
 * (every scaffolded app) is ONE program, and `-p .` is the content-hashed check of it.
 */
/** The compiler `typecheckBin` defaults to: the TypeScript the root has installed. */
export const FRAMEWORK_TSC = 'tsc';

/** The first TypeScript release whose `tsc -b` takes `--builders`. */
export const BUILDERS_SINCE_MAJOR = 7;

/**
 * The major version of the TypeScript `root` resolves, read from the nearest
 * `node_modules/typescript/package.json` at or above it; `undefined` when there is none.
 */
export function typescriptMajor(root: string): number | undefined {
  for (let dir = resolve(root); ; dir = dirname(dir)) {
    try {
      const { version } = JSON.parse(
        readFileSync(join(dir, 'node_modules/typescript/package.json'), 'utf8'),
      ) as { version?: unknown };
      const major = typeof version === 'string' ? Number.parseInt(version, 10) : Number.NaN;
      return Number.isInteger(major) ? major : undefined;
    } catch {
      // Not installed here: one directory up, as Node's resolution walks.
    }
    if (dirname(dir) === dir) return undefined;
  }
}

export async function typecheckArgs(
  root: string,
  bin: string,
  bytes: number = Number.POSITIVE_INFINITY,
): Promise<readonly string[]> {
  // `-b` builds projects concurrently, a whole program each: as many as `bytes` holds. Only where
  // the flag is known to exist — `tsc` from an installed TypeScript 7 or later. A `typecheckBin` of
  // another name, or a TypeScript 5 `tsc` (which refuses `--builders` before it checks anything),
  // runs exactly as written.
  const major = bin === FRAMEWORK_TSC ? typescriptMajor(root) : undefined;
  const builders =
    major !== undefined && major >= BUILDERS_SINCE_MAJOR ? typecheckWidthFlags(bytes) : [];
  const mode = (await usesProjectReferences(root)) ? ['-b', ...builders] : ['-p', '.'];
  return [bin, ...mode, '--pretty', 'false'];
}

/** The argv this gate's step runs and its startup plan prints, from the limit less the parent. */
export async function plannedTypecheck(
  root: string,
  limit: MemoryLimit = detectMemoryLimit(),
): Promise<readonly string[]> {
  const floor = await readVerifyFloor(root);
  const bin = floor?.typecheckBin ?? FRAMEWORK_TSC;
  return typecheckArgs(root, bin, limit.bytes - PARENT_RESERVE_BYTES);
}

/** A TS6305 is a missing upstream declaration, never an edit at the line it names (#1408). */
const MISSING_DECLARATION = '6305';

/** Whether `output` holds an error other than the TS6305s a reference finding already answers. */
export const hasOtherErrors = (output: string): boolean =>
  typeErrorsIn(output).some((error) => error.code !== MISSING_DECLARATION);

const RERUN = 'then: x verify --only typecheck';

/**
 * The step's red finding: how many errors, and the first in the compiler's own words, because the
 * list is printed under the step and a report read elsewhere (`x verify --json`, an agent's tool)
 * ends at the finding. The fix opens at that error and re-runs the step: a raw `tsc` repeats the
 * list outside the machine ledger and this checkout's compiler lock. A `t()` key no catalog has is
 * not an edit of that line, so its fix is the command that names the catalog; `sourceOf` answers the
 * file such an error is in, which says whether the call was one. Nor is a type from a package the
 * workspace does not list: `unlistedFix` answers its `bun add`. `explained` skips the TS6305 lines an
 * `X_TYPECHECK_REFERENCE_INCOMPLETE` already answers.
 */
export function typecheckFinding(
  output: string,
  explained = false,
  sourceOf: (file: string) => string | undefined = () => undefined,
  unlistedFix: (
    first: CompilerError,
    errors: readonly CompilerError[],
  ) => string | undefined = () => undefined,
): Omit<Finding, 'docs'> {
  const errors = typeErrorsIn(output).filter(
    (error) => !explained || error.code !== MISSING_DECLARATION,
  );
  const [first] = errors;
  const key = first === undefined ? undefined : missingKeyIn(first, sourceOf);
  const unlisted = first === undefined ? undefined : unlistedFix(first, errors);
  const count =
    errors.length === 1 ? '1 type error' : `${String(errors.length)} type errors, the first`;
  return {
    code: 'X_TYPECHECK_FAILED',
    cause: first === undefined ? 'tsc failed and printed no error' : `${count}: ${first.text}`,
    fix:
      first?.file === undefined
        ? 'x verify --only typecheck --json   # its output carries what tsc printed'
        : unlisted !== undefined
          ? unlisted
          : key === undefined
            ? `edit ${first.file}:${first.line} — and each other file(line) tsc listed under this finding, ${RERUN}`
            : `x i18n check   # it names the catalog that has no ${key}, which ${first.file}:${first.line} asks for; after each other file(line) tsc listed, ${RERUN}`,
  };
}

/** A file as the compiler named it from `root`; none when it is gone or cannot be read. */
const sourceIn =
  (root: string) =>
  (file: string): string | undefined => {
    try {
      return readFileSync(resolve(root, file), 'utf8');
    } catch {
      return undefined;
    }
  };

/**
 * The step. `typecheckBin` (`x.verify.json`) swaps the binary and nothing else. A red run's TS6305
 * lines — a referenced project's build info records a declaration that is gone, and `tsc -b` blames
 * every file that imports it — become one `X_TYPECHECK_REFERENCE_INCOMPLETE` per project (#1408);
 * any other error stays `X_TYPECHECK_FAILED`.
 */
export async function typecheckStep(ctx: VerifyContext): Promise<StepOutcome> {
  const argv = await plannedTypecheck(ctx.root);
  return runTypecheck(ctx, argv, async (tsc) => {
    const result = await onThisInstall(ctx.root, tsc);
    const [tool = FRAMEWORK_TSC] = argv;
    const missing = notInstalled(result, { tool, step: 'typecheck', code: 'X_TYPECHECK_FAILED' });
    if (missing !== undefined) return missing;
    const incomplete = result.ok
      ? []
      : await incompleteReferenceFindings(ctx.root, result.stdout, 'verify');
    const explained = incomplete.length > 0;
    const outcome = fromExec(
      result,
      typecheckFinding(result.stdout, explained, sourceIn(ctx.root), (first, errors) =>
        unlistedPackageFix(ctx.root, first, errors),
      ),
    );
    if (!explained) return outcome;
    const rest = hasOtherErrors(result.stdout) ? outcome.findings : [];
    return { ...outcome, findings: [...incomplete, ...rest] };
  });
}
