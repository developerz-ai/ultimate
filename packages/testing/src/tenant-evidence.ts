// How far A's own `x_users` row in A's answer goes as evidence. It shows that ONE read found A, so it
// settles the tenant proof only for a call that read nothing else: a search of a tenant's table beside
// it that gave A nothing would give B nothing either, leak or not (`unproven`, as with no row at all).

import type { TenantUser } from './tenant-users';
import { answersUser, USERS_TABLE } from './tenant-users';

/** One statement a call sent: its text, the rows it answered, the entity a repository sent it for. */
export interface SentRead {
  readonly text: string;
  readonly rows: number;
  readonly entity?: string | undefined;
}

/** What one call read: every statement, and whether it dialled out — a mocked host included. */
export interface CallSources {
  readonly statements: readonly SentRead[];
  readonly dialled: boolean;
}

const WORDS = /[\p{L}_][\p{L}\p{N}_$]*/gu;
const PLAIN = /^[\p{L}_][\p{L}\p{N}_$]*$/u;

/** The `names` that `text` holds as a word, or anywhere for one only quotes can spell. */
const namedIn = (text: string, names: ReadonlySet<string>): readonly string[] => {
  const lower = text.toLowerCase();
  const words = new Set(lower.match(WORDS) ?? []);
  return [...names].filter((name) => (PLAIN.test(name) ? words.has(name) : lower.includes(name)));
};

/** `x_users` as a source, not as the qualifier of a column. */
const USERS = /\bx_users\b(?!"?\s*\.)/gi;
const usersReads = (call: CallSources): number =>
  call.statements.reduce((sum, one) => sum + (one.text.match(USERS)?.length ?? 0), 0);

export interface EvidenceOptions {
  /** `appRelations` and the declared tables, `x_users` and every `entity({ global })` one left out. */
  readonly others: ReadonlySet<string>;
  /** The entities declared `global`, by name: a repository's read of one is nobody's row. */
  readonly globals: ReadonlyMap<string, string> | undefined;
  /** B's two calls and A's: a cache B filled leaves A's own call with no statement to show. */
  readonly calls: readonly CallSources[];
}

/** What the calls read beside `x_users` that holds, or may hold, a tenant's rows: each once, sorted. */
export function readBeside(options: EvidenceOptions): readonly string[] {
  const { others, globals, calls } = options;
  const beside = new Set<string>();
  for (const call of calls) {
    if (call.dialled) beside.add('a call out');
    for (const { text, entity } of call.statements) {
      const named = namedIn(text, others);
      for (const name of named) beside.add(name);
      // The memory driver sends no SQL: the entity is all that says what it read.
      if (entity !== undefined && named.length === 0 && globals?.has(entity) !== true) {
        beside.add(entity);
      }
    }
  }
  return [...beside].sort();
}

/**
 * Whether A's answer shows that the read of `x_users` found A: one read of it a call, which answered
 * a row. Two, and the row is one's while the other may have found nothing; none found, and A's id in
 * the answer is `ctx.actor.id` handed back.
 */
export function usersReadFoundA(
  user: TenantUser | undefined,
  output: unknown,
  own: readonly CallSources[],
  calls: readonly CallSources[],
): boolean {
  if (calls.some((call) => usersReads(call) > 1)) return false;
  const reads = own.flatMap((call) =>
    call.statements.filter((one) => usersReads({ statements: [one], dialled: false }) > 0),
  );
  const found = reads.length > 0 && reads.every((one) => one.rows > 0);
  return found && answersUser(user, output, [USERS_TABLE]);
}
