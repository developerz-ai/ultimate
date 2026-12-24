// Whether one hand-written statement is a read of `x_users` and of nothing else, told by placing every
// word of it: SQL's own, a column of that table, or a name the statement made itself. A list of what a
// read may be, never of what it may not: the word with no place is the answer, whatever it spells.

import type { SqlPiece } from './sql-pieces';
import { sqlPieces } from './sql-pieces';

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

export interface UsersStatement {
  /** The words with no place in a read of `x_users`, each once. Empty: it reads nothing else. */
  readonly unplaced: readonly string[];
  /** How often it reads `x_users`. */
  readonly reads: number;
}

/** The columns a table has beside `x_users`' own: what `as` named in the body it was read from. */
type Outputs = ReadonlySet<string>;
const NONE: Outputs = new Set();

/** One parenthesis, or the statement around them all: whatever is named in it ends with it. */
interface Frame {
  /** Whether it is between a `from` and what ends the tables. */
  tables: boolean;
  /** The arguments of `extract(` and its like. */
  readonly argument: boolean;
  /** The name `with` gave it: usable once it closes, and not a word sooner. */
  readonly named?: string | undefined;
  /** What `as` named in its select list. */
  readonly outputs: Set<string>;
  /** The tables its own `with` made. */
  readonly made: Map<string, Outputs>;
  readonly aliases: Map<string, Outputs>;
  /** The table last read: what an alias after it names, and hides. */
  last: { readonly name?: string; readonly outputs: Outputs };
  /** `u.email`, judged as the frame closes: the `from` that makes `u` stands after it. */
  readonly dotted: { readonly of: string; readonly name: string | undefined }[];
}

const frameOf = (argument = false, named?: string): Frame => ({
  tables: false,
  argument,
  named,
  outputs: new Set(),
  made: new Map(),
  aliases: new Map(),
  last: { outputs: NONE },
  dotted: [],
});

