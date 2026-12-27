// Single responsibility: what one migration's `up` does to named schema objects, as far as the fork
// detector has to know. Read off the token stream `rolling.ts` already owns, so comments, literals
// and dollar bodies never read as DDL and no second tokenizer exists.

import { REBUILDABLE_DROP_CLAUSES } from './destructive';
import { alteredTable } from './rolling';
import { blockBody, isWord, itemsOf, nameOf, qualifiedNameAt, tokensOf } from './sql-tokens';
import { statementsOf } from './statement-split';

export type ForkEvent =
  /** What the statement after it cannot run without: its table, or that table's column or constraint. */
  | {
      readonly op: 'needs';
      readonly kind: 'table' | 'column' | 'constraint';
      readonly table: string;
      readonly name: string;
    }
  | { readonly op: 'create-table'; readonly table: string; readonly guarded: boolean }
  | { readonly op: 'drop-table'; readonly table: string }
  | { readonly op: 'rename-table'; readonly table: string; readonly to: string }
  | {
      readonly op: 'add-column';
      readonly table: string;
      readonly column: string;
      readonly guarded: boolean;
    }
  | { readonly op: 'drop-column'; readonly table: string; readonly column: string }
  | {
      readonly op: 'rename-column';
      readonly table: string;
      readonly column: string;
      readonly to: string;
    }
  | { readonly op: 'drop-constraint'; readonly table: string; readonly name: string }
  /** With no name, Postgres gives it one: the sidecar says which. */
  | { readonly op: 'add-constraint'; readonly table: string; readonly name: string | undefined }
  | {
      readonly op: 'rename-constraint';
      readonly table: string;
      readonly name: string;
      readonly to: string;
    }
  | ({
      readonly op: 'create-index';
      /** The table after `on`: an index lives in its table's schema, and its name is never qualified. */
      readonly table: string;
      readonly schema: string | undefined;
    } & (
      | { readonly name: string }
      /** Unnamed: Postgres names it from the table and these key parts (`ChooseIndexNameAddition`). */
      | { readonly keys: string }
    ))
  | { readonly op: 'drop-index'; readonly name: string; readonly schema: string | undefined }
  | {
      readonly op: 'rename-index';
      readonly name: string;
      readonly schema: string | undefined;
      readonly to: string;
      readonly guarded: boolean;
    }
  | { readonly op: 'create-view'; readonly name: string }
  | { readonly op: 'drop-view'; readonly name: string };

/** `add <this>` opens a table constraint, never a column. */
const ADD_CONSTRAINT_WORDS = ['constraint', 'primary', 'unique', 'foreign', 'check', 'exclude'];

/** The position after `if exists` / `if not exists`, and whether one was there. */
function pastGuard(tokens: readonly string[], at: number): { at: number; guarded: boolean } {
  if (isWord(tokens[at], 'if') && isWord(tokens[at + 1], 'exists')) {
    return { at: at + 2, guarded: true };
  }
  if (
    isWord(tokens[at], 'if') &&
    isWord(tokens[at + 1], 'not') &&
    isWord(tokens[at + 2], 'exists')
  ) {
    return { at: at + 3, guarded: true };
  }
  return { at, guarded: false };
}

/** `a, "b", public.c` from `start`: `drop table` and its kin take a list. */
function namesFrom(tokens: readonly string[], start: number): readonly string[] {
  const names: string[] = [];
  let at = start;
  for (;;) {
    const named = qualifiedNameAt(tokens, at);
    if (named === undefined) return names;
    names.push(named.name);
    if (tokens[named.next] !== ',') return names;
    at = named.next + 1;
  }
}

/** Each `constraint <name>` of an `add`, a column's own included, or the one it adds without a name. */
function addedConstraints(table: string, part: readonly string[]): readonly ForkEvent[] {
  const named = part.flatMap((token, at): readonly ForkEvent[] => {
    const name = isWord(token, 'constraint') ? part[at + 1] : undefined;
    return name === undefined ? [] : [{ op: 'add-constraint', table, name: nameOf(name) }];
  });
  return named.length > 0 ? named : [{ op: 'add-constraint', table, name: undefined }];
}

