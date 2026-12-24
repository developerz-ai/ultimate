// The shape kinds beyond an interface and a function: a literal set (a literal union, `keyof
// typeof` a local object, a readonly tuple of literals), a value (a `const` typed as an object),
// a class (members and constructor), overloads, and every other declaration as its own text plus
// the shapes of the local types it names — so a change confined to one local is judged by that local.

import type { Leaner } from './public-api-leaner';
import { leanerMember } from './public-api-leaner';
import type { MemberCode, ParamCode } from './public-api-shape-words';
import {
  closing,
  groupMembers,
  memberOf,
  membersOf,
  paramOf,
  shortDigest,
  splitAt,
  topLevel,
} from './public-api-shape-words';
import type { Binds } from './public-api-supertypes';
import { narrowedParams } from './public-api-supertypes';

/** A code as it read before a reviewed supertype (`public-api-supertypes.ts`) widened it. */
export interface NarrowedCode {
  readonly code: string;
  /** The narrower type names it took. */
  readonly of: readonly string[];
  /** A method's: `code` without each optional tail, so a widening and a new tail pass together. */
  readonly shorter?: readonly MemberCode[];
}

/** A local type's own record: its text's digest and, when it has one, its shape. */
export interface LocalShape {
  readonly hash: string;
  readonly shape?: ApiShape;
}

export type ApiShape =
  | {
      readonly kind: 'members';
      /** The heading (`interface X<T> extends Y`, `type X =`) and every local type it names. */
      readonly head: string;
      readonly members: Readonly<Record<string, MemberCode>>;
      /** As a class's: each method's codes without its optional tail. The tree's side only. */
      readonly shorter?: Readonly<Record<string, readonly MemberCode[]>>;
      /** Each method's code with its reviewed supertypes narrowed back. The tree's side only. */
      readonly narrowed?: Readonly<Record<string, NarrowedCode>>;
      /** Each property's type with the optional members inside it. The tree's side only. */
      readonly leaner?: Readonly<Record<string, Leaner>>;
      /**
       * What its `extends` ancestors declare, member → code and the parent's name. The tree's side
       * only: never written to the lock, read to tell a re-declared member from a new one.
       */
      readonly inherited?: Readonly<
        Record<string, { readonly code: MemberCode; readonly from: string }>
      >;
    }
  | {
      /** One name, several signatures: each judged as a function. */
      readonly kind: 'overloads';
      readonly signatures: readonly Extract<ApiShape, { kind: 'function' }>[];
    }
  | {
      readonly kind: 'function';
      /** The name, the type parameters and every local type the signature names. */
      readonly head: string;
      /**
       * An overload's heading as `const name :` would spell it: an arrow const that gains an
       * overload must become a `function`, and the calls it accepted are the same calls.
       */
      readonly constHead?: string;
      readonly params: readonly ParamCode[];
      readonly returns: string;
      /**
       * Read from a `type F = (…) => R` alias: a callback an app may IMPLEMENT, so its parameters
       * may not accept more. The tree's side only — the lock's `shapeBody` never writes it.
       */
      readonly implemented?: true;
      /** Its parameters with each reviewed supertype narrowed back. The tree's side only. */
      readonly narrowed?: readonly (NarrowedCode | undefined)[];
    }
  | {
      readonly kind: 'literals';
      readonly head: string;
      /** Each literal's digest, sorted: a set. */
      readonly values: readonly string[];
    }
  | {
      /** A `const` typed as an object literal: read, never assigned — an output. */
      readonly kind: 'value';
      readonly head: string;
      readonly members: Readonly<Record<string, MemberCode>>;
    }
  | {
      readonly kind: 'class';
      readonly head: string;
      /** Instance and `static ` members; private ones are no caller's. */
      readonly members: Readonly<Record<string, MemberCode>>;
      /** The one declared constructor's parameters; absent when it declares none or several. */
      readonly ctor?: readonly ParamCode[];
      /**
       * A single-signature method's codes with its trailing optional parameters dropped, one by one:
       * what it was if those were added since. The tree's side only — `shapeBody` never writes it.
       */
      readonly shorter?: Readonly<Record<string, readonly MemberCode[]>>;
    }
  | {
      /** `const X = 32`: its name alone — callers read a number, and a new value is still one. */
      readonly kind: 'number';
      readonly head: string;
    }
  | {
      /** `const X = "…\n…"`: its name alone — a text of several lines is run, never compared. */
      readonly kind: 'script';
      readonly head: string;
    }
  | {
      /** Anything else: judged by its own text, and by the shapes of the locals it names. */
      readonly kind: 'declaration';
      readonly keyword: string;
      readonly head: string;
      readonly locals?: Readonly<Record<string, LocalShape>>;
      /** A `type`'s own text with the optional members inside it. The tree's side only. */
      readonly leaner?: Leaner;
      /**
       * A `namespace` (`import * as X` re-exported): each export's name and the digest of its text.
       * A module object is only read, so an export added to it is compatible, not a changed text.
       */
      readonly exports?: Readonly<Record<string, string>>;
    }
  | {
      /** A held lock entry no release tag reproduced: the lock knows its hash and nothing else. */
      readonly kind: 'unrecorded';
    };