export function usersStatement(text: string, columns: ReadonlySet<string>): UsersStatement {
  const { pieces, unread } = sqlPieces(text);
  const unplaced = new Set(unread === undefined ? [] : [unread]);
  /** Every name the statement made. One standing alone calls nothing, so its frame is not asked. */
  const given = new Set<string>([USERS]);
  /** Used before the `as` that makes them: judged at the end. */
  const owed: string[] = [];
  const frames: Frame[] = [frameOf()];
  let naming: string | undefined;
  let reads = 0;

  const is = (at: number, kind: SqlPiece['kind'], value: string): boolean =>
    pieces[at]?.kind === kind && pieces[at]?.text === value;
  const mark = (at: number, value: string): boolean => is(at, 'mark', value);
  const word = (at: number, value: string): boolean => is(at, 'word', value);
  const nameAt = (at: number): string | undefined => {
    const piece = pieces[at];
    return piece?.kind === 'word' || piece?.kind === 'name' ? piece.text : undefined;
  };

  /** A name where a table stands: `x_users`, `public.x_users`, or one a `with` around it made. */
  const table = (frame: Frame, at: number, name: string): void => {
    if (name === 'public' && mark(at + 1, '.')) return;
    const scope = mark(at - 1, '.') ? undefined : frames.findLast((one) => one.made.has(name));
    if (scope === undefined && name === USERS) reads += 1;
    else if (scope === undefined) unplaced.add(name);
    frame.last = { name, outputs: scope?.made.get(name) ?? NONE };
    frame.aliases.set(name, frame.last.outputs);
  };
  const alias = (frame: Frame, name: string): void => {
    const { name: hidden, outputs } = frame.last;
    if (hidden !== undefined) frame.aliases.delete(hidden);
    // Given twice, as `union` lets it be: only what every table has.
    frame.aliases.set(name, frame.aliases.has(name) ? NONE : outputs);
    given.add(name);
  };
  /** Asked of a word and of a `(` alike, and only where tables stand: `from (`, `from only x_users`. */
  const startsTable = (at: number): boolean => {
    const before = word(at - 1, 'only') ? at - 2 : at - 1;
    return (
      word(before, 'from') ||
      mark(before, ',') ||
      mark(before, '(') ||
      (mark(at - 1, '.') && (word(at - 2, 'public') || is(at - 2, 'name', 'public')))
    );
  };

  /** `count(*) total from`: a name right after a whole expression and before the next, `as` left out. */
  const labels = (at: number): boolean =>
    (mark(at - 1, ')') ||
      word(at - 1, 'end') ||
      pieces[at - 1]?.kind === 'value' ||
      columns.has(nameAt(at - 1) ?? '')) &&
    (mark(at + 1, ',') || word(at + 1, 'from'));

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

  /**
   * The innermost frame ends. After a `.` stands a column of what is before it, and nothing else:
   * `u.pay` over a row with no `pay` is Postgres calling `pay(u)`. An alias not made here is the outer
   * statement's.
   */
  const close = (): void => {
    const frame = frames.pop();
    const outer = frames.at(-1);
    if (frame === undefined) return;
    for (const one of frame.dotted) {
      const has = frame.aliases.get(one.of);
      if (has === undefined && outer !== undefined) outer.dotted.push(one);
      else if (has === undefined) unplaced.add(one.of);
      else if (one.name !== undefined && !columns.has(one.name) && !has.has(one.name)) {
        unplaced.add(one.name);
      }
    }
    if (outer?.tables === true) outer.last = { outputs: frame.outputs };
    if (frame.named === undefined) return;
    outer?.made.set(frame.named, frame.outputs);
    given.add(frame.named);
  };

  for (const [at, piece] of pieces.entries()) {
    const frame = frames.at(-1) as Frame;
    if (piece.kind === 'value') continue;
    if (piece.kind === 'mark') {
      if (piece.text === '(') {
        const argument =
          pieces[at - 1]?.kind === 'word' && FROM_ARGUMENT.has(pieces[at - 1]?.text ?? '');
        const inner = frameOf(argument, naming);
        // `from (x_users`: tables still, until a `select` or a `with` says it is a subquery.
        inner.tables = frame.tables && startsTable(at) && !word(at + 1, 'with');
        frames.push(inner);
        naming = undefined;
      } else if (piece.text === ')' && frames.length > 1) close();
      else if (piece.text === ';') {
        while (frames.length > 0) close();
        frames.push(frameOf());
      }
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
      if (bare && name === 'only' && startsTable(at)) continue;
      if (startsTable(at)) table(frame, at, name);
      else if (bare && name === 'as') continue;
      else if (endsTable(at - 1) && !(bare && NO_ALIAS.has(name))) alias(frame, name);
      else unplaced.add(name);
      continue;
    }
    if (bodyOf(at) !== undefined) {
      naming = name;
      continue;
    }
    if (word(at - 1, 'collate')) continue;
    const known = bare && [KEYWORDS, TYPES, FUNCTIONS].some((list) => list.has(name));
    const dotted = mark(at - 1, '.');
    // `(u).pay`, `$1.pay`: of a value, whose columns nothing here says.
    if (dotted && nameAt(at - 2) === undefined && !columns.has(name)) unplaced.add(name);
    if (mark(at + 1, '(')) {
      // A call: one of Postgres's own, never a schema's or a quoted name.
      if (!known || dotted) unplaced.add(name);
    } else if (mark(at + 1, '.')) frame.dotted.push({ of: name, name: nameAt(at + 2) });
    else if (columns.has(name) || dotted) continue;
    else if (word(at - 1, 'as') ? !(bare && KEYWORDS.has(name)) : !known && labels(at)) {
      frame.outputs.add(name);
      given.add(name);
    } else if (!known) owed.push(name);
  }
  while (frames.length > 0) close();
  for (const name of owed) if (!given.has(name)) unplaced.add(name);
  return { unplaced: [...unplaced], reads };
}
