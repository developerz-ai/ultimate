// The rules a changed interface, object type or parameter list is judged by — the input-or-output
// unknown case: a new optional member or trailing parameter, a parameter that accepts more (a wider
// union, a new optional property of an object literal) are compatible, and nothing else is.
// `public-api-compat.ts` dispatches to these by shape kind.

import type { Leaner } from './public-api-leaner';
import { addedInside } from './public-api-leaner';
import type { ApiShape, MemberCode, ParamCode } from './public-api-shape';
import type { NarrowedCode } from './public-api-shape-kinds';
import { memberOf } from './public-api-shape-words';

export interface ApiSymbol {
  /** sha-256 (16 hex) of the normalised declaration. */
  readonly hash: string;
  /** Absent only in a format-1 lock, or an entry written before every declaration had a shape. */
  readonly shape?: ApiShape;
  /**
   * The lock's side only, between releases: the symbol as the lock's version SHIPPED it, when the
   * tree has changed it since — `null` when that release did not export it. The release is the
   * baseline (`releasedView`), so what is added or changed and undone before it ships breaks nothing.
   */
  readonly released?: ApiSymbol | null;
}

export type ApiChange =
  | { readonly kind: 'same' }
  | { readonly kind: 'compatible' | 'break'; readonly why: string };

export const breaks = (why: string): Exclude<ApiChange, { kind: 'same' }> => ({
  kind: 'break',
  why,
});

/** Own keys only: a member named `toString` is never `Object.prototype`'s. */
export const own = <T>(
  record: Readonly<Record<string, T>> | undefined,
  key: string,
): T | undefined => (record !== undefined && Object.hasOwn(record, key) ? record[key] : undefined);

export const quoted = (names: readonly string[]): string =>
  names.map((name) => `\`${name}\``).join(', ');

export const optional = (code: string): boolean => code.startsWith('?');
export const bare = (code: string): string => code.replace(/^\?/, '');

/**
 * `inherited` is what the tree's `extends` ancestors declare: a required member re-declared exactly
 * as a parent already requires it asks nothing new of a caller. Only the parent's CURRENT text is
 * known — a parent is judged as its own symbol, never through its child.
 */
export function members(
  before: Readonly<Record<string, MemberCode>>,
  after: Readonly<Record<string, MemberCode>>,
  inherited: Readonly<Record<string, { readonly code: MemberCode; readonly from: string }>> = {},
  consumedOnly = false,
  shorter: Readonly<Record<string, readonly MemberCode[]>> = {},
  narrowed: Readonly<Record<string, NarrowedCode>> = {},
  leaner: Readonly<Record<string, Leaner>> = {},
): ApiChange {
  const added: string[] = [];
  const built: string[] = [];
  const redeclared: string[] = [];
  const grown: string[] = [];
  for (const [name, was] of Object.entries(before)) {
    const now = own(after, name);
    const label = name.startsWith('#') ? 'an index or call signature' : `member \`${name}\``;
    if (now === undefined) return breaks(`${label} was removed`);
    if (optional(was) && !optional(now)) return breaks(`${label} became required`);
    if (!optional(was) && optional(now)) {
      return breaks(`${label} became optional, which code reading it does not expect`);
    }
    if (bare(was) !== bare(now)) {
      // A method whose recorded code is its current one minus optional trailing parameters: every
      // call still compiles, and an implementation taking fewer parameters still assigns.
      const reviewed = own(narrowed, name);
      if (reviewed !== undefined && (reviewed.code === was || reviewed.shorter?.includes(was))) {
        // A method's parameters are bivariant: an implementation still typed the narrower assigns.
        grown.push(`\`${name}\` takes a reviewed supertype where it took ${quoted(reviewed.of)}`);
        continue;
      }
      const inside = addedInside(
        own(leaner, name),
        (words) => bare(memberOf(words)[1]) === bare(was),
      );
      if (inside !== undefined) {
        // What the member hands a reader only gained optional members: the interface rule, one deeper.
        grown.push(`optional ${quoted(inside)} added inside \`${name}\``);
        continue;
      }
      if (!own(shorter, name)?.includes(was)) return breaks(`${label} changed its type`);
      grown.push(`optional trailing parameter(s) added to \`${name}\``);
    }
  }
  for (const [name, now] of Object.entries(after)) {
    if (own(before, name) !== undefined) continue;
    if (name.startsWith('#')) return breaks('an index or call signature was added');
    const parent = own(inherited, name);
    if (parent !== undefined && parent.code === now) {
      redeclared.push(`\`${name}\` re-declared as its parent \`${parent.from}\` requires it`);
      continue;
    }
    if (!optional(now)) {
      // `consumed-only` (`public-api-consumed.ts`): no app builds one, so none lacks the member.
      if (!consumedOnly) return breaks(`required member \`${name}\` was added`);
      built.push(name);
      continue;
    }
    added.push(name);
  }
  const listed = (names: readonly string[]): string =>
    names.map((name) => `\`${name}\``).join(', ');
  const lead =
    built.length > 0
      ? [`required ${listed(built)} added to an interface only the framework builds`]
      : redeclared.length > 0
        ? [redeclared.join(', ')]
        : [];
  const parts = [
    ...lead,
    ...grown,
    ...(added.length > 0 ? [`optional ${listed(added)} added`] : []),
  ];
  return {
    kind: 'compatible',
    why: parts.length === 0 ? 'members reordered or re-spelt only' : parts.join('; '),
  };
}

