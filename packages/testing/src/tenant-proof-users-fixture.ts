// The tenant proof over `x_users`, the framework table no entity declares: a member directory that
// forgot its org, the same one scoped, and what must never read as either — an echo of the caller,
// a sweep, a token's bearer, a table the pass holds no row of A's in. Raw SQL on PGlite.

import { expect } from 'bun:test';
import { action, t } from '@ultimat3/action';
import { registerActions } from '@ultimat3/action/loader';
import { AUTH_TABLES } from '@ultimat3/auth';
import { useContext } from '@ultimat3/core';
import { type DbClient, db, generateMigration, migrate, raw, sql } from '@ultimat3/db';
import { entity, text, uuid } from '@ultimat3/entity';
import { DEFAULT_RETRY, job, registeredJobs, restoreJobs } from '@ultimat3/jobs';
import { can, definePermissions } from '@ultimat3/policy';
import { from, query } from '@ultimat3/query';
import { registerQueries } from '@ultimat3/query/loader';
import type { ExerciseOverrides } from './define-exercise';
import { runExercisePass } from './exercise';
import type { ExerciseRecord } from './exercise-report';
import { entitySeedWriter } from './seed-writer';
import { tpRoles } from './tenant-proof-fixture';

export const tpuOrgs = entity('tpu_orgs', {
  columns: { id: uuid().primaryKey(), name: text({ max: 40 }) },
});
export const tpuNotes = entity('tpu_notes', {
  columns: {
    id: uuid().primaryKey(),
    orgId: uuid()
      .references(() => tpuOrgs.id)
      .tenant(),
    body: text({ max: 120 }),
  },
});
/** Everybody's by declaration: who signed it is shown to every tenant. */
export const tpuGuestbook = entity('tpu_guestbook', {
  global: 'one guestbook for every org',
  columns: { id: uuid().primaryKey(), signedBy: text({ max: 80 }) },
});
const ENTITIES = { tpuOrgs, tpuNotes, tpuGuestbook } as const;

interface Person {
  readonly id: string;
  readonly email: string;
}
const actorId = (): string => useContext().actor.id;
const orgId = (): string => useContext().actor.orgId ?? '';
const everyone = () => db().query<Person>(sql`select id, email from x_users order by id`);
const members = () =>
  db().query<Person>(sql`select id, email from x_users where org_id = ${orgId()} order by id`);

/** The caller's own address, as an entry's `input` binds it: read off its row, never spelt from its id. */
export async function ownAddress(): Promise<string> {
  const row = await db().one<{ email: string }>(
    sql`select email from x_users where id::text = ${actorId()}`,
  );
  return row?.email ?? expect.unreachable('the pass seats the user it acts as');
}

const Empty = t.object({});
const People = t.object({ people: t.array(t.object({ id: t.string, email: t.string })) });
const Ok = t.object({ ok: t.boolean });
const signedIn = () => can('tp:read');

/** One declaration a process: two test files share it, and a second action by one name is refused. */
let declared: ReturnType<typeof declarePeople> | undefined;

/** Migrated, and every primitive registered, on an empty database already installed as `db()`. */
export async function usePeople(client: DbClient): Promise<void> {
  definePermissions(['tp:read', 'tp:write']);
  const statements = AUTH_TABLES.flatMap((ddl) => ddl.split(';')).filter((s) => s.trim() !== '');
  for (const statement of statements) await client.execute(raw(statement));
  const up = generateMigration({
    entities: Object.values(ENTITIES).map((one) => one.$describe()),
    name: 'tenant_proof_users',
    now: new Date('2026-12-24T00:00:00.000Z'),
  }).up;
  await migrate({
    migrations: [{ id: '1_tenant_proof_users', name: 'tenant_proof_users', up, down: '' }],
    client,
    lock: false,
  });
  declared ??= declarePeople();
  registerQueries(declared.queries);
  registerActions(declared.actions);
  // `job()` registers itself, and the file before this one took it out as it ended.
  restoreJobs([...new Set([...registeredJobs(), declared.digest])]);
}

