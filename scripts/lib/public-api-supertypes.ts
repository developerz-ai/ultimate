// The reviewed type pairs where a public parameter may widen without a break: the key accepts every
// value of `of`. At the top of a CALLED function's parameter, or of an interface METHOD's (whose
// parameters TypeScript checks bivariantly, so an implementation still typed `of` still assigns),
// every call and every implementation that compiled still does. A digest cannot say one type
// contains another, so each pair is a claim a human reviewed — and `public-api-supertypes.test.ts`
// holds it as a build error.

/** A parameter list with each reviewed supertype narrowed back, and what each was narrowed to. */
export interface Narrowed {
  readonly params: readonly (readonly string[])[];
  /** The narrower type at each parameter changed, `undefined` where none was. */
  readonly of: readonly (string | undefined)[];
}

export interface Supertype {
  /** The narrower type the parameter took before. */
  readonly of: string;
  readonly why: string;
}

import { closing } from './public-api-shape-words';

/** Wider type → the narrower one it accepts every value of. */
export const SUPERTYPES: Readonly<Record<string, Supertype>> = Object.freeze({
  RowUpdate: {
    of: 'RowPatch',
    why: "why: @ultimat3/entity's RowUpdate<Row> is RowPatch<Row> with increment(n) added on each NOT NULL number column (patch-increment.ts), so it accepts every RowPatch<Row> (#1772)",
  },
});

/**
 * One parameter's tokens with a reviewed supertype narrowed back, and the narrower type, when its
 * type is exactly `<Wider> < … >`; `undefined` otherwise. Nowhere deeper: inside a callback the
 * variance flips.
 */
function narrowedParam(
  words: readonly string[],
): { readonly words: readonly string[]; readonly of: string } | undefined {
  if (words[0] === '...') return undefined;
  const colon = words.indexOf(':');
  if (colon === -1) return undefined;
  const wider = words[colon + 1] ?? '';
  const pair = Object.hasOwn(SUPERTYPES, wider) ? SUPERTYPES[wider] : undefined;
  if (pair === undefined || words[colon + 2] !== '<') return undefined;
  if (closing(words, colon + 2) !== words.length - 1) return undefined;
  return { words: [...words.slice(0, colon + 1), pair.of, ...words.slice(colon + 2)], of: pair.of };
}

/** `params` with every reviewed supertype narrowed back; `undefined` when none was. */
export function narrowedParams(params: readonly (readonly string[])[]): Narrowed | undefined {
  const narrowed = params.map((param) => narrowedParam(param));
  if (narrowed.every((one) => one === undefined)) return undefined;
  return {
    params: params.map((param, at) => narrowed[at]?.words ?? param),
    of: narrowed.map((one) => one?.of),
  };
}
