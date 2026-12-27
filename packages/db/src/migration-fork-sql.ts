// Single responsibility: what one migration's `up` does to named schema objects, as far as the fork
// detector has to know. Read off the token stream `rolling.ts` already owns, so comments, literals
// and dollar bodies never read as DDL and no second tokenizer exists.

import { REBUILDABLE_DROP_CLAUSES } from './destructive';
import {
  blockBody,
  isWord,
  itemsOf,
  nameOf,
  qualifiedNameAt,
  spelledAlike,
  tokensOf,
} from './sql-tokens';
import { statementsOf } from './statement-split';

/** A relation as a statement writes it: with no schema, the search path says which. */
export interface Name {
  readonly schema: string | undefined;
  readonly name: string;
}

/** A constraint of an `add`. With no name, Postgres gives it one: the sidecar says which. */
export interface Rule {
  readonly name: string | undefined;
  readonly kind: 'primary' | 'unique' | 'other';
}

/** One clause of an `alter table`. */
export type Change =
  | {
      readonly op: 'add-column';
      readonly column: string;
      readonly guarded: boolean;
      readonly rules: readonly Rule[];
    }
  /** After `cascade`: what reads that column, or constraint, went with it. */
  | { readonly op: 'alter-column' | 'drop-readers'; readonly column: string }
  | { readonly op: 'drop-column'; readonly column: string; readonly guarded: boolean }
  | { readonly op: 'rename-column'; readonly column: string; readonly to: string }
  | { readonly op: 'add-constraint'; readonly rule: Rule; readonly guarded: boolean }
  | { readonly op: 'drop-constraint'; readonly name: string; readonly guarded: boolean }
  | { readonly op: 'rename-constraint'; readonly name: string; readonly to: string };

/** One statement, whole: with a guard that finds nothing to do, none of it is done. */
export type ForkEvent = { readonly at: Name; readonly guarded: boolean } & (
  | { readonly op: 'create-table' }
  | { readonly op: 'alter-table'; readonly changes: readonly Change[] }
  | {
      /** `at` is what stands after `on`: an index is in its schema, and its name never qualified. */
      readonly op: 'create-index';
      readonly name: string | undefined;
      readonly unique: boolean;
      /** What Postgres makes the name of an unnamed one of (`ChooseIndexNameAddition`). */
      readonly keys: string;
    }
  | { readonly op: 'create-view'; readonly replaces: boolean }
  | { readonly op: 'drop'; readonly kind: RelationKind }
  | { readonly op: 'rename'; readonly kind: RelationKind; readonly to: string }
  /** A block that takes away or runs text: what is there after it is the database's to say. */
  | { readonly op: 'unread' }
  /** What a bare name is of from there on is not known: past this migration too, where not guarded. */
  | { readonly op: 'path' }
  | { readonly op: 'drop-readers' }
);

export type RelationKind = 'table' | 'index' | 'view';

/** `add <this>` opens a table constraint, never a column. */
const RULE_WORDS = ['constraint', 'primary', 'unique', 'foreign', 'check', 'exclude'];
const isRule = (word: string | undefined): boolean =>
  word !== undefined && RULE_WORDS.includes(word.toLowerCase());

/** The position after `if exists` / `if not exists`, and whether one was there. */
function pastGuard(tokens: readonly string[], at: number): { at: number; guarded: boolean } {
  const next = isWord(tokens[at + 1], 'not') ? at + 2 : at + 1;
  return isWord(tokens[at], 'if') && isWord(tokens[next], 'exists')
    ? { at: next + 1, guarded: true }
    : { at, guarded: false };
}

/** The items inside `( … )` from `open`, split at depth zero, or none when there is no such group. */
function groupAt(tokens: readonly string[], open: number): readonly (readonly string[])[] {
  let depth = 0;
  for (let end = open; tokens[open] === '(' && end < tokens.length; end += 1) {
    if (tokens[end] === '(') depth += 1;
    if (tokens[end] === ')') depth -= 1;
    if (depth === 0) return itemsOf(tokens.slice(open + 1, end));
  }
  return [];
}

const KINDS = { primary: 'primary', unique: 'unique' } as const;

/** Each constraint of an `add`, a column's own included, with the name before it if it has one. */
function rulesOf(part: readonly string[]): readonly Rule[] {
  return part.flatMap((token, at): readonly Rule[] => {
    const isNamed = isWord(part[at - 2], 'constraint');
    if (!isRule(token) && !isWord(token, 'references')) return [];
    if (isWord(token, 'constraint') || isWord(part[at - 2], 'foreign')) return [];
    const word = token.toLowerCase();
    const name = isNamed ? nameOf(part[at - 1] ?? '') : undefined;
    return [{ name, kind: KINDS[word as keyof typeof KINDS] ?? 'other' }];
  });
}

