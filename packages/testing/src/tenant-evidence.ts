// How far A's own `x_users` row in A's answer goes as evidence. It shows that ONE read found A, so it
// proves a query only when everything the query did is accounted for: every statement and event of its
// three runs, every text of its input, every empty place in its answer. What is not recognised is not
// guessed at: it is named, and the query stays `unproven`.

import type { FrameworkRows, TenantUser } from './tenant-users';
import { answersUser, plainField, textsOf, USERS_TABLE } from './tenant-users';
import type { UsersStatement } from './users-statement';
import { usersStatement } from './users-statement';

/** One statement a call sent: its text, the rows it answered, the entity a repository sent it for. */
export interface SentRead {
  readonly text: string;
  readonly rows: number;
  readonly entity?: string | undefined;
}

/** What one call read, as `exercise-room-sources.ts` saw it. */
export interface CallSources {
  readonly statements: readonly SentRead[];
  /** Each disk asked, and any call out, a mocked host's included. */
  readonly outside: readonly string[];
  /** Each cache lookup in order, by tier and key. */
  readonly lookups: readonly { readonly key: string; readonly hit: boolean }[];
}

export interface Evidence {
  readonly framework: FrameworkRows;
  /** The entities declared `global`, by name: a repository's read of one is nobody's row. */
  readonly globals: ReadonlyMap<string, string> | undefined;
  /** B's first call, A's own, B's second, in the order they ran. */
  readonly calls: readonly CallSources[];
  readonly own: readonly CallSources[];
  /** A's own first input, which B sent too. */
  readonly input: unknown;
  readonly output: unknown;
}

/** `begin`, `commit`, `savepoint s1`: words alone, so nothing rides behind one. */
const TRANSACTION = /^\s*(?:begin|commit|rollback|savepoint|release)(?:\s+\w+)*\s*;?\s*$/i;

const statementOf = (one: SentRead, { columns }: FrameworkRows): UsersStatement =>
  usersStatement(one.text, columns);

/** What the calls did that is no read of `x_users` nor a repository's of a `global` entity. */
function unaccounted({ framework, globals, calls }: Evidence): readonly string[] {
  const beside = new Set<string>();
  const loaded = new Set<string>();
  for (const call of calls) {
    for (const source of call.outside) beside.add(source);
    // A hit is the statement that filled it, seen here, or a value that was there before any of them.
    for (const { key, hit } of call.lookups) {
      if (!hit) loaded.add(key);
      else if (!loaded.has(key)) beside.add('a value cached before the proof');
    }
    for (const one of call.statements) {
      // Attributed, or hand-written: only a repository says which database a table's name is one of.
      if (one.entity !== undefined) {
        if (globals?.has(one.entity) !== true) beside.add(one.entity);
        continue;
      }
      if (TRANSACTION.test(one.text)) continue;
      const { unplaced, reads } = statementOf(one, framework);
      for (const name of unplaced) beside.add(name);
      if (unplaced.length === 0 && reads === 0) beside.add('a statement that names no table');
    }
  }
  // As met, a statement's tables before its other words: the first named is the one to look at.
  return [...beside];
}

const isEmpty = (value: unknown): boolean =>
  value === null ||
  value === undefined ||
  (Array.isArray(value) && value.length === 0) ||
  (typeof value === 'object' && !(value instanceof Date) && Object.keys(value).length === 0);

/**
 * Every place in A's answer that holds nothing: an empty list or map, a null where a row would be. A
 * field is excused only on a user's own row, told by the id or address in it, and only where that row
 * holds nothing either; `nextCursor: null` is the end of core's `Page`.
 */
export function emptiesIn(output: unknown, people: FrameworkRows['people']): readonly string[] {
  const seen = new WeakSet<object>();
  const within = (value: unknown, path: string): readonly string[] => {
    if (isEmpty(value)) return [path];
    if (typeof value !== 'object' || value === null || seen.has(value)) return [];
    seen.add(value);
    if (Array.isArray(value)) return value.flatMap((one, i) => within(one, `${path}[${i}]`));
    const person = Object.values(value)
      .map((one) => (typeof one === 'string' ? people.get(one.toLowerCase()) : undefined))
      .find((one) => one !== undefined);
    return Object.entries(value).flatMap(([field, one]) => {
      const column = plainField(field);
      const own = person?.has(column) === true && isEmpty(person.get(column));
      const excused = isEmpty(one) && (own || (field === 'nextCursor' && one === null));
      return excused ? [] : within(one, `${path}.${field}`);
    });
  };
  return within(output, 'output');
}

/**
 * The fields of the input holding a text that is no value of A's own row, shown in A's answer. A search
 * by any other word found nothing of A's, whichever table, index or `or email = $2` it went to; by one
 * of A's own, B sent it too, and would have been handed A's row (`answersUser`).
 */
function textsNotOwn({ framework, input, output }: Evidence): readonly string[] {
  const user = 'none' in framework.user ? undefined : framework.people.get(framework.user.id);
  const shown = new Set(textsOf(output));
  const own = new Set(textsOf([...(user?.values() ?? [])]).filter((text) => shown.has(text)));
  const foreign = (value: unknown): boolean => textsOf(value).some((text) => !own.has(text));
  if (typeof input !== 'object' || input === null) return foreign(input) ? ['input'] : [];
  return Object.entries(input).flatMap(([field, value]) =>
    foreign(value) ? [`input.${field}`] : [],
  );
}

const SHOWN = 3;
const listed = (names: readonly string[]): string =>
  `${names.slice(0, SHOWN).join(', ')}${names.length > SHOWN ? ` and ${String(names.length - SHOWN)} more` : ''}`;

/** What the call did that A's own user in A's answer does not account for, or `undefined`. */
export function unvouched(evidence: Evidence): string | undefined {
  const beside = unaccounted(evidence);
  if (beside.length > 0) {
    return `A's own row in its answer speaks for one read of ${USERS_TABLE}, and the query did more (${listed(beside)}) that gave A nothing, so B's answers had nothing of it to leak`;
  }
  const empty = emptiesIn(evidence.output, evidence.framework.people);
  if (empty.length > 0) {
    return `A's answer held nothing at ${listed(empty)}, so B's had nothing there to leak: bind an input that finds a row of A's`;
  }
  const texts = textsNotOwn(evidence);
  return texts.length === 0
    ? undefined
    : `${listed(texts)} is no value of A's own row in A's answer, so a search by it found nothing of A's to leak: bind A's own in the entry's input: useContext().actor.id, or the address on that user's row`;
}

/**
 * Whether A's answer shows that the read of `x_users` found A: one read of it a call, which answered
 * a row. Two, and the row is one's while the other may have found nothing; none found, and A's id in
 * the answer is `ctx.actor.id` handed back.
 */
export function usersReadFoundA(user: TenantUser | undefined, evidence: Evidence): boolean {
  const reads = (one: SentRead): number =>
    one.entity === undefined ? statementOf(one, evidence.framework).reads : 0;
  const twice = evidence.calls.some(
    (call) => call.statements.reduce((sum, one) => sum + reads(one), 0) > 1,
  );
  if (twice) return false;
  const own = evidence.own.flatMap((call) => call.statements.filter((one) => reads(one) > 0));
  const found = own.length > 0 && own.every((one) => one.rows > 0);
  return found && answersUser(user, evidence.output, [USERS_TABLE], evidence.input);
}
