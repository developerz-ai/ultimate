// The reviewed type pairs where a public parameter may widen without a break: the key accepts every
// value of `of`. At the top of a CALLED function's parameter, or of an interface METHOD's (whose
// parameters TypeScript checks bivariantly, so an implementation still typed `of` still assigns),
// every call and every implementation that compiled still does. A digest cannot say one type
// contains another, so each pair is a claim a human reviewed — and `public-api-supertypes.test.ts`
// holds it as a build error. A pair is matched by DECLARATION (the `binds` lines
// `public-api-origins.ts` writes), never by bare name: another module's `RowUpdate` is not it.

/** A parameter list with each reviewed supertype narrowed back, and what each was narrowed to. */
export interface Narrowed {
  readonly params: readonly (readonly string[])[];
  /** The narrower type at each parameter changed, `undefined` where none was. */
  readonly of: readonly (string | undefined)[];
}

export interface Supertype {
  /** The wider type's name, as declared. */
  readonly name: string;
  /** The narrower type the parameter took before, by name. */
  readonly of: string;
  /** Where the narrower type is declared: `<.d.ts path>#<name>`, as a `binds` line spells it. */
  readonly ofOrigin: string;
  readonly why: string;
}

import { closing } from './public-api-shape-words';

/** A name → the declaration it resolves to (`binds <name> <origin>` lines), in one symbol. */
export type Binds = ReadonlyMap<string, string>;

/** Where the wider type is declared (`<.d.ts path>#<name>`) → the narrower one it accepts every value of. */
export const SUPERTYPES: Readonly<Record<string, Supertype>> = Object.freeze({
  'entity/src/patch-increment.d.ts#RowUpdate': {
    name: 'RowUpdate',
    of: 'RowPatch',
    ofOrigin: 'entity/src/types.d.ts#RowPatch',
    why: "why: @ultimat3/entity's RowUpdate<Row> is RowPatch<Row> with increment(n) added on each NOT NULL number column (patch-increment.ts), so it accepts every RowPatch<Row> (#1772)",
  },
});

/** Every name a `SUPERTYPES` row declares, wider and narrower: the ones a `binds` line is written for. */
export const REVIEWED_NAMES: ReadonlySet<string> = new Set(
  Object.values(SUPERTYPES).flatMap((one) => [one.name, one.of]),
);

/** A symbol's `binds <name> <origin>` lines as a map. */
export function bindsOf(lines: readonly string[]): Binds {
  return new Map(
    lines
      .filter((line) => line.startsWith('binds '))
      .map((line): [string, string] => {
        const [, name = '', origin = ''] = line.split(' ');
        return [name, origin];
      }),
  );
}

/**
 * One parameter's tokens with a reviewed supertype narrowed back, and the narrower type, when its
 * type is exactly `<Wider> < … >` and `Wider` resolves to the reviewed declaration; `undefined`
 * otherwise — and where the symbol also names the narrower type, that name must be the reviewed
 * one too. Nowhere deeper: inside a callback the variance flips.
 */
function narrowedParam(
  words: readonly string[],
  binds: Binds,
): { readonly words: readonly string[]; readonly of: string } | undefined {
  if (words[0] === '...') return undefined;
  const colon = words.indexOf(':');
  if (colon === -1) return undefined;
  const origin = binds.get(words[colon + 1] ?? '') ?? '';
  const pair = Object.hasOwn(SUPERTYPES, origin) ? SUPERTYPES[origin] : undefined;
  if (pair === undefined || words[colon + 2] !== '<') return undefined;
  const narrower = binds.get(pair.of);
  if (narrower !== undefined && narrower !== pair.ofOrigin) return undefined;
  if (closing(words, colon + 2) !== words.length - 1) return undefined;
  return { words: [...words.slice(0, colon + 1), pair.of, ...words.slice(colon + 2)], of: pair.of };
}

/** `params` with every reviewed supertype narrowed back; `undefined` when none was. */
export function narrowedParams(
  params: readonly (readonly string[])[],
  binds: Binds,
): Narrowed | undefined {
  if (binds.size === 0) return undefined;
  const narrowed = params.map((param) => narrowedParam(param, binds));
  if (narrowed.every((one) => one === undefined)) return undefined;
  return {
    params: params.map((param, at) => narrowed[at]?.words ?? param),
    of: narrowed.map((one) => one?.of),
  };
}