function alterEvents(table: string, part: readonly string[]): readonly ForkEvent[] {
  const [verb, second] = part;
  if (second === undefined) return [];
  if (isWord(verb, 'add')) {
    const rules = addedConstraints(table, part);
    if (ADD_CONSTRAINT_WORDS.includes(second.toLowerCase())) return rules;
    const { at, guarded } = pastGuard(part, isWord(second, 'column') ? 2 : 1);
    const column = part[at];
    return column === undefined
      ? []
      : [
          { op: 'add-column', table, column: nameOf(column), guarded },
          ...rules.filter((rule) => rule.op === 'add-constraint' && rule.name !== undefined),
        ];
  }
  const needs = (kind: 'column' | 'constraint', name: string): ForkEvent => ({
    op: 'needs',
    kind,
    table,
    name,
  });
  if (isWord(verb, 'alter')) {
    const column = isWord(second, 'column') ? part[2] : second;
    return column === undefined || isWord(second, 'constraint')
      ? []
      : [needs('column', nameOf(column))];
  }
  if (isWord(verb, 'drop')) {
    const constraint = isWord(second, 'constraint');
    if (!constraint && REBUILDABLE_DROP_CLAUSES.includes(second.toLowerCase())) return [];
    const { at, guarded } = pastGuard(part, constraint || isWord(second, 'column') ? 2 : 1);
    const token = part[at];
    if (token === undefined) return [];
    const name = nameOf(token);
    return [
      ...(guarded ? [] : [needs(constraint ? 'constraint' : 'column', name)]),
      constraint
        ? { op: 'drop-constraint', table, name }
        : { op: 'drop-column', table, column: name },
    ];
  }
  if (!isWord(verb, 'rename')) return [];
  if (isWord(second, 'to')) {
    const to = part[2];
    return to === undefined ? [] : [{ op: 'rename-table', table, to: nameOf(to) }];
  }
  // `rename constraint a to b`, `rename [column] a to b`: the word `to` stands between the two.
  const of = isWord(second, 'constraint') || (isWord(second, 'column') && !isWord(part[2], 'to'));
  const [old, , next] = part.slice(of ? 2 : 1);
  if (old === undefined || next === undefined) return [];
  const [name, to] = [nameOf(old), nameOf(next)];
  return isWord(second, 'constraint')
    ? [needs('constraint', name), { op: 'rename-constraint', table, name, to }]
    : [needs('column', name), { op: 'rename-column', table, column: name, to }];
}

const needsTable = (table: string): ForkEvent => ({
  op: 'needs',
  kind: 'table',
  table,
  name: table,
});

function dropEvents(tokens: readonly string[]): readonly ForkEvent[] {
  if (isWord(tokens[1], 'table')) {
    const { at, guarded } = pastGuard(tokens, 2);
    return namesFrom(tokens, at).flatMap((table) => [
      ...(guarded ? [] : [needsTable(table)]),
      { op: 'drop-table', table },
    ]);
  }
  if (isWord(tokens[1], 'index')) {
    const events: ForkEvent[] = [];
    let at = pastGuard(tokens, isWord(tokens[2], 'concurrently') ? 3 : 2).at;
    for (;;) {
      const named = qualifiedNameAt(tokens, at);
      if (named === undefined) return events;
      events.push({ op: 'drop-index', name: named.name, schema: named.schema });
      if (tokens[named.next] !== ',') return events;
      at = named.next + 1;
    }
  }
  const viewAt = isWord(tokens[1], 'materialized') ? 2 : 1;
  if (!isWord(tokens[viewAt], 'view')) return [];
  return namesFrom(tokens, pastGuard(tokens, viewAt + 1).at).map((name) => ({
    op: 'drop-view',
    name,
  }));
}

/** One key's part of a generated name: a column, a function's name, or `expr` (`FigureIndexColname`). */
function keyPart(part: readonly string[]): string {
  const [first] = part;
  return first === undefined || first === '(' ? 'expr' : nameOf(first);
}

/** The keys inside `( … )` from `open`, split at depth zero, or `undefined` when unclosed. */
function keyParts(tokens: readonly string[], open: number): readonly string[][] | undefined {
  if (tokens[open] !== '(') return undefined;
  const parts: string[][] = [[]];
  let depth = 0;
  for (const token of tokens.slice(open + 1)) {
    if (token === '(') depth += 1;
    if (token === ')' && depth === 0) return parts;
    if (token === ')') depth -= 1;
    if (token === ',' && depth === 0) parts.push([]);
    else parts.at(-1)?.push(token);
  }
  return undefined;
}

/** `[only] [schema.]table` after `on`. */
const indexedTableAt = (tokens: readonly string[], at: number) =>
  qualifiedNameAt(tokens, isWord(tokens[at], 'only') ? at + 1 : at);

/**
 * `create index on [schema.]t (keys)`: Postgres names it `t_<key>_<key>_idx`, truncated and given a
 * free suffix (`ChooseIndexName`); the fold picks that name, since only it knows what is taken.
 */
