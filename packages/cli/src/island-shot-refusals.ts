// Why a declared picture was not taken, told for EVERY one that was not: as the command's findings,
// in verdict.json and in index.md. A sweep goes on after a refusal, so one run can hold several,
// each with its own repair — and a picture reported missing with no reason is a second run to ask.

import { singleLine, UltimateError } from '@ultimat3/core';
import type { IslandShotTarget } from '@ultimat3/testing';
import type { IslandSweepArtifacts } from './island-verdict';
import type { Finding, JsonValue } from './output';
import { findingFrom } from './output';

/** One picture that was not taken, and the thrown value that says why. */
export interface IslandRefusal {
  readonly target: IslandShotTarget;
  readonly error: unknown;
}

/**
 * One per REASON, the first picture's. A state is photographed in both themes and what stops one
 * mostly stops the other; said twice it is noise beside the next state's, and both files name every
 * picture. Only the theme WE wrote is folded, in `(dark)` and in the harness page's own address: a
 * component that asks for `/api/chart?theme=dark` owes a stub the light picture's fix does not give.
 */
function distinctRefusals(refusals: readonly IslandRefusal[]): readonly IslandRefusal[] {
  const told = new Set<string>();
  return refusals.filter(({ target, error }) => {
    const { code, cause } = findingFrom(error);
    const reason = `${code} ${cause.replaceAll(target.query, '').replace(`(${target.theme})`, '')}`;
    if (told.has(reason)) return false;
    told.add(reason);
    return true;
  });
}

/**
 * Several reasons in one throw. It carries the first one's code and fix, which is what this run
 * threw when it told only that one, and every cause: a caller that renders an error rather than
 * findings (`ui.island`) reads them all too.
 */
export class IslandShotsRefusedError extends UltimateError {
  readonly findings: readonly Finding[];
  readonly artifacts: IslandSweepArtifacts;

  constructor(input: {
    readonly first: Finding;
    readonly rest: readonly Finding[];
    readonly artifacts: IslandSweepArtifacts;
  }) {
    const others = input.rest.map((one) => `${one.code}: ${one.cause}`).join('; ');
    super({
      code: input.first.code,
      cause: `${input.first.cause} — refused as well: ${others}`,
      fix: input.first.fix,
    });
    this.findings = [input.first, ...input.rest];
    this.artifacts = input.artifacts;
  }
}

/**
 * What a run that left a picture out throws, or `undefined` when nothing says why. One reason is
 * the ORIGINAL error, untouched: a single refusal reads as it always has.
 */
export function refusalToThrow(
  refusals: readonly IslandRefusal[],
  artifacts: IslandSweepArtifacts,
): unknown {
  const [first, ...rest] = distinctRefusals(refusals);
  if (first === undefined || rest.length === 0) return first?.error;
  return new IslandShotsRefusedError({
    first: findingFrom(first.error),
    rest: rest.map(({ error }) => findingFrom(error)),
    artifacts,
  });
}

/** `verdict.json`'s `refused`: one row per picture of this island, beside the `missing` it explains. */
export const refusedJson = (refusals: readonly IslandRefusal[], island: string): JsonValue[] =>
  refusals
    .filter(({ target }) => target.name === island)
    .map(({ target, error }) => {
      const { code, cause, fix } = findingFrom(error);
      return { file: target.file, state: target.state, theme: target.theme, code, cause, fix };
    });

/**
 * The index's lines for one state, given the pictures it was owed: a picture's file names its
 * island, state and theme at once. One line each: a cause off a page may carry a line break.
 */
export const refusedLines = (
  refusals: readonly IslandRefusal[],
  owed: readonly IslandShotTarget[],
): readonly string[] =>
  refusals
    .filter(({ target }) => owed.some((picture) => picture.file === target.file))
    .flatMap(({ target, error }) => {
      const { code, cause, fix } = findingFrom(error);
      return [
        `- refused (${target.theme}): ${code} — ${singleLine(cause)}`,
        `  - fix: ${singleLine(fix)}`,
      ];
    });
