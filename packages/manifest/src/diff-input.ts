// An input schema's change (`diffActions`, `diffQueries`, `diffJobs`): `breaking` where a payload
// the old schema accepted may be refused now, or mean something else, at the member it is about.

import type { ManifestChange } from './diff-change';
import { deferred } from './diff-change';
import type { GrownEnum } from './diff-input-passed';
import { grownEnums, onlyAddsOptionalMembers, refersAnywhere } from './diff-input-passed';
import { diffSchema } from './diff-schema';

type Changes = readonly ManifestChange[];

/** An action's or a query's: JSON, and the text of a URL or a form as well. */
export const diffInput = (path: string, before: unknown, after: unknown): Changes =>
  asPassed(path, before, after, diffSchema(path, before, after, 'input'));

/** A job's: JSON alone, and its sender may be long gone while the payload waits in the queue. */
export const diffPayload = (path: string, before: unknown, after: unknown): Changes =>
  asPassed(path, before, after, diffSchema(path, before, after, 'payload')).map((change) =>
    change.kind === 'breaking'
      ? { ...change, detail: `${change.detail}; a queued payload was written before` }
      : change,
  );

/**
 * What 33.2.0 passed is not refused before the next major: every break here is one it did not see,
 * so all of them wait. What it refused is judged by today's rule alone.
 */
function asPassed(path: string, before: unknown, after: unknown, changes: Changes): Changes {
  if (!changes.some((change) => change.kind === 'breaking')) return changes;
  if (onlyAddsOptionalMembers(before, after)) {
    return [{ kind: 'additive', path, detail: 'gained optional members' }];
  }
  const grown = grownEnums(path, before, after);
  if (grown === undefined) return changes;
  // The same words in another order.
  if (grown.length === 0) return [];
  if (refersAnywhere(before)) return changes;
  return changes.map((change) =>
    change.kind === 'breaking' ? deferred(change.path, wordsOf(change.path, grown)) : change,
  );
}

/**
 * The words that did it: of the lists at `path` or below it, or of all where none is. A change names
 * the variant it is in and a record's values, and a list's path has neither.
 */
function wordsOf(path: string, grown: readonly GrownEnum[]): string {
  const at = path.replace(/\[[^\]]+\]|\.\*/g, '');
  const below = grown.filter(
    (one) => one.path === at || one.path.startsWith(`${at}.`) || one.path.startsWith(`${at}[]`),
  );
  const added = (below.length === 0 ? grown : below).map(
    (one) => `${one.words.join(', ')} added at ${one.path}`,
  );
  const more = added.length > 3 ? ` (+${added.length - 3} more)` : '';
  return `${added.slice(0, 3).join('; ')}${more}; a value that holds it may be read by another variant of the union now`;
}
