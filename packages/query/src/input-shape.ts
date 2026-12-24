// Single responsibility: what a read's `input:` may be, given that a read is projected to
// `GET /_x/query/<kebab>` and a query string is characters — and the route's half of that string,
// `searchInputOf`, which reads back what `searchOf` (`search-string.ts`) wrote.
//
// `client.ts` encoded a nested member as `JSON.stringify(item)` and skipped a `null`; the server's
// own route decodes with `coerceQuery`, which has no inverse for either — `case 'object'` hands
// the raw value back untouched and there is no `JSON.parse` on that path. So the typed client
// type-checked calls the server then answered `X_INPUT_INVALID` for, which is precisely the
// failure `client.ts`'s header claims to prevent ("a compile error in a Solid component rather
// than a 404 at runtime").
//
// The fix is the DECLARATION, not the encoder. Teaching `coerceQuery` to `JSON.parse` a string
// would make the one HTTP-boundary decoder invent structure for every surface that shares it —
// forms and route params included — against that file's own rule that it "never invents data";
// and a `null` SENTINEL would be a reserved string colliding with the legitimate value `"null"` —
// which is why `searchOf` names a null member under a reserved KEY instead. Refusing here means the
// client can never encode something the server rejects, because such an input cannot be written.

import { renderCauseValue } from '@ultimat3/core';
import { coerceQuery, type SchemaNode, tryIntrospect } from '@ultimat3/schema';
import { DOWNLOAD_GRANT_PARAM } from './download-token';
import { QueryInputInvalidError, QueryInputUnencodableError } from './errors';
import { PAGE_CONTROL_KEYS, type SearchValues } from './page-controls';
import { EMPTY_NAMES, NULL_NAMES } from './search-string';

/** Node kinds whose value is a structure, not characters. `money` is `{ minor, currency }`. */
const STRUCTURAL = new Set(['object', 'record', 'money', 'json']);

/**
 * The first key this input could not put on a wire, or `undefined`. One key, not a list: a fix
 * line names one edit, and the next declaration attempt reports the next key.
 */
function unencodable(node: SchemaNode): string | undefined {
  for (const [key, child] of Object.entries(node.properties ?? {})) {
    // The route reads `_first` and `_after` OFF the search string before the schema sees it, so a
    // declaration naming either is a field no request can ever fill — refused where it is written,
    // exactly like a nested object, and for the same reason: the wire cannot carry it.
    if (PAGE_CONTROL_KEYS.includes(key)) {
      return `${key} is reserved — the route reads it as a page control (see query.page())`;
    }
    if (key === DOWNLOAD_GRANT_PARAM) {
      return `${key} is reserved — a download's route reads it as the signed token (see query.url())`;
    }
    if (key === EMPTY_NAMES || key === NULL_NAMES) {
      return `${key} is reserved — the route reads it as the names of the members sent as ${key === EMPTY_NAMES ? '[]' : 'null'}`;
    }
    // Required AND nullable: a client built before `_null` sends nothing for a `null`, and absence
    // is what the far side then sees — so the value its caller chose fails validation on arrival.
    // Optional or defaulted, that client's absence is the schema's own answer.
    if (child.nullable === true && child.optional !== true && child.hasDefault !== true) {
      return `${key} is nullable and required`;
    }
    const kind = structuralKind(child);
    if (kind !== undefined) return `${key} is a ${kind}`;
  }
  return undefined;
}

/** The structural kind inside a member, through an array or a union. */
function structuralKind(node: SchemaNode): string | undefined {
  if (STRUCTURAL.has(node.kind)) return node.kind;
  if (node.kind === 'array' && node.items !== undefined) return structuralKind(node.items);
  if (node.kind === 'union') {
    for (const member of node.anyOf ?? []) {
      const kind = structuralKind(member);
      if (kind !== undefined) return kind;
    }
  }
  return undefined;
}

/**
 * Refused at `query()`, which is the first import of the authoring file — the same place
 * `@ultimat3/schema` refuses a `discriminatedUnion` it could never route, and for the same reason:
 * the declaration is wrong for every input, so the earliest honest moment is where it is written.
 *
 * A schema this package cannot introspect is left alone rather than guessed at: `tryIntrospect`
 * answering `undefined` means a foreign Standard Schema, and refusing one would make the seam
 * `configureSchemaProvider` exists for unusable.
 */
export function assertEncodableInput(input: unknown): void {
  const node = tryIntrospect(input);
  if (node === undefined) return;
  if (node.kind !== 'object') {
    // `searchOf` answers `''` for anything that is not a plain object, so the server receives no
    // arguments at all — a read declared this way is called with an input nothing ever carries.
    throw new QueryInputUnencodableError(`the input is a ${node.kind}, not an object`);
  }
  const offender = unencodable(node);
  if (offender !== undefined) throw new QueryInputUnencodableError(offender);
}

/**
 * The route's half of `searchOf`: the string's values coerced toward the schema, then every member
 * named by `_empty` or `_null` put back as the `[]` or `null` its caller wrote. The names are not
 * judged here — a member that takes neither, or that no schema declares, is the schema's to refuse,
 * exactly as the same value from an in-process call is.
 *
 * A member sent BOTH ways is refused and never resolved: whichever won, the other half of the URL
 * asked for a different read.
 */
export function searchInputOf(
  query: string,
  schema: unknown,
  values: SearchValues,
): Record<string, unknown> {
  const sent: Record<string, string | readonly string[] | undefined> = Object.create(null);
  for (const [key, value] of Object.entries(values)) {
    if (key !== EMPTY_NAMES && key !== NULL_NAMES) sent[key] = value;
  }
  // No prototype, for `coerceQuery`'s own reason: the names assigned below are the caller's, and
  // `_null=__proto__` on a literal would be a setter instead of a key the schema refuses.
  const out: Record<string, unknown> = Object.assign(
    Object.create(null) as Record<string, unknown>,
    coerceQuery(schema, sent),
  );
  for (const control of [EMPTY_NAMES, NULL_NAMES]) {
    for (const name of [values[control] ?? []].flat()) {
      if (Object.hasOwn(out, name)) {
        throw new QueryInputInvalidError(
          query,
          `${control} names ${renderCauseValue(name)}, which the same search string also sends another way — send it once`,
        );
      }
      out[name] = control === NULL_NAMES ? null : [];
    }
  }
  fillAbsentArrays(schema, out);
  return out;
}

/**
 * A REQUIRED array nobody sent can only be the empty one: a client built before `_empty` sends
 * nothing for `[]`, and left absent it fails validation, on a call that client accepted.
 *
 * Required only. An optional or defaulted array already has a meaning for absence, and it is the
 * schema's: `[]` there would overwrite a declared default with a value the caller never wrote.
 */
function fillAbsentArrays(schema: unknown, out: Record<string, unknown>): void {
  for (const [key, child] of Object.entries(tryIntrospect(schema)?.properties ?? {})) {
    if (child.kind !== 'array' || child.optional === true || child.hasDefault === true) continue;
    if (!Object.hasOwn(out, key)) out[key] = [];
  }
}