const LITERAL = /^(?:"(?:[^"\\]|\\.)*"|\d[\w.]*)$/;

/** Each part a literal (`"a"`, `1`, `- 1`), as its text; `undefined` if one is not. */
function literalsIn(parts: readonly (readonly string[])[]): string[] | undefined {
  const out: string[] = [];
  for (const part of parts) {
    const text = part.join(' ');
    const bare = part[0] === '-' && part.length === 2 ? (part[1] ?? '') : text;
    if (part.length > 2 || !LITERAL.test(bare)) return undefined;
    out.push(text);
  }
  return out.length === 0 ? undefined : out;
}

const set = (values: readonly string[]): string[] => [...new Set(values.map(shortDigest))].sort();

/** The keys of `local const <name> : { … }` among `locals`, or `undefined`. */
function localObjectKeys(locals: readonly string[], name: string): string[] | undefined {
  for (const line of locals) {
    const words = line.split(' ').slice(1);
    if (words[0] !== 'const' || words[1] !== name || words[2] !== ':' || words[3] !== '{') continue;
    if (closing(words, 3) !== words.length - 1) return undefined;
    return Object.keys(membersOf(words.slice(4, -1)));
  }
  return undefined;
}

/**
 * `( typeof L ) [ number ] [ "k" ]` over `local const L : readonly [ { … k : "v" … } , … ]`: each
 * row's `k`. `undefined` unless every row holds `k` as one literal — then the type is that set, and
 * another column's text is no name the type admits.
 */
function tupleColumnOf(body: readonly string[], locals: readonly string[]): string[] | undefined {
  const [open, keyword, name, close, index, number, shut, pick, key, end] = body;
  if (body.length !== 10 || open !== '(' || keyword !== 'typeof' || close !== ')') return undefined;
  if (index !== '[' || number !== 'number' || shut !== ']' || pick !== '[' || end !== ']') {
    return undefined;
  }
  const column = /^"([\w$]+)"$/.exec(key ?? '')?.[1];
  const line = locals.find((one) => one.split(' ').slice(1, 3).join(' ') === `const ${name}`);
  if (column === undefined || line === undefined) return undefined;
  const words = line.split(' ').slice(1);
  if (words[2] !== ':' || words[3] !== 'readonly' || words[4] !== '[') return undefined;
  if (closing(words, 4) !== words.length - 1) return undefined;
  const values: string[] = [];
  for (const row of splitAt(words.slice(5, -1), ',')) {
    if (row[0] !== '{' || closing(row, 0) !== row.length - 1) return undefined;
    const cell = splitAt(row.slice(1, -1), ';')
      .map((member) => (member[0] === 'readonly' ? member.slice(1) : member))
      .find((member) => member[0] === column && member[1] === ':');
    const value = literalsIn(cell === undefined ? [] : [cell.slice(2)]);
    if (value === undefined) return undefined;
    values.push(...value);
  }
  return values.length === 0 ? undefined : values;
}

