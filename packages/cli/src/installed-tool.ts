// The app's own linter and compiler, run where they are installed and never fetched. `bunx biome`
// and `bunx tsc` are those only where an install links them: elsewhere npm answers with other
// packages of the same names, which the gate must never download and run.

import { errorDocsUrl } from '@ultimat3/core';
import { commentSafe } from './comment-safe';
import type { ExecResult } from './exec';
import { execOutput } from './exec';
import type { StepOutcome, VerifyStepName } from './verify-step';

/** What stands before a tool's name; `bunx` refuses one that is not installed. */
export const RUN_INSTALLED = ['bunx', '--no-install'] as const;

/** The end of that refusal, from Bun 1.5. */
const REFUSED = '--no-install was passed';

/**
 * The step's outcome when `result` is that refusal, or `undefined`. Its own finding: "the project
 * does not typecheck" over a compiler that never started sends a reader to look for a type error.
 */
export function notInstalled(
  result: ExecResult,
  about: { readonly tool: string; readonly step: VerifyStepName; readonly code: string },
): StepOutcome | undefined {
  if (result.ok || !result.stderr.includes(REFUSED)) return undefined;
  const tool = commentSafe(about.tool);
  return {
    ok: false,
    findings: [
      {
        code: about.code,
        cause: `${tool} is not installed here, so the ${about.step} step checked nothing`,
        fix: `bun install   # then: x verify --only ${about.step}; still missing: declare the package that ships ${tool}`,
        docs: errorDocsUrl(about.code),
      },
    ],
    output: execOutput(result),
  };
}
