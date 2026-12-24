// A normalised declaration read into the structure a change is classified by: an interface's or
// object type's members, a function's parameters and return type, and the kinds in
// `public-api-shape-kinds.ts`. Every declaration has a shape: one this cannot read structurally is
// a `declaration` — its own text, and the shapes of the local types it names.

import { tokenize } from './public-api-dts';
import { leanerOf, type Named } from './public-api-leaner';
import type { ApiShape, LocalShape } from './public-api-shape-kinds';
import {
  classOf,
  constObjectOf,
  leanerIn,
  literalsOf,
  narrowedOf,
  numberOf,
  scriptOf,
  shorterOf,
} from './public-api-shape-kinds';
import {
  closing,
  membersOf,
  paramOf,
  shortDigest,
  splitAt,
  topLevel,
} from './public-api-shape-words';
import type { Binds } from './public-api-supertypes';
import { bindsOf, narrowedParams } from './public-api-supertypes';

export type { ApiShape, LocalShape } from './public-api-shape-kinds';
export type { MemberCode, ParamCode } from './public-api-shape-words';
export { shortDigest } from './public-api-shape-words';

/** `head ( params ) <arrow> returns` → a function shape, when `open` starts the parameter list. */
function functionOf(
  words: readonly string[],
  open: number,
  arrow: string,
  locals: string,
  binds: Binds,
): ApiShape | undefined {
  const close = closing(words, open);
  if (close === -1 || words[close + 1] !== arrow || close + 2 >= words.length) return undefined;
  const params = splitAt(words.slice(open + 1, close), ',');
  const narrowed = narrowedParams(params, binds);
  return {
    kind: 'function',
    head: shortDigest([words.slice(0, open).join(' '), locals].join('\n')),
    params: params.map(paramOf),
    returns: shortDigest(words.slice(close + 2).join(' ')),
    ...(narrowed === undefined
      ? {}
      : {
          narrowed: narrowed.params.map((param, at) => {
            const of = narrowed.of[at];
            return of === undefined ? undefined : { code: paramOf(param), of: [of] };
          }),
        }),
  };
}

/** The `{` opening a type alias's trailing object literal: `= {` or `= A & {`. */
function trailingObject(words: readonly string[], from: number): number {
  if (words[from] === '{') return from;
  if (words.at(-1) !== '}') return -1;
  let depth = 0;
  for (let at = words.length - 1; at > from; at -= 1) {
    const word = words[at] ?? '';
    if (word === '}' || word === ')' || word === ']' || word === '>') depth += 1;
    else if (word === '{' || word === '(' || word === '[' || word === '<') depth -= 1;
    if (depth === 0) return words[at - 1] === '&' && topLevel(words, '|', from) === -1 ? at : -1;
  }
  return -1;
}

function structural(
  words: readonly string[],
  localLines: readonly string[],
  binds: Binds = new Map(),
): ApiShape | undefined {
  const locals = localLines.join('\n');
  const [keyword] = words;
  if (keyword === 'interface' || keyword === 'type') {
    const literal = keyword === 'type' ? literalsOf(words, localLines) : undefined;
    if (literal !== undefined) return literal;
    const from = keyword === 'type' ? topLevel(words, '=', 2) + 1 : 2;
    if (keyword === 'type' && from > 0 && (words[from] === '(' || words[from] === '<')) {
      // `type F = ( … ) => R` and `type F = < T > ( … ) => R`: a function type is a function.
      const open = words[from] === '<' ? closing(words, from) + 1 : from;
      const shape = words[open] === '(' ? functionOf(words, open, '=>', locals, binds) : undefined;
      return shape?.kind === 'function' ? { ...shape, implemented: true } : shape;
    }
    const open = keyword === 'type' ? trailingObject(words, from) : topLevel(words, '{', 2);
    if (from === 0 || open === -1 || words[open] !== '{') return undefined;
    if (closing(words, open) !== words.length - 1) return undefined;
    const body = words.slice(open + 1, -1);
    const shorter = shorterOf(body);
    const narrowed = narrowedOf(body, binds);
    const leaner = leanerIn(body);
    return {
      kind: 'members',
      head: shortDigest([words.slice(0, open).join(' '), locals].join('\n')),
      members: membersOf(body),
      ...(shorter === undefined ? {} : { shorter }),
      ...(narrowed === undefined ? {} : { narrowed }),
      ...(leaner === undefined ? {} : { leaner }),
    };
  }
  if (keyword === 'function') return functionOf(words, topLevel(words, '(', 2), ':', locals, binds);
  if (keyword === 'class' || keyword === 'abstract') return classOf(words, locals);
  if (keyword === 'const' && words[2] === '=') return numberOf(words) ?? scriptOf(words);
  if (keyword === 'const' && words[2] === ':') {
    const shaped = literalsOf(words, localLines) ?? constObjectOf(words, locals);
    if (shaped !== undefined) return shaped;
    const open = words[3] === '<' ? closing(words, 3) + 1 : 3;
    if (words[open] !== '(') return undefined;
    return functionOf(words, open, '=>', locals, binds);
  }
  return undefined;
}

