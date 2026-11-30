// Which `tsc` invocation the `typecheck` step runs: `-p` with `incremental` for a root with no
// project references (every scaffolded app), `-b` for one that declares them — its only walker.
//
// `tsc -b` decides "up to date" by mtime, and Bun installs a package as HARDLINKS out of its cache,
// carrying the cache's old mtimes — so upgrading a dependency to a version already in the cache
// left every input older than the buildinfo, `-b` skipped the program and reported green while a
// cold CI went red (#450). `-p` with `incremental` re-reads every input and compares content
// hashes, so it cannot be fooled by a date. A root WITH references still runs `-b` and keeps
// that exposure: after a dependency upgrade there, start over with a clean build.

import { TSC_BUILDERS } from './heavy-weights';
import type { Finding } from './output';
import { checkRootReferences } from './tsconfig-references';
import { incompleteReferenceFindings } from './typecheck-references';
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
/** The compiler `typecheckBin` defaults to: the framework's own TypeScript. */
export const FRAMEWORK_TSC = 'tsc';

export async function typecheckArgs(root: string, bin: string): Promise<readonly string[]> {
  // `-b` builds projects concurrently, a whole program each: bounded to `TSC_BUILDERS`, its peak.
  // Only for the framework's own `tsc` (TypeScript 7, which has the flag): a `typecheckBin` is the
  // app's compiler, run unchanged — TypeScript 5's `tsc -b` refuses `--builders` before it checks.
  const builders = bin === FRAMEWORK_TSC ? ['--builders', String(TSC_BUILDERS)] : [];
  const mode = (await usesProjectReferences(root)) ? ['-b', ...builders] : ['-p', '.'];
  return [bin, ...mode, '--pretty', 'false'];
}

/** `apps/web/a.ts(3,7): error TS2322: …`, each line of `tsc --pretty false` that names a place. */
const ERRORS = /^(.+?)\((\d+),\d+\): error TS(\d+)/gm;

/** Every error code tsc printed, placed or not (`error TS5083: Cannot read file …` names none). */
const CODES = /error TS(\d+)/g;

/** A TS6305 is a missing upstream declaration, never an edit at the line it names (#1408). */
const MISSING_DECLARATION = '6305';

/** Whether `output` holds an error other than the TS6305s a reference finding already answers. */
export const hasOtherErrors = (output: string): boolean =>
  [...output.matchAll(CODES)].some((match) => match[1] !== MISSING_DECLARATION);

/**
 * The step's red finding. The errors are already printed under it, so the fix opens at the first of
 * them and re-runs the step: a raw `tsc` repeats the list outside the machine ledger and this
 * checkout's compiler lock. `explained` skips the TS6305 lines an `X_TYPECHECK_REFERENCE_INCOMPLETE`
 * already answers, so the fix never sends the author to edit a file that did nothing wrong.
 */
export function typecheckFinding(output: string, explained = false): Omit<Finding, 'docs'> {
  const first = [...output.matchAll(ERRORS)].find(
    (match) => !explained || match[3] !== MISSING_DECLARATION,
  );
  return {
    code: 'X_TYPECHECK_FAILED',
    cause: 'the project does not typecheck',
    fix:
      first === undefined
        ? 'x verify --only typecheck --json   # its output carries what tsc printed'
        : `edit ${first[1]}:${first[2]} — and each other file(line) tsc listed under this finding, then: x verify --only typecheck`,
  };
}

/**
 * The step. `typecheckBin` (`x.verify.json`) swaps the binary and nothing else. A red run's TS6305
 * lines — a referenced project's build info records a declaration that is gone, and `tsc -b` blames
 * every file that imports it — become one `X_TYPECHECK_REFERENCE_INCOMPLETE` per project (#1408);
 * any other error stays `X_TYPECHECK_FAILED`.
 */
export async function typecheckStep(ctx: VerifyContext): Promise<StepOutcome> {
  const floor = await readVerifyFloor(ctx.root);
  const argv = await typecheckArgs(ctx.root, floor?.typecheckBin ?? FRAMEWORK_TSC);
  return runTypecheck(ctx, argv, async (tsc) => {
    const result = await tsc();
    const incomplete = result.ok
      ? []
      : await incompleteReferenceFindings(ctx.root, result.stdout, 'verify');
    const explained = incomplete.length > 0;
    const outcome = fromExec(result, typecheckFinding(result.stdout, explained));
    if (!explained) return outcome;
    const rest = hasOtherErrors(result.stdout) ? outcome.findings : [];
    return { ...outcome, findings: [...incomplete, ...rest] };
  });
}
