// What a client reads of an operation's 200: its schema, member by member, and the shape of the body
// around it. An action's output carries both facts in one file; a read's rows are published as
// their structure, so what 33.2.0 could not see there is told now and refused from the next major.

import { canonicalJson } from '@ultimat3/core';
import type { ManifestChange } from './diff-change';
import { deferred } from './diff-change';
import { diffOutput, diffRows } from './diff-rows';
import { INSTANT } from './diff-schema-read';
import type { ActionFact, QueryFact } from './schema';
import { withoutInstants } from './schema-answer';

type Changes = readonly ManifestChange[];

const breaks = (changes: Changes): boolean => changes.some((change) => change.kind === 'breaking');

/** Every reader but the typed client takes the members off the body, and they are under `data`. */
const flip = (enveloped: boolean): string =>
  enveloped
    ? 'the HTTP body is { data, records } now, where it was the answer itself: an entity row is in it'
    : 'the HTTP body is the answer itself now, where it was { data, records }: no entity row is left in it';

/** The one break that is the file's: a base that says what it did not is its repair. */
export const UNSAID =
  'it carries entity rows, and the committed x.manifest.json is too old to say if it did before: ' +
  'if not, the HTTP body is { data, records } now; not judged, so counted as breaking';

export function diffActionAnswer(path: string, before: ActionFact, after: ActionFact): Changes {
  const at = `${path}.output`;
  const output = diffOutput(at, before.output, after.output);
  if (before.records === undefined || after.records === undefined) {
    // A file from before the fact, whose reader called any changed output a break.
    const unsaid = after.records === true && output.length > 0 && !breaks(output);
    return unsaid ? [...output, { kind: 'breaking', path: at, detail: UNSAID }] : output;
  }
  if (before.records === after.records) return output;
  const detail = flip(after.records);
  // The same schema on both sides is a change no gate ever refused.
  const told = canonicalJson(before.output) === canonicalJson(after.output);
  return [...output, told ? deferred(at, detail) : { kind: 'breaking', path: at, detail }];
}

/** A change as `rows` tells it: an instant is a text there, and its place among the types moves. */
const asText = ({ path, detail }: ManifestChange): string =>
  [path, ...new Set(detail.replaceAll(INSTANT, 'string').split(' ').sort())].join(' ');

export function diffReadAnswer(path: string, before: QueryFact, after: QueryFact): Changes {
  const at = `${path}.rows`;
  const rows = rowChanges(at, withoutInstants(before.rows), withoutInstants(after.rows));
  // No `records` is a file from before these facts: a side with nothing on it is no evidence.
  if (before.records === undefined || after.records === undefined) return rows;
  const said = new Set(rows.filter(({ kind }) => kind === 'breaking').map(asText));
  const instants =
    before.rows === undefined || after.rows === undefined
      ? []
      : diffRows(at, before.rows, after.rows).filter(
          (change) => change.kind === 'breaking' && !said.has(asText(change)),
        );
  const single = after.single === true;
  return [
    ...rows,
    ...instants.map((change) => deferred(change.path, change.detail)),
    ...(before.records === after.records ? [] : [deferred(at, flip(after.records))]),
    ...((before.single === true) === single
      ? []
      : [
          deferred(
            at,
            single
              ? 'the HTTP body is one row now, where it was a list'
              : 'the HTTP body is a list now, where it was one row',
          ),
        ]),
  ];
}

/**
 * `rows` on `before` proves its writer knew the field, and `after` is always this build, so a row
 * gone from `after` is the published 200 falling back to `items: {}`: breaking, no version needed.
 * Absent on `before` is ambiguous (an older file, or newly declared) and only widens.
 */
function rowChanges(path: string, before: unknown, after: unknown): Changes {
  if (before !== undefined && after !== undefined) return diffRows(path, before, after);
  if (before === undefined && after === undefined) return [];
  return after === undefined
    ? [{ kind: 'breaking', path, detail: 'row no longer published; the 200 is untyped' }]
    : [{ kind: 'additive', path, detail: 'row published' }];
}
