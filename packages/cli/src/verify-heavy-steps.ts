// The gate's two whole-tree tools, each run inside its measured reservation in the machine ledger.
// Split from `verify-checks.ts`, which owns what the steps conclude from these results.

import type { ExecResult } from './exec';
import { withCheckoutLock, withChild, withHeavy } from './heavy';
import { LINT_PEAK_MB, typecheckPeakMb } from './heavy-weights';
import { LINT_ARGV } from './lint-findings';
import type { VerifyContext } from './verify-step';

/**
 * The compiler's peak in the ledger, then this checkout's one `tsc` at a time. `work` runs inside
 * both and decides whether `tsc` runs at all: what it reads beforehand (`typecheck-references.ts`'s
 * build infos) is then something no other compiler in this checkout is mid-way through writing.
 */
export function runTypecheck<T>(
  ctx: VerifyContext,
  argv: readonly string[],
  work: (tsc: () => Promise<ExecResult>) => Promise<T>,
): Promise<T> {
  const env = ctx.env ?? Bun.env;
  return withHeavy(
    { label: 'typecheck', cwd: ctx.root, env, unitMb: typecheckPeakMb(argv) },
    (held) =>
      withCheckoutLock({ name: 'typecheck', root: ctx.root, env }, held, (child) =>
        work(() => ctx.runner(['bunx', ...argv], withChild({ cwd: ctx.root }, child))),
      ),
  );
}

export const runLint = (ctx: VerifyContext): Promise<ExecResult> =>
  withHeavy(
    { label: 'lint', cwd: ctx.root, env: ctx.env ?? Bun.env, unitMb: LINT_PEAK_MB },
    (child) => ctx.runner(LINT_ARGV, withChild({ cwd: ctx.root }, child)),
  );
