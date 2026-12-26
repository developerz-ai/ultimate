// Single responsibility: what an equality operand on a `json()` column asks for, as the text
// Postgres parses, and whether a stored value is that. `=` on `jsonb` compares values: keys in any
// order, numbers by amount, an array in its own order. One rule for both drivers.

import { canonicalJson, logger } from '@ultimat3/core';
import { canonicalDecimal } from './numeric-compare';
import { asStored, hasNul } from './storable-text';

/** `jsonb` keeps its strings as `text`: no NUL, no half of a surrogate pair. */
const storable = (text: string): boolean => !hasNul(text) && asStored(text) === text;

/** `JSON.rawJSON('9007199254740993')`: ES2025, and in no declared `JSON` yet. */
const isRawJson = (part: unknown): part is { readonly rawJSON: string } =>
  (JSON as unknown as { readonly isRawJSON: (value: unknown) => boolean }).isRawJSON(part);

/**
 * `new Number(5)` as the value `JSON.stringify` writes of it, by its own steps: a number and a
 * string are converted, so their overrides count, and a boolean is the one it holds.
 */
const unboxed = (part: unknown): unknown => {
  if (part instanceof Number) return +part;
  if (part instanceof String) return String(part);
  return part instanceof Boolean ? Boolean.prototype.valueOf.call(part) : part;
};

/**
 * An object of some class that JSON writes as `{}`: a `RegExp`, a `Promise`. A `Map` and a `Set` are
 * two whatever properties they carry: `{ b: 2 }` is not what a `Map` with a `b` holds. So is a boxed
 * bigint, which JSON refuses. One with a `toJSON` of its own never gets here, its answer does.
 */
const writesNothing = (part: object): boolean => {
  if (part instanceof Map || part instanceof Set || part instanceof BigInt) return true;
  const kind: unknown = Object.getPrototypeOf(part);
  const plain = kind === Object.prototype || kind === null || Array.isArray(part);
  return !plain && Object.keys(part).length === 0;
};

/**
 * What `JSON.stringify` drops, or writes as `null` or `{}`, without a word: the operand would ask for
 * another value than the caller named. A KEY holding `undefined` is none of these: no JSON has that
 * key, and an insert leaves it out too. A key whose value's `toJSON` answers `undefined` is one: the
 * caller did name a value there (`textOf`, which still has the holder).
 */
const isLost = (part: unknown, listed: boolean): boolean =>
  typeof part === 'function' ||
  typeof part === 'symbol' ||
  (typeof part === 'number' && !Number.isFinite(part)) ||
  (listed && part === undefined) ||
  (typeof part === 'object' && part !== null && writesNothing(part));

/**
 * A list or an object as its properties are NOW, by the reads `JSON.stringify` makes: a list by its
 * length and indexes, never by its iterator. A getter is asked here and nowhere else.
 */
const copyOf = (part: object): object => {
  const from = part as Readonly<Record<string, unknown>>;
  return Array.isArray(part)
    ? Array.from({ length: part.length }, (_, at): unknown => part[at])
    : Object.fromEntries(Object.keys(from).map((key) => [key, from[key]]));
};

/**
 * Hands `JSON.stringify` a copy of each list and object it comes to, which it and the judge then
 * read. `undefined` for one that is inside itself: the copies hide that from `JSON.stringify`.
 */
const readingOnce = () => {
  const path: { readonly copy: object; readonly from: object }[] = [];
  const within = new Set<object>();
  return (holder: unknown, part: unknown): unknown => {
    if (typeof part !== 'object' || part === null) return part;
    for (let last = path.at(-1); last !== undefined && last.copy !== holder; last = path.at(-1)) {
      within.delete(last.from);
      path.pop();
    }
    if (within.has(part)) return undefined;
    const copy = copyOf(part);
    path.push({ copy, from: part });
    within.add(part);
    return copy;
  };
};