/** `type X = "a" | "b"` · `type X = keyof typeof L` · `const X : readonly [ "a" , "b" ]`. */
export function literalsOf(
  words: readonly string[],
  locals: readonly string[],
): ApiShape | undefined {
  if (words[0] === 'type') {
    const from = topLevel(words, '=', 2) + 1;
    if (from === 0) return undefined;
    const body = words.slice(from);
    const head = shortDigest(words.slice(0, from).join(' '));
    const column = tupleColumnOf(body, locals);
    if (column !== undefined) {
      return { kind: 'literals', head: shortDigest(words.join(' ')), values: set(column) };
    }
    if (body.length === 3 && body[0] === 'keyof' && body[1] === 'typeof') {
      const keys = localObjectKeys(locals, body[2] ?? '');
      return keys === undefined
        ? undefined
        : { kind: 'literals', head: shortDigest(words.join(' ')), values: set(keys) };
    }
    const values = literalsIn(splitAt(body, '|'));
    return values === undefined ? undefined : { kind: 'literals', head, values: set(values) };
  }
  if (words[0] === 'const' && words[2] === ':' && words[3] === 'readonly' && words[4] === '[') {
    if (closing(words, 4) !== words.length - 1) return undefined;
    const values = literalsIn(splitAt(words.slice(5, -1), ','));
    if (values === undefined) return undefined;
    return {
      kind: 'literals',
      head: shortDigest(words.slice(0, 4).join(' ')),
      values: set(values),
    };
  }
  return undefined;
}

/**
 * `const X : { … }`, and `const X : Readonly < { … } >` (what `Object.freeze({ … })` emits), its
 * locals folded into the heading as an interface's are. The bare form keeps the heading it always
 * had; the wrapper is part of the frozen form's, so moving between the two is a changed heading.
 */
export function constObjectOf(words: readonly string[], locals: string): ApiShape | undefined {
  if (words[0] !== 'const' || words[2] !== ':') return undefined;
  const frozen = words[3] === 'Readonly' && words[4] === '<' && words.at(-1) === '>';
  const open = frozen ? 5 : 3;
  if (words[open] !== '{') return undefined;
  if (closing(words, open) !== words.length - (frozen ? 2 : 1)) return undefined;
  if (frozen && closing(words, 4) !== words.length - 1) return undefined;
  return {
    kind: 'value',
    head: shortDigest([words.slice(0, open).join(' '), locals].join('\n')),
    members: membersOf(words.slice(open + 1, frozen ? -2 : -1)),
  };
}

const ACCESS = new Set(['static', 'protected', 'abstract']);

/** `name ( … ) : R` / `name ? < T > ( … ) : R` → the codes it has without each optional tail. */
function withoutOptionalTail(rest: readonly string[]): MemberCode[] {
  let open = rest[1] === '?' ? 2 : 1;
  if (rest[open] === '<') open = closing(rest, open) + 1;
  const close = rest[open] === '(' ? closing(rest, open) : -1;
  if (close === -1) return [];
  const params = splitAt(rest.slice(open + 1, close), ',');
  const codes: MemberCode[] = [];
  for (let keep = params.length - 1; keep >= 0; keep -= 1) {
    if (!paramOf(params[keep] ?? []).startsWith('?')) break;
    const kept = params.slice(0, keep).flatMap((param, at) => (at === 0 ? param : [',', ...param]));
    codes.push(memberOf([...rest.slice(0, open + 1), ...kept, ...rest.slice(close)])[1]);
  }
  return codes;
}

/** Each single-signature method of a body's members → its codes without each optional tail. */
export function shorterOf(
  body: readonly string[],
): Readonly<Record<string, readonly MemberCode[]>> | undefined {
  const shorter = new Map<string, MemberCode[]>();
  for (const member of splitAt(body, ';')) {
    const [key] = memberOf(member);
    if (key.startsWith('#')) continue;
    // An overload set's code is all of its signatures: no one shorter form is what it was.
    shorter.set(key, shorter.has(key) ? [] : withoutOptionalTail(member));
  }
  const methods = [...shorter].filter(([, codes]) => codes.length > 0);
  return methods.length === 0 ? undefined : Object.fromEntries(methods);
}

/** Each once-declared PROPERTY of a body whose type holds an optional member that may be new. */
export function leanerIn(body: readonly string[]): Readonly<Record<string, Leaner>> | undefined {
  const seen = new Map<string, Leaner | undefined>();
  for (const member of splitAt(body, ';')) {
    const [key] = memberOf(member);
    seen.set(key, seen.has(key) || key.startsWith('#') ? undefined : leanerMember(member));
  }
  const held = [...seen].filter((entry): entry is [string, Leaner] => entry[1] !== undefined);
  return held.length === 0 ? undefined : Object.fromEntries(held);
}

/** `const X = 32`, `= 0.5`, `= -7`: a number literal, as `tsc` writes a const read off its value. */
const NUMBER = /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/;