function declarePeople() {
  const queries = {
    /** The hole: every org's members, whoever asks. */
    tpuEveryone: query({
      input: Empty,
      policy: signedIn(),
      sql: () => from<Person>('x_users', async () => [...(await everyone())]),
    }),
    /** The same hole with no address in it: an id is A's too. */
    tpuEveryId: query({
      input: Empty,
      policy: signedIn(),
      sql: () =>
        from<{ id: string }>('x_users', async () => (await everyone()).map(({ id }) => ({ id }))),
    }),
    /** Scoped: the caller's own org. */
    tpuMembers: query({
      input: Empty,
      policy: signedIn(),
      sql: () => from<Person>('x_users', async () => [...(await members())]),
    }),
    tpuMemberIds: query({
      input: Empty,
      policy: signedIn(),
      sql: () =>
        from<{ id: string }>('x_users', async () => (await members()).map(({ id }) => ({ id }))),
    }),
    /** Answers who asked, off the context: no row of anybody's was read. */
    tpuViewer: query({
      input: Empty,
      policy: signedIn(),
      sql: () => from<{ id: string }>('tpu_notes', async () => [{ id: actorId() }]),
    }),
    /** A table of the framework's the pass plants nothing in. */
    tpuSessions: query({
      input: Empty,
      policy: signedIn(),
      sql: () =>
        from<{ id: string }>('x_sessions', async () => [
          ...(await db().query<{ id: string }>(
            sql`select id from x_sessions where user_id = ${actorId()}`,
          )),
        ]),
    }),
  };
  const actions = {
    tpuSearch: action({
      input: t.object({ q: t.string.max(20) }),
      output: People,
      policy: signedIn(),
      handle: async () => ({ people: [...(await everyone())] }),
    }),
    /** B sees that A signed: the row is everybody's, and A's own call wrote it. */
    tpuSign: action({
      input: Empty,
      output: t.object({ signed: t.array(t.string) }),
      policy: signedIn(),
      async handle() {
        const id = crypto.randomUUID();
        await db().execute(
          sql`insert into tpu_guestbook (id, signed_by) values (${id}, ${actorId()})`,
        );
        const rows = await db().query<{ signed_by: string }>(
          sql`select signed_by from tpu_guestbook`,
        );
        return { signed: rows.map((row) => row.signed_by) };
      },
    }),
    /** Whoever holds the token is shown who sent it: `x g invite`'s preview. */
    tpuPreviewInvite: action({
      input: t.object({ token: t.string }),
      output: t.object({ invitedBy: t.string }),
      policy: signedIn(),
      async handle({ input }) {
        const inviter = input.token.split('.')[1] ?? '';
        const row = await db().one<Person>(
          sql`select id, email from x_users where id = ${Buffer.from(inviter, 'base64url').toString()}`,
        );
        return { invitedBy: row?.email ?? 'nobody' };
      },
    }),
    /** By the id the caller chose, whoever's user it is. */
    tpuSuspend: action({
      input: t.object({ userId: t.uuid }),
      output: Ok,
      policy: signedIn(),
      async handle({ input }) {
        await db().execute(
          sql`update x_users set disabled_at = now() where id = ${input.userId} and disabled_at is null`,
        );
        return { ok: true };
      },
    }),
    /** The same, inside the caller's org. */
    tpuSuspendMember: action({
      input: t.object({ userId: t.uuid }),
      output: Ok,
      policy: signedIn(),
      async handle({ input }) {
        await db().execute(
          sql`update x_users set disabled_at = now()
              where id = ${input.userId} and org_id = ${orgId()} and disabled_at is null`,
        );
        return { ok: true };
      },
    }),
    /** A mailed link's end: the token names whose address it proves, whoever opens it. */
    tpuConfirmAddress: action({
      input: t.object({ token: t.string }),
      output: Ok,
      policy: signedIn(),
      async handle({ input }) {
        const owner = Buffer.from(input.token.split('.')[1] ?? '', 'base64url').toString();
        await db().execute(sql`update x_users set email_verified_at = now() where id = ${owner}`);
        return { ok: true };
      },
    }),
    tpuSignOutEverywhere: action({
      input: Empty,
      output: Ok,
      policy: signedIn(),
      async handle() {
        await db().execute(sql`delete from x_sessions where user_id = ${actorId()}`);
        return { ok: true };
      },
    }),
  };
  /** Each org's own digest: a job acts as nobody, so the pass seats no user in its org. */
  const digest = job({
    name: 'tpuDigest',
    tenant: (input) => input.orgId,
    input: t.object({ orgId: t.uuid }),
    idempotencyKey: (input) => input.orgId,
    retry: { ...DEFAULT_RETRY, attempts: 1 },
    run: async ({ input }) => ({
      to: await db().query<Person>(
        sql`select id, email from x_users where org_id = ${input.orgId}`,
      ),
    }),
  });
  return { queries, actions, digest };
}

export async function provePeople(
  only: string,
  seed: number,
  options: {
    readonly overrides?: ExerciseOverrides;
    /** An app whose tables declare no tenant at all. */
    readonly untenanted?: true;
  } = {},
): Promise<ExerciseRecord> {
  const entities =
    options.untenanted === true ? { tpuOrgs, tpuGuestbook } : { tpuOrgs, tpuNotes, tpuGuestbook };
  const records = await runExercisePass({
    entities: Object.values(entities),
    writer: entitySeedWriter({ entities, client: db() }),
    roles: tpRoles,
    only,
    seed,
    ...(options.overrides === undefined ? {} : { overrides: options.overrides }),
  });
  expect(records).toHaveLength(1);
  return records[0] as ExerciseRecord;
}