/**
 * The value as JSON text, or `undefined` when no `jsonb` holds it. `whole` is an OPERAND's rule:
 * nothing the caller named may be lost on the way, and a getter is asked once, so what is judged
 * here is what is sent.
 */
const textOf = (value: unknown, whole = false): string | undefined => {
  let held = true;
  const read = readingOnce();
  const judge = function (this: unknown, key: string, given: unknown): unknown {
    // Written as it stands, by `JSON.stringify` alone.
    if (isRawJson(given)) {
      if (spelledBy(given.rawJSON)?.held !== true) held = false;
      return given;
    }
    const part = unboxed(given);
    if (!storable(key) || (typeof part === 'string' && !storable(part))) held = false;
    if (whole && isLost(part, Array.isArray(this))) held = false;
    // `toJSON` has made `null` of an invalid date by now, or nothing at all of another value; the
    // holder still has what the caller wrote.
    const before = (this as Readonly<Record<string, unknown>>)[key];
    if (whole && part === null && before instanceof Date) held = false;
    if (whole && part === undefined && before !== undefined) held = false;
    if (!whole) return part;
    // Once refused, nothing below is asked for its value.
    const copy = held ? read(this, part) : null;
    if (copy === undefined && part !== undefined) held = false;
    return copy;
  };
  try {
    const text = JSON.stringify(value, judge);
    return held ? text : undefined;
  } catch {
    // A bigint and a cycle have no JSON: that is the answer, and the caller refuses it.
    return undefined;
  }
};

/**
 * An operand as JSON text, for equality and containment alike: `{ a: () => 1 }` is not `{}`, which
 * every object contains.
 */
export const jsonText = (asked: unknown): string | undefined => textOf(asked, true);

/** `JSON.parse` hands each number's own digits over: ES2025, in every Bun this package runs on. */
type SourceReviver = (key: string, part: unknown, at: { readonly source?: string }) => unknown;
const parsedBy = (text: string, reviver: SourceReviver): unknown =>
  JSON.parse(text, reviver as (key: string, part: unknown) => unknown);

/** `numeric` holds 131,072 digits before the point and 16,383 after it; `22003` past either. */
const fitsNumeric = (source: string): boolean => {
  const [mantissa = '', exponent = '0'] = source.toLowerCase().split('e');
  const [whole = '', fraction = ''] = mantissa.replace('-', '').split('.');
  const leading = (whole + fraction).search(/[1-9]/);
  const before = leading === -1 ? 0 : whole.length + Number(exponent) - leading;
  return before <= 131_072 && fraction.length - Number(exponent) <= 16_383;
};

interface Spelled {
  readonly text: string;
  /** Whether a `jsonb` holds the value: `"\u0000"` is JSON text, and Postgres refuses it. */
  readonly held: boolean;
}

/**
 * What a string spells when it is JSON text itself: `{"a":1}` for `'{"a":1}'`. `JSON.stringify(value)`
 * was the only operand Postgres answered before the value itself was, so it still finds that value.
 * Removed in 34.0.0: a string is then only that string.
 */
const spelledBy = (value: unknown): Spelled | undefined => {
  if (typeof value !== 'string') return undefined;
  let fits = true;
  try {
    const parsed = parsedBy(value, (_key, part, { source }) => {
      if (typeof part === 'number' && !fitsNumeric(source ?? String(part))) fits = false;
      return part;
    });
    return { text: value, held: fits && textOf(parsed) !== undefined };
  } catch (error) {
    // Not JSON text, so the string is only itself. Text nested past the stack is JSON all the same.
    return error instanceof SyntaxError ? undefined : { text: value, held: false };
  }
};

/** A number by its digits, as `numeric` holds it: a JS number rounds past 2^53. */
const tagged: SourceReviver = (_key, part, { source }) => {
  if (typeof part === 'string') return `s${part}`;
  if (typeof part !== 'number') return part;
  const digits = source ?? String(part);
  // `0e5000` is zero, and `canonicalDecimal` reads no exponent that long.
  if (/^-?[0.]+(?:e|$)/i.test(digits)) return 'n0';
  return `n${canonicalDecimal(digits) ?? digits}`;
};

