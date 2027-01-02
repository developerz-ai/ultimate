// Single responsibility: which calls a bare read may make and still go unframed. An allow-list, so
// a built-in that runs SQL from text (`query_to_xml`, `ts_stat`) or reads a setting
// (`current_setting`) is framed unlisted. An app function of a listed name is caught apart, by
// `RowSecurityReach.guarded`.

import { stripSqlNoiseKeepingIdentifiers } from './sql-noise';

/** How many texts in turn are never read twice: more than an app sends. */
const TEXTS_KEPT = 1_024;
/** Past this many characters a text is read each time: a write of many rows, rarely sent twice alike. */
const LONGEST_KEPT = 4_096;

/**
 * `read`, run once for a text and not each time the text is sent: a repository sends the same few
 * hundred over and over, and reading one costs 50 to 150 µs. So `read` may depend on the text alone;
 * who sends it, and under which reading of the catalog, is asked on every send. At most twice `kept`
 * are held, in two halves: a full one pushes out the one before it, and a text still in use moves over.
 */
export function oncePerText<T extends NonNullable<unknown>>(
  read: (text: string) => T,
  kept = TEXTS_KEPT,
): (text: string) => T {
  let recent = new Map<string, T>();
  let older = new Map<string, T>();
  return (text) => {
    const known = recent.get(text);
    if (known !== undefined) return known;
    const answer = older.get(text) ?? read(text);
    if (text.length > LONGEST_KEPT) return answer;
    if (recent.size >= kept) {
      older = recent;
      recent = new Map();
    }
    recent.set(text, answer);
    return answer;
  };
}

/** Built-ins that compute from their arguments alone: no table, no setting, no SQL text. */
const PURE_CALLS =
  'count sum min max avg coalesce nullif greatest least lower upper length char_length ' +
  'octet_length trim btrim ltrim rtrim substring substr position replace concat concat_ws left ' +
  'right abs round floor ceil ceiling mod power sqrt now date_trunc date_part to_char ' +
  'make_interval age array_agg array_length array_position cardinality string_agg json_agg ' +
  'jsonb_agg json_build_object jsonb_build_object json_build_array jsonb_build_array ' +
  'json_object_agg jsonb_object_agg to_json to_jsonb jsonb_array_length jsonb_typeof bool_and ' +
  'bool_or every row_number rank dense_rank lag lead first_value last_value md5 encode decode';

/** Keywords a `(` follows that open a list or a subquery, never a call. */
const KEYWORDS =
  'select from where and or not in exists any all some values over filter within as on using ' +
  'join lateral when then else is between like ilike returning by having limit offset distinct ' +
  'union intersect except array row cast interval extract conflict group set sets rollup cube ' +
  'materialized';

export const UNFRAMED_CALLS: ReadonlySet<string> = new Set([
  ...PURE_CALLS.split(' '),
  ...KEYWORDS.split(' '),
]);

/**
 * Built-ins that read or change data, never how a name resolves: no SQL from text, no setting
 * written, no relation created. A raw write calling only these and the pure ones leaves its
 * session as it found it (`row-secure-client.ts`'s temporary-relation guard).
 */
const SESSION_INERT_CALLS =
  'pg_notify nextval currval setval lastval gen_random_uuid random clock_timestamp ' +
  'statement_timestamp transaction_timestamp current_setting pg_advisory_lock pg_advisory_unlock ' +
  'pg_advisory_xact_lock pg_try_advisory_lock pg_try_advisory_xact_lock pg_advisory_lock_shared ' +
  'pg_advisory_unlock_shared pg_advisory_xact_lock_shared hashtext hashtextextended unnest ' +
  'array_remove array_append array_prepend array_cat sign div to_regclass has_function_privilege ' +
  'has_table_privilege pg_logical_emit_message websearch_to_tsquery plainto_tsquery to_tsquery ' +
  'to_tsvector ts_rank setweight jsonb_set jsonb_insert jsonb_strip_nulls generate_series ' +
  'to_timestamp date_bin pg_backend_pid uuid_hash uuid_hash_extended percentile_cont ' +
  'percentile_disc mode json_to_record jsonb_to_record json_to_recordset jsonb_to_recordset ' +
  'json_array_elements jsonb_array_elements json_array_elements_text jsonb_array_elements_text ' +
  'json_each jsonb_each json_each_text jsonb_each_text json_object_keys jsonb_object_keys';

