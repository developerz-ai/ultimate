// What proves a database is a test template of ours, so that something may drop it (#1886): a name
// of a template's shape AND a comment on that very database, written only by the acquire that
// created it. A template found already there, made by hand or by an older version, is never marked.

import { literal as quoted } from '@ultimat3/db';

/** What the comment opens with; its fields follow as JSON. A format: other versions read it. */
export const TEMPLATE_MARK = 'ultimate:test-template:';

export interface TemplateMark {
  /** The database the mark was written on: a rename keeps the comment, and no longer matches it. */
  readonly name: string;
  /** Its oid, which no copy on this server shares: a dump carries the comment, new name and all. */
  readonly oid: string;
  /** The server's own identity: two fresh servers give their first database the same oid. */
  readonly server: string;
  /** The server's time of that use, in UTC, and the same in milliseconds. */
  readonly used: string;
  readonly usedMs: number;
}

/**
 * A migration set in a name: 8 or more hex characters that go from digit to letter or back three
 * times or more. A word never does, a word with a number once, `20dec2026` or `face2face` twice.
 * A hash of 16 does in 98 of 100, one of 8 in 70; the rest wait for `x clean`.
 */
const HASH = /^(?=[0-9a-f]{8,}$)(?:\d+[a-f]+\d+[a-f]|[a-f]+\d+[a-f]+\d)/i;
const TEMPLATE_WORD = /^(?:tests?|templates?|tpl)$/i;
const BETWEEN = /([^0-9A-Za-z]+)/;
const USED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/** The name with each hash in it folded: what the templates of one app's migration sets share. */
export const templateFamily = (name: string): string =>
  name
    .split(BETWEEN)
    .map((part) => (HASH.test(part) ? '*' : part))
    .join('');

/** `app_dev` is a name a person may work in one day, so a template called that is never marked. */
export const isTemplateName = (name: string): boolean =>
  name.split(BETWEEN).some((part) => HASH.test(part) || TEMPLATE_WORD.test(part));

export const identifier = (name: string): string => `"${name.replaceAll('"', '""')}"`;
/** `text` as a SQL string, by the one escape the framework has. */
export const literal = (text: string): string => quoted(text).text;

/** A row's comment read as the mark of that very database; `undefined` for all else, proving nothing. */
export function readMark(row: Readonly<Record<string, unknown>>): TemplateMark | undefined {
  const { name, oid, server, mark: comment } = row;
  if (typeof name !== 'string' || !isTemplateName(name)) return undefined;
  if (typeof oid !== 'string' || typeof server !== 'string') return undefined;
  if (typeof comment !== 'string' || !comment.startsWith(TEMPLATE_MARK)) return undefined;
  let fields: unknown;
  try {
    fields = JSON.parse(comment.slice(TEMPLATE_MARK.length));
  } catch {
    return undefined;
  }
  if (typeof fields !== 'object' || fields === null) return undefined;
  const { name: marked, oid: of, server: on, used } = fields as Readonly<Record<string, unknown>>;
  if (marked !== name || of !== oid || on !== server) return undefined;
  if (typeof used !== 'string' || !USED.test(used)) return undefined;
  const usedMs = Date.parse(used);
  return Number.isFinite(usedMs) ? { name, oid, server, used, usedMs } : undefined;
}

/** The comment that says it, on the database it names. */
export const markSql = ({ name, oid, server, used }: Omit<TemplateMark, 'usedMs'>): string =>
  `COMMENT ON DATABASE ${identifier(name)} IS ${literal(`${TEMPLATE_MARK}${JSON.stringify({ name, oid, server, used })}`)}`;

/**
 * What a mark is read from and written with, for the row `d` of `pg_database`. The clock is the
 * SERVER's: a test process's is frozen, and two machines' differ. A role that may not read the
 * server's identity gets no row at all, so it marks nothing and finds nothing to drop.
 */
export const MARKED_COLUMNS = `d.datname::text AS name, d.oid::text AS oid,
  (SELECT system_identifier::text FROM pg_control_system()) AS server,
  shobj_description(d.oid, 'pg_database') AS mark,
  to_char(clock_timestamp() AT TIME ZONE 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS now`;