/** One spelling per `jsonb` value: equal keys are what Postgres calls equal. */
const keyOfText = (text: string): string => canonicalJson(parsedBy(text, tagged));

/**
 * An operand that was judged, as the text it was judged by. `toJSON` may answer another value the
 * next time, so nothing reads the caller's own again: a `neq` would compare with what nobody judged.
 * Its key is made once, however many rows are compared with it, and the text it is made of never
 * changes.
 */
export class JudgedJson {
  readonly text: string;
  private keyed: string | undefined;
  constructor(text: string) {
    this.text = text;
  }
  get key(): string {
    this.keyed ??= keyOfText(this.text);
    return this.keyed;
  }
}

/**
 * The one `jsonb` an equality operand asks for, as text; `undefined` when nothing holds it. A string
 * that is JSON text asks for the value it spells and NEVER for that very string, not beside the value
 * and not in place of one no `jsonb` holds: a filtered delete would reach rows it never did.
 */
export const jsonOperand = (asked: unknown): string | undefined => {
  if (asked instanceof JudgedJson) return asked.text;
  const spelled = spelledBy(asked);
  if (spelled === undefined) return jsonText(asked);
  return spelled.held ? spelled.text : undefined;
};

/**
 * A value as an operand that asks for that value and is no text a caller wrote: the string `'5'` is
 * the JSON string, which a row holds beside the number.
 */
export const literalJson = (value: unknown): unknown => {
  const text = jsonText(value);
  return text === undefined ? value : new JudgedJson(text);
};

/** The key of a stored value; `undefined` for one Postgres could not have stored. */
export const jsonKey = (held: unknown): string | undefined => {
  const text = textOf(held);
  return text === undefined ? undefined : keyOfText(text);
};

/** The key of what an operand asks for; `undefined` for one no row equals. */
export const jsonOperandKey = (asked: unknown): string | undefined => {
  if (asked instanceof JudgedJson) return asked.key;
  const text = jsonOperand(asked);
  return text === undefined ? undefined : keyOfText(text);
};

export const sameJson = (held: unknown, asked: unknown): boolean => {
  const stored = jsonKey(held);
  const wanted = jsonOperandKey(asked);
  return stored !== undefined && stored === wanted;
};

const said = new Set<string>();

/**
 * The value to pass for the text `null`, under each operator: `null` itself is the NULL test there.
 * Only JSON's `null` is contained by JSON's `null`, and no operator excludes that, so `neq` keeps its
 * own and is handed an object whose JSON is `null`.
 */
const jsonNullCall = (property: string, op: string): string => {
  const none = '{ toJSON: () => null }';
  if (op === 'eq') return `'${property}', 'contained-by', null`;
  return `'${property}', '${op}', ${op === 'in' ? `[${none}]` : none}`;
};

/** Once per column, and only for a string that is JSON text. The call it prints keeps the operator. */
export const sayJsonText = (entity: string, property: string, op: string, asked: unknown): void => {
  const column = `${entity}.${property}`;
  const spelled = said.has(column) ? undefined : spelledBy(asked);
  if (spelled === undefined) return;
  said.add(column);
  logger.warn('entity.json.text_operand', {
    column,
    cause: `a filter on ${column} compares it with a string that is JSON text, which finds the value the text spells and not that very string; 34.0.0 finds the string only`,
    fix:
      spelled.text.trim() === 'null'
        ? `db.${entity}.andWhere(${jsonNullCall(property, op)})   // JSON's null; '${op}' with null itself is SQL NULL`
        : `db.${entity}.andWhere('${property}', '${op}', ${op === 'in' ? '[{ a: 1 }]' : '{ a: 1 }'})   // the value itself, never JSON.stringify(value); a string the row holds, such as '5', is asked for as '"5"' until 34.0.0`,
  });
};

/** Test seam: every column is said again. */
export const resetJsonTextNotices = (): void => said.clear();
