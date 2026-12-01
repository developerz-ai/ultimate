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

/** One token at a time, each consumed once: a quoted identifier, a word, or one other character. */
const TOKEN = /"(?:[^"]|"")*"?|[A-Za-z_][A-Za-z0-9_$]*|\s+|[\s\S]/y;

/**
 * Whether `scanned` (literals and comments blanked) calls anything off the list: a call this does
 * not know, or any schema-qualified one (`app.lower(…)` is not `pg_catalog`'s). One pass, linear:
 * a name is judged when the next token that is not whitespace is `(`.
 */
export function callsBeyondPure(scanned: string): boolean {
  let name: string | undefined;
  let qualified = false;
  let previous = '';
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < scanned.length) {
    const token = TOKEN.exec(scanned)?.[0] ?? '';
    if (/^\s/.test(token)) continue;
    if (token === '(' && name !== undefined) {
      if (qualified || !UNFRAMED_CALLS.has(name)) return true;
    }
    const word = token.startsWith('"') ? token.slice(1, -1).replaceAll('""', '"') : token;
    const isName = token.startsWith('"') || /^[A-Za-z_]/.test(token);
    name = isName ? word.toLowerCase() : undefined;
    qualified = isName && previous === '.';
    previous = token;
  }
  return false;
}
