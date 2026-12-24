// The scaffold drift gate, cut into parts: each `scaffold-typecheck*.contract` file compiles one
// part's variants, so test workers run the parts side by side instead of one file holding all of
// them. The parts cover `scaffoldVariants()` exactly — `scaffold-typecheck.contract` proves it.

import { NEW_SHAPES } from './new-shapes';
import { type ScaffoldVariant, scaffoldVariants } from './scaffold-fixture';
import {
  formatDiagnostics,
  gapsFor,
  type KnownGap,
  staleGapsIn,
  type TypecheckReport,
  typecheckScaffold,
  unexpectedIn,
} from './scaffold-typecheck-fixture';

const HALF = Math.ceil(NEW_SHAPES.length / 2);

/** Variant names per part. A shape added to `NEW_SHAPES` lands in one of the two with no edit here. */
export const SCAFFOLD_PARTS = {
  example: ['x new'],
  bare: ['x new --no-example'],
  shapes: NEW_SHAPES.slice(0, HALF).map((shape) => `x new --shape ${shape}`),
  shapesMore: NEW_SHAPES.slice(HALF).map((shape) => `x new --shape ${shape}`),
} as const satisfies Record<string, readonly string[]>;

export type ScaffoldPart = keyof typeof SCAFFOLD_PARTS;

export interface CompiledVariant {
  readonly variant: ScaffoldVariant;
  readonly report: TypecheckReport;
  readonly gaps: readonly KnownGap[];
}

/**
 * One compile per variant of `part`, one at a time. They ran concurrently until 2026-11-29: the
 * `shapes` part started a `tsc` per shape at once, eight of 1.2-1.4 GB under ONE test worker, and
 * the contract step OOM-killed a 16 GB cgroup at 4 workers (10.6 GB in that worker's tree). The
 * width of a test run is the planner's (`test-workers.ts`), which counts workers, never what a
 * test fans out inside one; the parts are separate files so workers compile them side by side.
 */
export const compileScaffoldPart = async (
  part: ScaffoldPart,
): Promise<readonly CompiledVariant[]> => {
  const names: readonly string[] = SCAFFOLD_PARTS[part];
  const compiled: CompiledVariant[] = [];
  for (const variant of scaffoldVariants().filter((entry) => names.includes(entry.name))) {
    compiled.push({
      variant,
      report: await typecheckScaffold({ files: variant.files }),
      gaps: gapsFor(variant.name),
    });
  }
  return compiled;
};

/** `<variant>: <line>` per line, so a red gate names the invocation as well as the file. */
const labelled = (
  compiled: readonly CompiledVariant[],
  pick: (entry: CompiledVariant) => readonly string[],
): string =>
  compiled
    .flatMap((entry) => pick(entry).map((line) => `${entry.variant.name}: ${line}`))
    .join('\n');

/**
 * Every diagnostic outside `KNOWN_GAPS`, formatted: variant, file, line, code and message, so a red
 * gate is a bug report rather than a count. `''` is green.
 */
export const surplusOf = (compiled: readonly CompiledVariant[]): string =>
  labelled(compiled, ({ report, gaps }) => {
    const surplus = unexpectedIn(report.diagnostics, gaps);
    return surplus.length === 0 ? [] : formatDiagnostics(surplus).split('\n');
  });

/** The owner of every pinned gap that no longer reproduces in the variant that pinned it. */
export const staleOf = (compiled: readonly CompiledVariant[]): string =>
  labelled(compiled, ({ report, gaps }) =>
    staleGapsIn(report.diagnostics, gaps).map((gap) => gap.owner),
  );
