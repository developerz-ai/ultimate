// Single responsibility: which calls a bare read may make and still go unframed. An allow-list, so
// a built-in that runs SQL from text (`query_to_xml`, `ts_stat`) or reads a setting
// (`current_setting`) is framed unlisted. An app function of a listed name is caught apart, by
// `RowSecurityReach.guarded`.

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
  'union intersect except array row cast interval extract';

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
  'to_timestamp date_bin pg_backend_pid';

const SESSION_INERT: ReadonlySet<string> = new Set([
  ...UNFRAMED_CALLS,
  ...SESSION_INERT_CALLS.split(' '),
]);

/** Words after which a name and `(` are a relation and its columns. */
const COLUMN_LIST_LEADS: ReadonlySet<string> = new Set(['into', 'copy', 'as']);

/** One token at a time, each consumed once: a quoted identifier, a word, or one other character. */
const TOKEN = /"(?:[^"]|"")*"?|[A-Za-z_][A-Za-z0-9_$]*|\s+|[\s\S]/y;

/** One call the text makes: its name lowercased, and whether a schema qualified it. */
export interface CallMade {
  readonly name: string;
  readonly qualified: boolean;
}

/**
 * Every call `scanned` (literals and comments blanked) makes, in order. One pass, linear: a name is
 * a call when the next token that is not whitespace is `(` — unless `into`, `copy` or `as` came
 * before it, where a `(` opens a column list (`insert into t (id)`, `as u(id)`).
 */
export function callsIn(scanned: string): readonly CallMade[] {
  const made: CallMade[] = [];
  let name: string | undefined;
  let qualified = false;
  let lead = '';
  let previous = '';
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < scanned.length) {
    const token = TOKEN.exec(scanned)?.[0] ?? '';
    if (/^\s/.test(token)) continue;
    if (token === '(' && name !== undefined && !COLUMN_LIST_LEADS.has(lead)) {
      made.push({ name, qualified });
    }
    const word = token.startsWith('"') ? token.slice(1, -1).replaceAll('""', '"') : token;
    const isName = token.startsWith('"') || /^[A-Za-z_]/.test(token);
    name = isName ? word.toLowerCase() : undefined;
    qualified = isName && previous === '.';
    if (isName && !qualified) lead = previous.toLowerCase();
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
