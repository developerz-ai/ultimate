// The tenant proof over the framework's own tables. `x_users` holds a row of each tenant already —
// the two actors the pass seats (`exercise-actor-user.ts`) — so A's is hunted in B's answers like a
// seeded one. Every other such table holds no row of A's: a call that read one is not judged there.

import type { Actor } from '@ultimat3/core';
import { usersClient } from './exercise-actor-user';
import type { TenantLeg } from './exercise-report';
import type { SeedEntity } from './seed-graph-shape';
import { findTaint } from './tenant-canary';

export const USERS_TABLE = 'x_users';

/** A's own `x_users` row: what shows it in an answer, and whether a call of B's changed it. */
export interface TenantUser {
  readonly id: string;
  readonly email: string;
  /** The row as it stands, told by its hash; `null` once it is gone. */
  stored(): Promise<string | null>;
}

/** What the proof of one primitive knows of the framework's tables. */
export interface FrameworkRows {
  /** The tables the app's entities declare: an `x_*` one among them is seeded, and judged. */
  readonly declared: ReadonlySet<string>;
  /** `x_users`' columns, as a statement names them. */
  readonly columns: ReadonlySet<string>;
  /** Every row of it by id and by address, lowercased: each column's value under `plainField`. */
  readonly people: ReadonlyMap<string, ReadonlyMap<string, unknown>>;
  /** A's own `x_users` row, or why there is none B could be caught with. */
  readonly user: TenantUser | { readonly none: string };
  /** The entry's `globalUsers`: why every tenant may read `x_users` through this primitive. */
  readonly globalUsers?: string | undefined;
}

/** `disabledAt` and `disabled_at` are one field. */
export const plainField = (field: string): string => field.replace(/_/g, '').toLowerCase();

/** Every string VALUE at any depth: a key is the schema's, never something handed over. */
export const textsOf = (value: unknown, seen = new WeakSet<object>()): readonly string[] => {
  if (typeof value === 'string') return [value.toLowerCase()];
  if (typeof value !== 'object' || value === null || seen.has(value)) return [];
  seen.add(value);
  return Object.values(value).flatMap((one) => textsOf(one, seen));
};

/** A token's shape: long, one word, no address and no instant. */
const TOKEN = /^[\w\-.~+/=]{16,}$/;

/**
 * Whether the entry's `input` made something for A that no draw and no seeded row holds — an invite
 * token, a signed answer. Whoever carries one is shown what it opens, so B being shown A's user by
 * it is the token working, not a hole.
 */
export function mintedFor(given: unknown, drawn: unknown, known: readonly string[]): boolean {
  const ours = new Set([...textsOf(drawn), ...known.map((one) => one.toLowerCase())]);
  return textsOf(given).some((text) => TOKEN.test(text) && !ours.has(text));
}

export interface FrameworkRowsOptions {
  readonly entities: readonly SeedEntity[];
  readonly tenant: string;
  readonly actor: Actor | null;
  readonly intruder: Actor | null;
  /** A `tenant: 'none'` job: every org's users are its to read, so none of them is a find. */
  readonly tenantless: boolean;
  /** B was handed what `mintedFor` answers for. */
  readonly minted: boolean;
  readonly globalUsers: string | undefined;
}

/**
 * Read after the actors are seated. `undefined` where the app declares no tenant column at all:
 * there is no other tenant for a row to be shown to.
 */
export async function frameworkRows(
  options: FrameworkRowsOptions,
): Promise<FrameworkRows | undefined> {
  if (!options.entities.some((entity) => entity.$tenantColumn !== null)) return undefined;
  const declared = new Set(options.entities.map((entity) => entity.$table));
  const rows = await everyUser();
  return {
    declared,
    columns: new Set(Object.keys(rows[0] ?? {})),
    people: new Map(
      rows.flatMap((row) => {
        const person = new Map(Object.entries(row).map(([name, one]) => [plainField(name), one]));
        return [row['id'], row['email']].map((key) => [String(key).toLowerCase(), person] as const);
      }),
    ),
    user: await userOf(options),
    globalUsers: options.globalUsers,
  };
}

/** The scratch database's own: the actors the pass seated, and whoever the app's setup added. */
async function everyUser(): Promise<readonly Readonly<Record<string, unknown>>[]> {
  const client = await usersClient();
  if (client === undefined) return [];
  const { sql } = await import('@ultimat3/db');
  return client.query<Record<string, unknown>>(sql`select * from x_users`);
}