/** A `local …` line's name: the word after its keyword (`local interface X …`, `local const X`). */
const localName = (line: string): string => {
  const words = line.split(' ');
  return (words[1] === 'declare' || words[1] === 'abstract' ? words[3] : words[2]) ?? '';
};

/** Each local, by name, as its own text's digest and shape. */
function localShapes(lines: readonly string[]): Record<string, LocalShape> {
  const out = new Map<string, string[]>();
  for (const line of lines) out.set(localName(line), [...(out.get(localName(line)) ?? []), line]);
  return Object.fromEntries(
    [...out].map(([name, texts]) => {
      const text = texts.map((one) => one.slice('local '.length)).join('\n');
      const read = texts.length === 1 ? structural(tokenize(text), []) : undefined;
      // A type names a const through `typeof`, which is its literal type: another value is another.
      const shape = read?.kind === 'number' || read?.kind === 'script' ? undefined : read;
      const hash = shortDigest(text);
      return [name, shape === undefined ? { hash } : { hash, shape }];
    }),
  );
}

/** One line of an overload set, carrying the heading the same name has as an arrow `const`. */
function overloadOf(words: readonly string[], localLines: readonly string[], binds: Binds) {
  const shape = structural(words, localLines, binds);
  if (shape?.kind !== 'function' || words[0] !== 'function') return shape;
  const heading = ['const', words[1], ':', ...words.slice(2, topLevel(words, '(', 2))].join(' ');
  return { ...shape, constHead: shortDigest([heading, localLines.join('\n')].join('\n')) };
}

/**
 * The shape of one symbol's text as `symbolReader` builds it: its own declaration(s), then any
 * `local …` lines. Overloads, merged declarations, enums, namespaces and every type this cannot
 * read structurally are a `declaration`, keyed by the first word.
 */
export function shapeOf(text: string): ApiShape {
  const lines = text.split('\n');
  const localLines = lines.filter((line) => line.startsWith('local '));
  const parents = lines.filter((line) => line.startsWith('inherits '));
  const binds = bindsOf(lines);
  const own = lines.filter((line) => !/^(?:local|inherits|binds|names) /.test(line));
  if (own.length === 1) {
    const shaped = structural(tokenize(own[0] ?? ''), localLines, binds);
    if (shaped?.kind === 'members' && parents.length > 0) {
      return { ...shaped, inherited: inheritedOf(parents) };
    }
    if (shaped !== undefined) return shaped;
  }
  const signatures = own.map((line) => overloadOf(tokenize(line), localLines, binds));
  if (own.length > 1 && signatures.every((one) => one?.kind === 'function')) {
    return { kind: 'overloads', signatures: signatures.filter((one) => one?.kind === 'function') };
  }
  const first = (own[0] ?? '').split(' ')[0] ?? '';
  const keyword =
    own.length > 1 ? `overloaded ${first}` : /^\w+=/.test(first) ? 'namespace' : first;
  const locals = localShapes(localLines);
  const words = tokenize(own[0] ?? '');
  const leaner =
    keyword === 'type' ? leanerOf(words, topLevel(words, '=', 2) + 1, namedOf(lines)) : undefined;
  return {
    kind: 'declaration',
    keyword,
    head: shortDigest(own.join('\n')),
    ...(Object.keys(locals).length === 0 ? {} : { locals }),
    ...(leaner === undefined ? {} : { leaner }),
    ...(keyword === 'namespace' ? { exports: namespaceExports(own[0] ?? '') } : {}),
  };
}

/** A symbol's `names <Arm> <member>…` lines as a map. */
const namedOf = (lines: readonly string[]): Named =>
  new Map(
    lines
      .filter((line) => line.startsWith('names '))
      .map((line) => line.split(' '))
      .map(([, arm = '', ...members]) => [arm, members]),
  );

/** A namespace's text, `name=digest,…` (`public-api-symbols.ts`'s `namespaceText`), as a record. */
function namespaceExports(text: string): Record<string, string> {
  return Object.fromEntries(
    text.split(',').map((pair) => {
      const at = pair.indexOf('=');
      return [pair.slice(0, at), pair.slice(at + 1)];
    }),
  );
}

/** Each `inherits interface P … { … }` line's members, the nearest ancestor's code first. */
function inheritedOf(
  parents: readonly string[],
): Record<string, { readonly code: string; readonly from: string }> {
  const out = new Map<string, { readonly code: string; readonly from: string }>();
  for (const line of parents) {
    const words = tokenize(line.slice('inherits '.length));
    const open = topLevel(words, '{', 2);
    if (words[0] !== 'interface' || open === -1) continue;
    const from = words[1] ?? '';
    for (const [name, code] of Object.entries(membersOf(words.slice(open + 1, -1)))) {
      if (!out.has(name)) out.set(name, { code, from });
    }
  }
  return Object.fromEntries(out);
}