function addedBy(part: readonly string[], second: string): readonly Change[] {
  if (isRule(second)) {
    const [rule] = rulesOf(part);
    return rule === undefined ? [] : [{ op: 'add-constraint', rule, guarded: false }];
  }
  const { at, guarded } = pastGuard(part, isWord(second, 'column') ? 2 : 1);
  const column = part[at];
  return column === undefined
    ? []
    : [{ op: 'add-column', column: nameOf(column), guarded, rules: rulesOf(part.slice(at + 1)) }];
}

function droppedBy(part: readonly string[], second: string): readonly Change[] {
  const isConstraint = isWord(second, 'constraint');
  if (!isConstraint && REBUILDABLE_DROP_CLAUSES.includes(second.toLowerCase())) return [];
  const { at, guarded } = pastGuard(part, isConstraint || isWord(second, 'column') ? 2 : 1);
  if (part[at] === undefined) return [];
  const name = nameOf(part[at]);
  const cascades = part.some((each) => isWord(each, 'cascade'));
  const readers = cascades ? [{ op: 'drop-readers', column: name } as const] : [];
  return isConstraint
    ? [{ op: 'drop-constraint', name, guarded }, ...readers]
    : [{ op: 'drop-column', column: name, guarded }, ...readers];
}

function changesOf(part: readonly string[]): readonly Change[] {
  const [verb, second] = part;
  if (second === undefined) return [];
  if (isWord(verb, 'add')) return addedBy(part, second);
  if (isWord(verb, 'drop')) return droppedBy(part, second);
  if (isWord(verb, 'alter')) {
    const column = isWord(second, 'column') ? part[2] : second;
    return column === undefined || isWord(second, 'constraint')
      ? []
      : [{ op: 'alter-column', column: nameOf(column) }];
  }
  if (!isWord(verb, 'rename')) return [];
  // `rename constraint a to b`, `rename [column] a to b`: the word `to` stands between the two.
  const isConstraint = isWord(second, 'constraint');
  const of = isConstraint || (isWord(second, 'column') && !isWord(part[2], 'to'));
  const [old, , next] = part.slice(of ? 2 : 1);
  if (old === undefined || next === undefined) return [];
  const [name, to] = [nameOf(old), nameOf(next)];
  return isConstraint
    ? [{ op: 'rename-constraint', name, to }]
    : [{ op: 'rename-column', column: name, to }];
}

/** The kind of relation named at `at`, and where the rest starts. */
function kindAt(
  tokens: readonly string[],
  at: number,
): { readonly kind: RelationKind; readonly next: number } | undefined {
  if (isWord(tokens[at], 'table')) return { kind: 'table', next: at + 1 };
  if (isWord(tokens[at], 'index')) return { kind: 'index', next: at + 1 };
  const viewAt = isWord(tokens[at], 'materialized') ? at + 1 : at;
  return isWord(tokens[viewAt], 'view') ? { kind: 'view', next: viewAt + 1 } : undefined;
}

function dropEvents(tokens: readonly string[]): readonly ForkEvent[] {
  const { kind, next } = kindAt(tokens, 1) ?? {};
  if (kind === undefined || next === undefined) return [];
  const { at, guarded } = pastGuard(tokens, isWord(tokens[next], 'concurrently') ? next + 1 : next);
  const cascades = tokens.some((token) => isWord(token, 'cascade'));
  const ops = cascades ? (['drop', 'drop-readers'] as const) : (['drop'] as const);
  // `a, "b", public.c`: each of them a list.
  return itemsOf(tokens.slice(at)).flatMap((part): readonly ForkEvent[] => {
    const named = qualifiedNameAt(part, 0);
    return named === undefined ? [] : ops.map((op) => ({ op, kind, at: named, guarded }));
  });
}

/** One key's part of a generated name: a column, a function's name, or `expr` (`FigureIndexColname`). */
const keyPart = ([first]: readonly string[]): string =>
  first === undefined || first === '(' ? 'expr' : nameOf(first);

/** `create [unique] index [concurrently] [if not exists] [name] on [only] t [using m] (keys)`. */
function createIndexEvents(tokens: readonly string[], from: number): readonly ForkEvent[] {
  const { at, guarded } = pastGuard(tokens, isWord(tokens[from], 'concurrently') ? from + 1 : from);
  const named = isWord(tokens[at], 'on') ? undefined : qualifiedNameAt(tokens, at);
  const on = named?.next ?? at;
  const table = qualifiedNameAt(tokens, isWord(tokens[on + 1], 'only') ? on + 2 : on + 1);
  if (!isWord(tokens[on], 'on') || table === undefined) return [];
  const using = isWord(tokens[table.next], 'using') ? table.next + 2 : table.next;
  const parts = groupAt(tokens, using);
  if (named === undefined && parts.length === 0) return [];
  const after = using + parts.flat().length + parts.length + 1;
  const included = isWord(tokens[after], 'include') ? groupAt(tokens, after + 1) : [];
  const keys = [...parts, ...included].map(keyPart).join('_');
  const unique = isWord(tokens[1], 'unique');
  return [{ op: 'create-index', at: table, guarded, name: named?.name, unique, keys }];
}