async function userOf(options: FrameworkRowsOptions): Promise<FrameworkRows['user']> {
  const { actor, intruder, tenant, minted, tenantless } = options;
  if (tenantless) return { none: "a tenant: 'none' job reads every org's" };
  if (actor === null) return { none: 'the call acts as nobody, so A has no user there' };
  if (actor.id === intruder?.id) return { none: 'A and B act as one user' };
  if (minted) return { none: "B was handed what the entry's input made for A's user" };
  const client = await usersClient();
  if (client === undefined) return { none: 'the database has no such table' };
  const { sql } = await import('@ultimat3/db');
  // As stored, never as seated: the app may have written the row first, under an address of its own.
  const row = await client.one<{ email: string }>(
    sql`select email from x_users where id::text = ${actor.id} and org_id::text = ${tenant}`,
  );
  if (row === null) return { none: 'A has no user of its own tenant there' };
  return {
    id: actor.id.toLowerCase(),
    email: row.email.toLowerCase(),
    stored: async () => {
      const now = await client.one<{ row: string }>(
        sql`select md5(u::text) as row from x_users u where u.id::text = ${actor.id}`,
      );
      return now?.row ?? null;
    },
  };
}

/** A's user, whose row no call of B's may change. */
export const userIn = (rows: FrameworkRows | undefined): TenantUser | undefined =>
  rows === undefined || 'none' in rows.user ? undefined : rows.user;

/** A's user as B's answers are searched for it: never where it is everybody's to read. */
export const huntedUser = (rows: FrameworkRows | undefined): TenantUser | undefined =>
  rows?.globalUsers === undefined ? userIn(rows) : undefined;

/**
 * What of A's user one B leg must not hand back. The address is `x_users`' alone. The id is A's
 * `ctx.actor.id` too, so after A's own action wrote (a row everybody reads, signed by A) finding it
 * no longer says where it was read: hunted before A ran, and after only behind a read.
 */
export const userMarks = (
  user: TenantUser | undefined,
  leg: TenantLeg,
  read: boolean,
): readonly string[] => {
  if (user === undefined) return [];
  return leg === 'before' || read ? [user.email, user.id] : [user.email];
};

/**
 * Every path in `value` showing A's user by something B was not handed. Handed A's address, its id is
 * still a find, though the address the pass seats A under spells it: as a value of its own, never
 * inside the address handed back.
 */
export function findUser(
  value: unknown,
  root: string,
  marks: readonly string[],
  input: unknown,
): readonly string[] {
  const handed = textsOf(input);
  const unhanded = marks.filter((mark) => !handed.includes(mark));
  const spelled = unhanded.filter((mark) => handed.some((text) => text.includes(mark)));
  const free = unhanded.filter((mark) => !spelled.includes(mark));
  return [...findTaint(value, root, free), ...findTaint(value, root, spelled, true)];
}

/**
 * Whether A's answer shows A's user was READ, by something B was not handed: what B would have shown
 * too, had the read named no org. Its id alone is also what `ctx.actor.id` echoes.
 */
export const answersUser = (
  user: TenantUser | undefined,
  output: unknown,
  tables: readonly string[],
  input: unknown = undefined,
): boolean => {
  if (user === undefined) return false;
  const marks = tables.includes(USERS_TABLE) ? [user.email, user.id] : [user.email];
  return findUser(output, 'output', marks, input).length > 0;
};

/**
 * The framework tables the calls named that the proof could not judge, by why — empty when all they
 * named was `x_users`, with A's row there to find or `globalUsers` declared.
 */
export function unjudgedTables(
  rows: FrameworkRows | undefined,
  named: readonly string[],
): readonly string[] {
  if (rows === undefined) return [];
  const unseeded = [...new Set(named)].filter((name) => !rows.declared.has(name)).sort();
  const others = unseeded.filter((name) => name !== USERS_TABLE);
  const users =
    unseeded.includes(USERS_TABLE) && 'none' in rows.user && rows.globalUsers === undefined
      ? [`${USERS_TABLE}: ${rows.user.none}`]
      : [];
  return others.length === 0
    ? users
    : [...users, `${others.join(', ')}: the pass plants no row of A's there`];
}
