// What a client reads of an operation's 200: its schema, member by member, and the shape of the body
// around it. An action's output carries both facts in one file; a read's rows are published as
// their structure, and the envelope, the one row, the instants and what a record holds stand beside it.

import type { ManifestChange } from './diff-change';
import { diffOutput, diffRows } from './diff-rows';
import type { ActionFact, QueryFact } from './schema';
import { withoutInstants } from './schema-answer';

type Changes = readonly ManifestChange[];

const breaks = (changes: Changes): boolean => changes.some((change) => change.kind === 'breaking');

const broken = (path: string, detail: string): ManifestChange => ({
  kind: 'breaking',
  path,
  detail,
});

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
    return unsaid ? [...output, broken(at, UNSAID)] : output;
  }
  if (before.records === after.records) return output;
  return [...output, broken(at, flip(after.records))];
}

export function diffReadAnswer(path: string, before: QueryFact, after: QueryFact): Changes {
  const at = `${path}.rows`;
  // No `records` is a file from before these facts: a side with nothing on it is no evidence.
  if (before.records === undefined || after.records === undefined) {
    return rowChanges(at, withoutInstants(before.rows), withoutInstants(after.rows));
  }
  const single = after.single === true;
  return [
    ...rowChanges(at, before.rows, after.rows),
    ...(before.records === after.records ? [] : [broken(at, flip(after.records))]),
    ...((before.single === true) === single
      ? []
      : [
          broken(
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
    ? [broken(path, 'row no longer published; the 200 is untyped')]
    : [{ kind: 'additive', path, detail: 'row published' }];
}