function createEvents(tokens: readonly string[]): readonly ForkEvent[] {
  const replaces = isWord(tokens[1], 'or');
  const isPlain = !isWord(tokens[1], 'unique') && !isWord(tokens[1], 'unlogged');
  const { kind, next } = kindAt(tokens, replaces ? 3 : isPlain ? 1 : 2) ?? {};
  if (kind === undefined || next === undefined) return [];
  if (kind === 'index') return createIndexEvents(tokens, next);
  const { at, guarded } = pastGuard(tokens, next);
  const named = qualifiedNameAt(tokens, at);
  if (named === undefined) return [];
  if (kind === 'view') return [{ op: 'create-view', at: named, guarded, replaces }];
  return [{ op: 'create-table', at: named, guarded }];
}

function alterEvents(tokens: readonly string[]): readonly ForkEvent[] {
  const { kind, next } = kindAt(tokens, 1) ?? {};
  if (kind === undefined || next === undefined) return [];
  const { at, guarded } = pastGuard(tokens, next);
  const named = qualifiedNameAt(tokens, isWord(tokens[at], 'only') ? at + 1 : at);
  if (named === undefined) return [];
  const rest = tokens.slice(named.next);
  if (isWord(rest[0], 'rename') && isWord(rest[1], 'to') && rest[2] !== undefined) {
    return [{ op: 'rename', kind, at: named, to: nameOf(rest[2]), guarded }];
  }
  if (kind !== 'table') return [];
  const changes = itemsOf(rest).flatMap(changesOf);
  // Postgres drops before it adds, whatever the text says first.
  const isAdded = ({ op }: Change): number => (op.startsWith('add-') ? 1 : 0);
  changes.sort((a, b) => isAdded(a) - isAdded(b));
  return [{ op: 'alter-table', at: named, guarded, changes }];
}

function statementEvents(tokens: readonly string[]): readonly ForkEvent[] {
  if (isWord(tokens[0], 'drop')) return dropEvents(tokens);
  if (isWord(tokens[0], 'create')) return createEvents(tokens);
  return isWord(tokens[0], 'alter') ? alterEvents(tokens) : [];
}

const SETS_PATH =
  /(?:^|; |begin |then |else )set (?:(local) |session )?(?:search_path\b|schema ')|\bset_config \( 'search_path' ,(?:[^)]*, (true) \))?/;

/** A path that is set: by no literal but that name, nor by a block that asks for it and puts it back. */
function pathEvents(statement: string, body: string | undefined): readonly ForkEvent[] {
  const said = spelledAlike(body ?? statement, (each) => (each === "'search_path'" ? each : "''"));
  const set = SETS_PATH.exec(said);
  const isBack = /\bcurrent_setting \( 'search_path'/.test(said);
  const guarded = (set?.[1] ?? set?.[2]) !== undefined;
  return set === null || isBack ? [] : [{ ...NOWHERE, op: 'path', guarded }];
}

const NOWHERE = { at: { schema: '', name: '' }, guarded: true } as const;

/** What a statement of a block makes, as guarded, because the block asks first. */
function madeBy(event: ForkEvent): readonly ForkEvent[] {
  if (event.op !== 'alter-table') {
    return event.op.startsWith('create-') ? [{ ...event, guarded: true }] : [];
  }
  const changes = event.changes.flatMap((change): readonly Change[] =>
    change.op === 'add-column' || change.op === 'add-constraint'
      ? [{ ...change, guarded: true }]
      : [],
  );
  return changes.length === 0 ? [] : [{ ...event, guarded: true, changes }];
}

/**
 * What a `do` block makes: a name that was gone may be there again. What it takes away is not read,
 * since whether that ran is the database's to say, nor is what it makes of a string (`execute`).
 */
function blockEvents(body: string): readonly ForkEvent[] {
  const made = statementsOf(body).flatMap((statement): readonly ForkEvent[] => {
    const tokens = tokensOf(statement);
    for (const [at, token] of tokens.entries()) {
      if (!isWord(token, 'alter') && !isWord(token, 'create')) continue;
      const events = statementEvents(tokens.slice(at)).flatMap(madeBy);
      if (events.length > 0) return events;
    }
    return [];
  });
  const isUnread = /\b(?:drop|rename|execute)\b/i.test(body);
  return isUnread ? [{ ...NOWHERE, op: 'unread' }, ...made] : made;
}

/** Every event of `up`, in apply order: a drop and a re-create in one file cancel by position. */
export const forkEventsOf = (up: string): readonly ForkEvent[] =>
  statementsOf(up).flatMap((statement) => {
    const body = blockBody(statement);
    const events = body === undefined ? statementEvents(tokensOf(statement)) : blockEvents(body);
    return [...pathEvents(statement, body), ...events];
  });