function generatedIndex(tokens: readonly string[], at: number): ForkEvent | undefined {
  const table = indexedTableAt(tokens, at);
  if (table === undefined) return undefined;
  const using = isWord(tokens[table.next], 'using') ? table.next + 2 : table.next;
  const parts = keyParts(tokens, using);
  if (parts === undefined || parts.some((part) => part.length === 0)) return undefined;
  const keys = parts.map(keyPart).join('_');
  return { op: 'create-index', keys, table: table.name, schema: table.schema };
}

/** `create [unique] index [concurrently] [if not exists] [<name>] on …`. */
function createIndexEvents(tokens: readonly string[]): readonly ForkEvent[] {
  const indexAt = isWord(tokens[1], 'unique') ? 2 : 1;
  if (!isWord(tokens[indexAt], 'index')) return [];
  const { at } = pastGuard(
    tokens,
    isWord(tokens[indexAt + 1], 'concurrently') ? indexAt + 2 : indexAt + 1,
  );
  if (isWord(tokens[at], 'on')) {
    const generated = generatedIndex(tokens, at + 1);
    return generated?.op !== 'create-index' ? [] : [needsTable(generated.table), generated];
  }
  const named = qualifiedNameAt(tokens, at);
  if (named === undefined || !isWord(tokens[named.next], 'on')) return [];
  const table = indexedTableAt(tokens, named.next + 1);
  return table === undefined
    ? []
    : [
        needsTable(table.name),
        { op: 'create-index', name: named.name, table: table.name, schema: table.schema },
      ];
}

/** `create [or replace] [materialized] view [if not exists] <name>`. */
function createViewEvents(tokens: readonly string[]): readonly ForkEvent[] {
  const at = isWord(tokens[1], 'or') ? 3 : 1;
  const viewAt = isWord(tokens[at], 'materialized') ? at + 1 : at;
  if (!isWord(tokens[viewAt], 'view')) return [];
  const named = qualifiedNameAt(tokens, pastGuard(tokens, viewAt + 1).at);
  return named === undefined ? [] : [{ op: 'create-view', name: named.name }];
}

function statementEvents(tokens: readonly string[]): readonly ForkEvent[] {
  if (isWord(tokens[0], 'drop')) return dropEvents(tokens);
  if (isWord(tokens[0], 'create')) {
    const index = createIndexEvents(tokens);
    if (index.length > 0) return index;
    const tableAt = isWord(tokens[1], 'unlogged') ? 2 : 1;
    if (!isWord(tokens[tableAt], 'table')) return createViewEvents(tokens);
    const { at, guarded } = pastGuard(tokens, tableAt + 1);
    const named = qualifiedNameAt(tokens, at);
    return named === undefined ? [] : [{ op: 'create-table', table: named.name, guarded }];
  }
  if (isWord(tokens[0], 'alter') && isWord(tokens[1], 'index')) {
    const { at, guarded } = pastGuard(tokens, 2);
    const named = qualifiedNameAt(tokens, at);
    const to = tokens[named === undefined ? 0 : named.next + 2];
    return named !== undefined &&
      isWord(tokens[named.next], 'rename') &&
      isWord(tokens[named.next + 1], 'to') &&
      to !== undefined
      ? [{ op: 'rename-index', name: named.name, schema: named.schema, to: nameOf(to), guarded }]
      : [];
  }
  const altered = alteredTable(tokens);
  if (altered === undefined) return [];
  return [
    ...(isWord(tokens[2], 'if') ? [] : [needsTable(altered.table)]),
    ...itemsOf(tokens.slice(altered.next)).flatMap((part) => alterEvents(altered.table, part)),
  ];
}

/**
 * What a `do` block makes: a name that was gone may be there again. As guarded, because it asks first.
 * What it takes away is not read, since whether that ran is the database's to say, nor is what it
 * makes of a string (`execute`).
 */
function blockEvents(body: string): readonly ForkEvent[] {
  return statementsOf(body).flatMap((statement) => {
    const tokens = tokensOf(statement);
    for (const [at, token] of tokens.entries()) {
      if (!isWord(token, 'alter') && !isWord(token, 'create')) continue;
      const made = statementEvents(tokens.slice(at)).filter(({ op }) =>
        /^(?:add|create)-/.test(op),
      );
      if (made.length > 0) return made.map((event) => ({ ...event, guarded: true }));
    }
    return [];
  });
}

/** Every event of `up`, in apply order: a drop and a re-create in one file cancel by position. */
export const forkEventsOf = (up: string): readonly ForkEvent[] =>
  statementsOf(up).flatMap((statement) => {
    const body = blockBody(statement);
    return body === undefined ? statementEvents(tokensOf(statement)) : blockEvents(body);
  });
