// The registry lists `merge-drivers` could not lay out one entry per line without moving the app's
// own text: a comment beside entries, two entries to a row, a list held in a variable. Each is named,
// since two branches that both add to it still conflict.

import { apiListsOf } from '../api-registration';
import { API_INDEX } from '../app-root';
import { ROLES_FILE } from '../permission-grants';
import { REGISTRY_LINE_COMMENT } from '../registry-lines';
import { maskOf, readList } from '../source-list-edit';

const API_LISTS = ['actions', 'queries', 'jobs', 'tasks'] as const;
const ROLE_LISTS = /\bdefinePermissions\(\s*\[|\bgrants\s*:\s*\[/g;
/** The two registries that are an object, a row per entry once it is broken over lines. */
const OBJECTS = /\bdefineExercise\(\s*\{|\bconst entities\s*=\s*\{/;

/** The text of the list or object opening at `open`; undefined when it cannot be read. */
const spanAt = (source: string, masked: string, open: number): string | undefined => {
  const list = readList(source, masked, open);
  return list === undefined ? undefined : source.slice(list.open, list.close + 1);
};

const NOT_MOVED = 'could not be laid out one entry per line without moving your own text';

/** Why part of `source`, the registry at `path` as the codemod leaves it, still merges by hand. */
export function unrestated(path: string, source: string): string | undefined {
  const masked = maskOf(source);
  const holds = (open: number): boolean =>
    spanAt(source, masked, open)?.includes(REGISTRY_LINE_COMMENT) === true;
  if (path === API_INDEX) {
    const lists = apiListsOf(source);
    if (lists === undefined) {
      // An index that calls no defineApi registers by being imported: no branch adds an entry to it.
      return /\bdefineApi\(/.test(masked)
        ? 'it holds no defineApi({ actions: […] }) call written out here'
        : undefined;
    }
    const left = API_LISTS.filter((key) => {
      const list = lists(key);
      return list === undefined || !holds(list.open);
    });
    return left.length === 0
      ? undefined
      : `its ${left.join(', ')} list${left.length === 1 ? '' : 's'} ${NOT_MOVED}`;
  }
  if (path === ROLES_FILE) {
    const left = [...masked.matchAll(ROLE_LISTS)].filter(
      (found) => !holds(found.index + found[0].length - 1),
    );
    return left.length === 0
      ? undefined
      : `${String(left.length)} list${left.length === 1 ? '' : 's'} of permissions ${NOT_MOVED}`;
  }
  const object = OBJECTS.exec(masked);
  if (object === null) return undefined;
  const span = spanAt(source, masked, object.index + object[0].length - 1);
  return span === undefined || !span.includes('\n') ? 'its entries are all on one line' : undefined;
}
