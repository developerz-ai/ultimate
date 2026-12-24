// Whether one hand-written statement is a read of `x_users` and of nothing else, told by placing every
// word of it: SQL's own, a column of that table, or a name the statement made itself. A list of what a
// read may be, never of what it may not: the word with no place is the answer, whatever it spells.

const words = (list: string): ReadonlySet<string> => new Set(list.trim().split(/\s+/));

/** What stands in a select list, a condition or an order. No `join`, `table`, `execute`, `recursive`. */
const KEYWORDS = words(`
  select distinct where and or not is null true false in any all some exists between like ilike similar to
  order by asc desc nulls first last limit offset fetch next row rows only group having case when then else
  end as with materialized union on collate at time zone over partition interval escape cast filter`);
const TYPES = words(`
  uuid text varchar char citext bool boolean int integer int4 int8 bigint smallint numeric real double precision
  date timestamp timestamptz json jsonb`);
/** Postgres's own that read no table and run no SQL handed to them. */
const FUNCTIONS = words(`
  lower upper initcap coalesce nullif greatest least concat concat_ws trim btrim ltrim rtrim length left right
  substring replace split_part position md5 count min max sum avg row_number rank dense_rank now to_char
  to_timestamp date_trunc extract age year month day hour minute second epoch array_agg string_agg
  array_to_string array_length cardinality to_json to_jsonb row_to_json json_agg jsonb_agg json_build_object
  jsonb_build_object bool_or bool_and current_date current_timestamp`);
/** `extract(year from x)`: the `from` inside these names no table. */
const FROM_ARGUMENT = words('extract substring trim position overlay');
/** What ends the list of tables `from` opened. */
const AFTER_FROM = words('where order group having limit offset fetch union select');

/** Postgres reserves these after a table, so none is its alias: each brings another table in. */
const NO_ALIAS = words('join inner left right full cross natural on using lateral tablesample for');

const USERS = 'x_users';

interface Piece {
  /** `word`: bare, lowercased. `name`: quoted, as written. `value`: a string. `mark`: one character. */
  readonly kind: 'word' | 'name' | 'value' | 'mark';
  readonly text: string;
}

/**
 * Forward only, and an unclosed string, name or comment runs to the end. A comment is dropped. `1` and
 * `$1` are nothing to place, so they are values.
 */
const PIECE =
  /\s+|--[^\n]*|(?<comment>\/\*)|'(?:[^']|'')*(?:'|$)|"(?<name>[^"]*)(?:"|$)|(?<dollar>\$(?:[\p{L}_][\p{L}\p{N}_]*)?\$)|\$?\d[\d.]*|(?<word>[\p{L}_][\p{L}\p{N}_$]*)|(?<mark>.)/suy;

/** Past the block comment opened at `from`: they nest in Postgres. */
function commentEnd(text: string, from: number): number {
  let depth = 0;
  for (let at = from; at < text.length; at += 1) {
    const two = text.slice(at, at + 2);
    if (two === '/*') depth += 1;
    else if (two === '*/') depth -= 1;
    else continue;
    at += 1;
    if (depth === 0) return at + 1;
  }
  return text.length;
}

/** `unread`: what stopped the reading, a string or a name with rules of its own (`e'…'`, `U&"…"`). */
function piecesOf(text: string): { readonly pieces: readonly Piece[]; readonly unread?: string } {
  const pieces: Piece[] = [];
  let at = 0;
  while (at < text.length) {
    PIECE.lastIndex = at;
    const match = PIECE.exec(text);
    if (match === null) return { pieces, unread: text.slice(at, at + 1) };
    const { comment, name, dollar, word, mark } = match.groups ?? {};
    at += match[0].length;
    if (comment !== undefined) at = commentEnd(text, at - 2);
    else if (dollar !== undefined) {
      const end = text.indexOf(dollar, at);
      at = end === -1 ? text.length : end + dollar.length;
      pieces.push({ kind: 'value', text: '' });
    } else if (name !== undefined) pieces.push({ kind: 'name', text: name });
    else if (word !== undefined) {
      const quote = /^(?:'|&["'])/.exec(text.slice(at, at + 2));
      if (quote !== null) return { pieces, unread: `${word.toLowerCase()}${quote[0]}` };
      pieces.push({ kind: 'word', text: word.toLowerCase() });
    } else if (mark !== undefined) pieces.push({ kind: 'mark', text: mark });
    else if (match[0].startsWith("'")) pieces.push({ kind: 'value', text: '' });
  }
  return { pieces };
}

export interface UsersStatement {
  /** The words with no place in a read of `x_users`, each once. Empty: it reads nothing else. */
  readonly unplaced: readonly string[];
  /** How often it reads `x_users`. */
  readonly reads: number;
}