const SESSION_INERT: ReadonlySet<string> = new Set([
  ...UNFRAMED_CALLS,
  ...SESSION_INERT_CALLS.split(' '),
]);

/**
 * What a name and its `(` follow when they are a relation and its columns, or, after `::`, a type
 * and its size.
 */
const NO_CALL_LEADS: ReadonlySet<string> = new Set([
  'into',
  'copy',
  'as',
  'with',
  'recursive',
  '::',
]);

/** What a parenthesis opens with when it is a query: the name after its `)` is its alias. */
const QUERIES: ReadonlySet<string> = new Set(['select', 'values', 'with']);

/** One token at a time, each consumed once: a quoted identifier, a word, a cast, or a character. */
const TOKEN = /"(?:[^"]|"")*"?|[A-Za-z_][A-Za-z0-9_$]*|::|\s+|[\s\S]/y;

/** One call the text makes: its name lowercased, and whether a schema qualified it. */
export interface CallMade {
  readonly name: string;
  readonly qualified: boolean;
}

/**
 * Every call `scanned` (literals and comments blanked) makes, in order. One pass, linear: a name is
 * a call when the next token that is not whitespace is `(`, unless what came before it makes that a
 * column list (`insert into t (id)`, `as u(id)`, `(values (1)) v(id)`) or a size (`::numeric(10,2)`).
 */
export function callsIn(scanned: string): readonly CallMade[] {
  const made: CallMade[] = [];
  let name: string | undefined;
  let qualified = false;
  let lead = '';
  let previous = '';
  /** The first word in each parenthesis still open, and in the one closed last. */
  const opened: string[] = [];
  let closed = '';
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < scanned.length) {
    const token = TOKEN.exec(scanned)?.[0] ?? '';
    if (/^\s/.test(token)) continue;
    if (token === '(' && name !== undefined && !NO_CALL_LEADS.has(lead)) {
      made.push({ name, qualified });
    }
    if (token === '(') opened.push('');
    else if (token === ')') closed = opened.pop() ?? '';
    else if (previous === '(') opened[opened.length - 1] = token.toLowerCase();
    const word = token.startsWith('"') ? token.slice(1, -1).replaceAll('""', '"') : token;
    const isName = token.startsWith('"') || /^[A-Za-z_]/.test(token);
    name = isName ? word.toLowerCase() : undefined;
    qualified = isName && previous === '.';
    if (isName && !qualified) {
      lead = previous === ')' && QUERIES.has(closed) ? 'as' : previous.toLowerCase();
    }
    previous = token;
  }
  return made;
}

/**
 * Whether `scanned` calls anything off the list: a call this does not know, or any
 * schema-qualified one (`app.lower(…)` is not `pg_catalog`'s).
 */
export function callsBeyondPure(scanned: string): boolean {
  return callsIn(scanned).some((call) => call.qualified || !UNFRAMED_CALLS.has(call.name));
}

/**
 * Whether a call may change how its session resolves a name: off both lists, or schema-qualified.
 * `set_config`, `query_to_xml` and every app function are off them; an app overload of a listed
 * name (`lower(integer)`) is the caller's to check against the catalog's reading.
 */
export function changesSession(call: CallMade): boolean {
  return call.qualified || !SESSION_INERT.has(call.name);
}

/** Whether `text`, as it is sent, makes such a call. */
export const callsSessionChange = (text: string): boolean =>
  callsIn(stripSqlNoiseKeepingIdentifiers(text)).some(changesSession);
