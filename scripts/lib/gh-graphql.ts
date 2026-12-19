// The one reader of GitHub's GraphQL through an injectable `gh`: a JSON answer, the repository
// it names, and a connection's pages followed to the end — capped, and refused on a page that says
// more exist and names no cursor. Each caller keeps its own query documents and its own error code.

import type { RunResult } from './run';
import type { ScriptError } from './script-error';

export type Gh = (args: readonly string[]) => Promise<RunResult>;

/** The caller's own coded error for a cause: a module shared by two scripts mints no code. */
export type GhFailure = (cause: string) => ScriptError;

/** One page of a connection: GitHub's own maximum for `first:`/`last:`. */
export const PAGE = 100;
/** Pages of one connection, the first included; past them a pull request is judged by hand. */
export const MAX_PAGES = 50;

export const field = (value: unknown, ...path: string[]): unknown =>
  path.reduce<unknown>(
    (at, key) => (typeof at === 'object' && at !== null ? Reflect.get(at, key) : undefined),
    value,
  );
export const text = (value: unknown): string => (typeof value === 'string' ? value : '');
export const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

/** gh's answer as JSON, or the caller's error: a failed or non-JSON read is never read as empty. */
export async function ghJson(gh: Gh, args: readonly string[], fail: GhFailure): Promise<unknown> {
  const ran = await gh(args);
  if (!ran.ok)
    throw fail(`gh ${args[0] ?? ''} exited ${String(ran.code)}: ${ran.output.slice(0, 300)}`);
  // `run` joins stderr after stdout, and gh answers compact JSON on one line when piped.
  const line = ran.output.split('\n').find((candidate) => /^[[{]/.test(candidate)) ?? '';
  try {
    return JSON.parse(line);
  } catch {
    throw fail(`gh ${args[0] ?? ''} answered something that is not JSON`);
  }
}

/** The checkout's `owner/name`, as gh resolves it. */
export async function ghRepo(
  gh: Gh,
  fail: GhFailure,
): Promise<{ readonly owner: string; readonly name: string }> {
  const repo = text(
    field(await ghJson(gh, ['repo', 'view', '--json', 'nameWithOwner'], fail), 'nameWithOwner'),
  );
  const [owner, name] = repo.split('/');
  if (owner === undefined || name === undefined || owner === '' || name === '')
    throw fail(`gh named no repository (${repo})`);
  return { owner, name };
}

/** Which way a connection is read: backwards from the newest (`last:`) or forwards (`first:`). */
export type Direction = 'backward' | 'forward';

const PAGE_INFO = {
  backward: { more: 'hasPreviousPage', cursor: 'startCursor' },
  forward: { more: 'hasNextPage', cursor: 'endCursor' },
} as const;

export interface Paging {
  /** The connection's path in an answer, `data` first. */
  readonly at: readonly string[];
  readonly direction: Direction;
  /** The plural a refusal names: `threads`, `reviews`. */
  readonly what: string;
  /** Who a cap refusal is about: `#1782`. */
  readonly subject: string;
  readonly fail: GhFailure;
}

/** One page's nodes and the cursor to read the next by, `undefined` past the last. */
export function pageOf(
  answer: unknown,
  paging: Paging,
): { readonly nodes: readonly unknown[]; readonly cursor: string | undefined } {
  const connection = field(answer, ...paging.at);
  // No connection at all is a wrong number or no access: read as empty, it would judge nothing.
  if (typeof connection !== 'object' || connection === null)
    throw paging.fail(
      `a page carried no ${paging.what} for ${paging.subject} — wrong number, or no access`,
    );
  const how = PAGE_INFO[paging.direction];
  const nodes = list(field(connection, 'nodes'));
  if (field(connection, 'pageInfo', how.more) !== true) return { nodes, cursor: undefined };
  const cursor = text(field(connection, 'pageInfo', how.cursor));
  // Judging the rest unread is the #1765 failure.
  if (cursor === '')
    throw paging.fail(
      `a page of ${paging.what} says more exist and names no cursor to read them by`,
    );
  return { nodes, cursor };
}

/**
 * The pages after `first`, in read order, each fetched by `next(cursor)`: `MAX_PAGES` in all with
 * `first`, then refused — a cursor that never ends is judged by hand, never looped on. A cursor is
 * a string: pass it with `-f`, never `-F`, which reads a leading `@` as a file.
 */
export async function pagesAfter(
  first: unknown,
  paging: Paging,
  next: (cursor: string) => Promise<unknown>,
): Promise<(readonly unknown[])[]> {
  const pages: (readonly unknown[])[] = [];
  let page = pageOf(first, paging);
  for (let read = 1; page.cursor !== undefined; read += 1) {
    if (read >= MAX_PAGES)
      throw paging.fail(
        `${paging.subject} has more than ${String(MAX_PAGES * PAGE)} ${paging.what} — judge it by hand`,
      );
    page = pageOf(await next(page.cursor), paging);
    pages.push(page.nodes);
  }
  return pages;
}