/** One parenthesis, or the statement around them all. */
interface Frame {
  /** Whether it is between a `from` and what ends the tables. */
  tables: boolean;
  /** The arguments of `extract(` and its like. */
  readonly argument: boolean;
  /** The name `with` gave it: usable once it closes, and not a word sooner. */
  readonly named?: string | undefined;
}

export function usersStatement(text: string, columns: ReadonlySet<string>): UsersStatement {
  const { pieces, unread } = piecesOf(text);
  const unplaced = new Set(unread === undefined ? [] : [unread]);
  /** `with`'s names, closed; the tables' aliases; the select list's. */
  const made = new Set<string>();
  const aliases = new Set<string>([USERS]);
  const outputs = new Set<string>();
  /** Used before the `from` that makes them (`select u.id from x_users u`): judged at the end. */
  const owed: string[] = [];
  const qualifiers: string[] = [];
  const frames: Frame[] = [{ tables: false, argument: false }];
  let naming: string | undefined;
  let reads = 0;

  const is = (at: number, kind: Piece['kind'], value: string): boolean =>
    pieces[at]?.kind === kind && pieces[at]?.text === value;
  const mark = (at: number, value: string): boolean => is(at, 'mark', value);
  const word = (at: number, value: string): boolean => is(at, 'word', value);

  /** A name where a table stands: `x_users`, `public.x_users`, or one `with` made. */
  const table = (at: number, name: string): void => {
    if (name === 'public' && mark(at + 1, '.')) return;
    if (name === USERS) reads += 1;
    else if (!made.has(name)) unplaced.add(name);
  };
  const startsTable = (at: number): boolean =>
    word(at - 1, 'from') ||
    mark(at - 1, ',') ||
    (mark(at - 1, '.') && word(at - 2, 'public')) ||
    (mark(at - 1, '.') && is(at - 2, 'name', 'public'));

  /** What an alias may follow: the table itself, a subquery, or `as`. */
  const endsTable = (at: number): boolean =>
    mark(at, ')') || word(at, 'as') || (pieces[at]?.kind !== 'mark' && startsTable(at));

  /** `mine as (`, after `with` or a comma: the index of its `(`, or `undefined`. */
  const bodyOf = (at: number): number | undefined => {
    if (!(word(at - 1, 'with') || (mark(at - 1, ',') && mark(at - 2, ')')))) return undefined;
    if (!word(at + 1, 'as')) return undefined;
    let open = at + 2;
    if (word(open, 'not')) open += 1;
    if (word(open, 'materialized')) open += 1;
    return mark(open, '(') ? open : undefined;
  };

  for (const [at, piece] of pieces.entries()) {
    const frame = frames.at(-1) as Frame;
    if (piece.kind === 'value') continue;
    if (piece.kind === 'mark') {
      if (piece.text === '(') {
        const argument =
          pieces[at - 1]?.kind === 'word' && FROM_ARGUMENT.has(pieces[at - 1]?.text ?? '');
        frames.push({ tables: false, argument, named: naming });
        naming = undefined;
      } else if (piece.text === ')' && frames.length > 1) {
        const closed = frames.pop();
        if (closed?.named !== undefined) made.add(closed.named);
      } else if (piece.text === ';') frame.tables = false;
      continue;
    }
    const name = piece.text;
    const bare = piece.kind === 'word';
    if (bare && name === 'from') {
      const operator = word(at - 1, 'distinct') && (word(at - 2, 'is') || word(at - 2, 'not'));
      if (!operator && !frame.argument) frame.tables = true;
      continue;
    }
    if (bare && AFTER_FROM.has(name)) frame.tables = false;
    if (frame.tables) {
      if (startsTable(at)) table(at, name);
      else if (bare && name === 'as') continue;
      else if (endsTable(at - 1) && !(bare && NO_ALIAS.has(name))) aliases.add(name);
      else unplaced.add(name);
      continue;
    }
    if (bodyOf(at) !== undefined) {
      naming = name;
      continue;
    }
    if (word(at - 1, 'collate')) continue;
    const known = bare && [KEYWORDS, TYPES, FUNCTIONS].some((list) => list.has(name));
    if (mark(at + 1, '(')) {
      // A call: one of Postgres's own, never a schema's or a quoted name.
      if (!known || mark(at - 1, '.')) unplaced.add(name);
    } else if (mark(at + 1, '.')) qualifiers.push(name);
    else if (columns.has(name)) continue;
    else if (mark(at - 1, '.')) owed.push(name);
    else if (word(at - 1, 'as') && !(bare && KEYWORDS.has(name))) outputs.add(name);
    else if (!known) owed.push(name);
  }
  for (const name of qualifiers) if (!aliases.has(name) && !made.has(name)) unplaced.add(name);
  for (const name of owed) {
    if (!aliases.has(name) && !outputs.has(name) && !made.has(name)) unplaced.add(name);
  }
  return { unplaced: [...unplaced], reads };
}