interface Param {
  readonly rest: boolean;
  readonly optional: boolean;
  readonly union: readonly string[];
  /** An object-literal type's members (`{a=code,b=?code}`); absent for any other type. */
  readonly object?: Readonly<Record<string, MemberCode>>;
}

function objectOf(type: string): Record<string, MemberCode> | undefined {
  if (!type.startsWith('{') || !type.endsWith('}')) return undefined;
  const body = type.slice(1, -1);
  const pairs = body === '' ? [] : body.split(',').map((pair) => pair.split('='));
  return Object.fromEntries(pairs.map(([name = '', code = '']) => [name, code]));
}

function param(code: ParamCode): Param {
  const rest = code.startsWith('...');
  const tail = rest ? code.slice(3) : code;
  const type = bare(tail);
  const object = objectOf(type);
  return {
    rest,
    optional: tail.startsWith('?'),
    union: type.split('|'),
    ...(object === undefined ? {} : { object }),
  };
}

/**
 * An object-literal parameter, judged as the input it is: what a caller passes must still be
 * accepted, so a new optional property is compatible and anything a passed object lacks is not.
 */
function objectParam(
  at: string,
  was: Param,
  now: Param,
): Exclude<ApiChange, { kind: 'same' }> | undefined {
  if (was.object === undefined || now.object === undefined) return undefined;
  for (const [name, code] of Object.entries(was.object)) {
    const next = own(now.object, name);
    if (next === undefined) return breaks(`${at} property \`${name}\` was removed`);
    if (bare(code) !== bare(next)) return breaks(`${at} property \`${name}\` changed its type`);
    if (optional(code) && !optional(next))
      return breaks(`${at} property \`${name}\` became required`);
  }
  for (const [name, code] of Object.entries(now.object)) {
    if (own(was.object, name) === undefined && !optional(code)) {
      return breaks(`${at} gained required property \`${name}\``);
    }
  }
  return { kind: 'compatible', why: `${at} accepts more properties` };
}

/** Every recorded property kept exactly, optionality included: the object only gained some. */
function onlyAdded(was: Param, now: Param): boolean {
  return Object.entries(was.object ?? {}).every(([name, code]) => own(now.object, name) === code);
}

/**
 * `implemented`: the parameters of a function type an app may implement rather than call. An
 * implementation must accept what is passed, so a parameter that accepts more — a wider union, a
 * property made optional, the parameter made optional — is a break there; a rename, a new optional
 * trailing parameter or a new optional property of an object parameter is not.
 */
export function params(
  before: readonly ParamCode[],
  after: readonly ParamCode[],
  implemented = false,
  narrowed: readonly (NarrowedCode | undefined)[] = [],
): ApiChange {
  const whys: string[] = [];
  const more = (at: string, what: string): ApiChange | undefined =>
    implemented
      ? breaks(`a function type an app may implement: ${at} changed (${what})`)
      : undefined;
  if (after.length < before.length) return breaks(`parameter ${after.length + 1} was removed`);
  for (const [index, code] of after.entries()) {
    const now = param(code);
    const at = `parameter ${index + 1}`;
    const recorded = before[index];
    if (recorded === undefined) {
      if (!now.optional && !now.rest) return breaks(`required ${at} was added`);
      whys.push(`optional ${at} added`);
      continue;
    }
    const reviewed = narrowed[index];
    if (!implemented && reviewed !== undefined && reviewed.code === recorded && code !== recorded) {
      // A called function: every argument of the narrower type is one of the wider.
      whys.push(`${at} takes a reviewed supertype of ${quoted(reviewed.of)}`);
      continue;
    }
    const was = param(recorded);
    if (was.rest !== now.rest) return breaks(`${at} changed between rest and single`);
    if (was.optional && !now.optional) return breaks(`${at} became required`);
    if (!was.optional && now.optional) {
      const broke = more(at, 'it became optional');
      if (broke !== undefined) return broke;
      whys.push(`${at} became optional`);
    }
    const object = objectParam(at, was, now);
    if (object?.kind === 'break') return object;
    if (object !== undefined) {
      if (JSON.stringify(was.object) !== JSON.stringify(now.object)) {
        // Only new OPTIONAL properties: an implementation typed by the recorded object still
        // takes the new one (its parameter is a supertype), as a new optional member is
        // compatible on an interface. A property made optional hands it `undefined`: a break.
        const broke = onlyAdded(was, now) ? undefined : more(at, 'it accepts more properties');
        if (broke !== undefined) return broke;
        whys.push(object.why);
      }
      continue;
    }
    const kept = was.union.every((one) => now.union.includes(one));
    if (!kept) return breaks(`${at} changed its type, or no longer accepts what it did`);
    if (now.union.length > was.union.length) {
      const broke = more(at, 'it accepts more');
      if (broke !== undefined) return broke;
      whys.push(`${at} accepts more`);
    }
  }
  return { kind: 'compatible', why: whys.length > 0 ? whys.join(', ') : 'parameters renamed only' };
}