export function numberOf(words: readonly string[]): ApiShape | undefined {
  if (words[0] !== 'const' || words[2] !== '=' || !NUMBER.test(words.slice(3).join(''))) {
    return undefined;
  }
  return { kind: 'number', head: shortDigest(`const ${words[1] ?? ''} = <number>`) };
}

/** A string literal holding a line break, as `tsc` writes a const read off a template with none open. */
const SCRIPT = /^"(?:[^"\\]|\\.)*?\\n(?:[^"\\]|\\.)*"$/;

/** `const SQL_AUDIT_TABLE = "\ncreate table …"`: a DDL a caller hands on. One line stays a value. */
export function scriptOf(words: readonly string[]): ApiShape | undefined {
  if (words[0] !== 'const' || words[2] !== '=' || !SCRIPT.test(words.slice(3).join(' '))) {
    return undefined;
  }
  return { kind: 'script', head: shortDigest(`const ${words[1] ?? ''} = <script>`) };
}

/** A method's `name ( … ) : R` with its reviewed supertypes narrowed; property syntax never. */
function narrowedMethod(rest: readonly string[], binds: Binds): NarrowedCode | undefined {
  let open = rest[1] === '?' ? 2 : 1;
  if (rest[open] === '<') open = closing(rest, open) + 1;
  const close = rest[open] === '(' ? closing(rest, open) : -1;
  if (close === -1) return undefined;
  const narrowed = narrowedParams(splitAt(rest.slice(open + 1, close), ','), binds);
  if (narrowed === undefined) return undefined;
  const kept = narrowed.params.flatMap((param, at) => (at === 0 ? param : [',', ...param]));
  const member = [...rest.slice(0, open + 1), ...kept, ...rest.slice(close)];
  const shorter = withoutOptionalTail(member);
  return {
    code: memberOf(member)[1],
    of: narrowed.of.filter((one): one is string => one !== undefined),
    ...(shorter.length === 0 ? {} : { shorter }),
  };
}

/** Each single-signature METHOD of a body → its code with its reviewed supertypes narrowed. */
export function narrowedOf(
  body: readonly string[],
  binds: Binds,
): Readonly<Record<string, NarrowedCode>> | undefined {
  if (binds.size === 0) return undefined;
  const seen = new Map<string, NarrowedCode | undefined>();
  for (const member of splitAt(body, ';')) {
    const [key] = memberOf(member);
    if (key.startsWith('#')) continue;
    seen.set(key, seen.has(key) ? undefined : narrowedMethod(member, binds));
  }
  const methods = [...seen].filter(
    (entry): entry is [string, NarrowedCode] => entry[1] !== undefined,
  );
  return methods.length === 0 ? undefined : Object.fromEntries(methods);
}

/** `class X … { … }`: members keyed `static x` / `x`, private dropped, the constructor apart. */
export function classOf(words: readonly string[], locals: string): ApiShape | undefined {
  const at = words[0] === 'abstract' ? 1 : 0;
  if (words[at] !== 'class') return undefined;
  const open = topLevel(words, '{', at + 2);
  if (open === -1 || closing(words, open) !== words.length - 1) return undefined;
  const members: (readonly [string, MemberCode])[] = [];
  const ctors: ParamCode[][] = [];
  const shorter = new Map<string, MemberCode[]>();
  for (const member of splitAt(words.slice(open + 1, -1), ';')) {
    const prefix = member.filter((word, index) => index < 3 && ACCESS.has(word));
    const rest = member.slice(prefix.length);
    if (rest[0] === 'private' || rest[0]?.startsWith('#')) continue;
    if (rest[0] === 'constructor' && rest[1] === '(') {
      ctors.push(splitAt(rest.slice(2, closing(rest, 1)), ',').map(paramOf));
      continue;
    }
    const [key, code] = memberOf(rest);
    const name = prefix.includes('static') ? `static ${key}` : key;
    // An overload set's code is all of its signatures: no one shorter form is what it was.
    shorter.set(name, members.some(([one]) => one === name) ? [] : withoutOptionalTail(rest));
    members.push([name, code]);
  }
  const [ctor] = ctors;
  const methods = [...shorter].filter(([, codes]) => codes.length > 0);
  return {
    kind: 'class',
    head: shortDigest([words.slice(0, open).join(' '), locals].join('\n')),
    members: groupMembers(members),
    ...(ctors.length === 1 && ctor !== undefined ? { ctor } : {}),
    ...(methods.length === 0 ? {} : { shorter: Object.fromEntries(methods) }),
  };
}
