// introspect() against the real embedded catalog: the queries it issues and the schema it builds
// from what Postgres answers. Split from introspect.test.ts, which keeps buildSchema over literal
// rows. Canned rows until issue #1781 — a catalog query Postgres answers differently passed.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { DbStatementEvent } from '@ultimat3/core';
import { resetInstrumentation, subscribe } from '@ultimat3/core';
import { setDbClient } from './client';
import { findTable, introspectSchema } from './introspect';
import { pgliteClient } from './pglite';
import { raw } from './sql';
import { statementsOf } from './statement-split';

// A WASM compile plus an initdb, against bun's 5s default — a hang detector, not a budget.
const PGLITE_BOOT_MS = 30_000;
const client = pgliteClient();
const apply = async (script: string): Promise<void> => {
  for (const statement of statementsOf(script)) await client.execute(raw(statement));
};
let seen: DbStatementEvent[] = [];

// The boot is paid here, under its own timeout: the first statement of a `beforeEach` gets 5 s.
beforeAll(() => client.ping(), PGLITE_BOOT_MS);

afterAll(async () => {
  await client.close();
});

// Every case starts from an empty `public`, and observes only the statements it sent after that.
beforeEach(async () => {
  await apply(`
    drop schema if exists tenant_a cascade;
    drop schema public cascade;
    create schema public;
  `);
  seen = [];
  subscribe('db.statement', (event) => void seen.push(event.payload));
});

afterEach(() => {
  setDbClient(undefined);
  resetInstrumentation();
});

describe('introspect', () => {
  test(
    'sends eight catalog queries and folds what the catalog answers through buildSchema',
    async () => {
      await apply(`
        create table orgs (id uuid primary key);
        create table posts (
          id uuid primary key,
          org_id uuid references orgs (id),
          status text constraint posts_status_check check (status in ('draft', 'live'))
        );
        create function ultimate_append_only_fn() returns trigger language plpgsql
          as $$ begin raise exception 'append only'; end $$;
        create trigger ultimate_append_only before update or delete on posts
          for each row execute function ultimate_append_only_fn();
      `);
      seen = [];

      // The seventh names the partitioned parents (`partitioned-tables.ts`), the eighth the binding
      // policies (`row-security-catalog.ts`); none of either here.
      const schema = await introspectSchema({ client });

      expect(seen).toHaveLength(8);
      const posts = findTable(schema, 'posts');
      expect(posts).not.toHaveProperty('partitioned');
      expect(posts?.columns.map((column) => column.name)).toEqual(['id', 'org_id', 'status']);
      expect(posts?.primaryKey).toEqual(['id']);
      expect(posts?.foreignKeys).toEqual([
        {
          name: 'posts_org_id_fkey',
          columns: ['org_id'],
          referencedTable: 'orgs',
          referencedColumns: ['id'],
          // `confdeltype` as the catalog holds it: `a` (no action) when nothing was declared. The
          // canned row said `null`, a value this query never returns.
          onDelete: 'a',
        },
      ]);
      // Names only. `checks` stays absent on a catalog read — it is the DECLARED side's field, and
      // a rewritten predicate landing on it is what `checkPlan` would then diff a generated one
      // against.
      expect(posts?.checkNames).toEqual(['posts_status_check']);
      expect(posts?.checks).toBeUndefined();
      expect(posts?.triggerNames).toEqual(['ultimate_append_only']);
      expect(posts?.appendOnly).toBeUndefined();
    },
    PGLITE_BOOT_MS,
  );

  test('defaults `exclude` to `[x_migrations]`, so the ledger never appears as a table', async () => {
    await apply('create table x_migrations (id text primary key); create table posts (id uuid);');

    const schema = await introspectSchema({ client });
    expect(schema.tables.map((t) => t.name)).toEqual(['posts']);
  });

  test('an explicit `exclude` overrides the default rather than adding to it', async () => {
    await apply('create table x_migrations (id text primary key); create table scratch (id text);');

    const schema = await introspectSchema({ client, exclude: ['scratch'] });
    // x_migrations is back, because passing `exclude` replaced the default rather than adding to it.
    expect(schema.tables.map((t) => t.name)).toEqual(['x_migrations']);
  });

  test('`schema` option is threaded into every query and the returned rows', async () => {
    await apply(`
      create table public.posts (id uuid primary key);
      create schema tenant_a;
      create table tenant_a.posts (id uuid primary key, title text);
    `);
    seen = [];

    const schema = await introspectSchema({ client, schema: 'tenant_a' });
    const posts = findTable(schema, 'posts');
    expect(posts?.schema).toBe('tenant_a');
    // `public.posts` has one column: two means the tenant's table, and only it, was read.
    expect(posts?.columns.map((column) => column.name)).toEqual(['id', 'title']);
    // All eight reads first: `every` over no events at all is `true`.
    expect(seen).toHaveLength(8);
    expect(seen.every((event) => event.values.includes('tenant_a'))).toBe(true);
  });

  // `= any(conkey)` joined each side independently: for a two-column key that is a cross product,
  // four rows where there are two, so `array_agg` emitted duplicated, misaligned column pairs.
  // Both lists are declared OUT of `attnum` order, so a query ordering by `attnum` swaps them.
  test('the foreign-key query pairs conkey with confkey by ordinality, never with `= any`', async () => {
    await apply(`
      create table users (id uuid, tenant_id uuid, primary key (tenant_id, id));
      create table memberships (
        id uuid primary key,
        user_id uuid not null,
        org_id uuid not null,
        foreign key (org_id, user_id) references users (tenant_id, id)
      );
    `);

    const memberships = findTable(await introspectSchema({ client }), 'memberships');
    expect(memberships?.foreignKeys.map((key) => [key.columns, key.referencedColumns])).toEqual([
      [
        ['org_id', 'user_id'],
        ['tenant_id', 'id'],
      ],
    ]);
  });

  test('the CHECK query reads conname and never a definition', async () => {
    await apply(`create table posts (n int constraint posts_n_check check (n between 1 and 9));`);
    seen = [];

    const posts = findTable(await introspectSchema({ client }), 'posts');
    // The whole reason this query is name-only: `pg_get_constraintdef` answers Postgres' own
    // rewriting of the predicate (`n >= 1 AND n <= 9`), which no generated spelling can equal — so
    // a `checks` filled from it makes `x db gen` drop and re-add every constraint, forever.
    expect(posts?.checkNames).toEqual(['posts_n_check']);
    expect(posts?.checks).toBeUndefined();
    const checks = seen.find((event) => event.text.includes("contype = 'c'"));
    expect(checks?.text).toContain('c.conname as constraint_name');
    expect(checks?.text).not.toContain('pg_get_constraintdef');
  });

  test('with no `client` option the ambient client is used, so `x db` needs no wiring', async () => {
    await apply('create table posts (id uuid primary key);');
    setDbClient(client);
    seen = [];

    const schema = await introspectSchema();

    expect(seen).toHaveLength(8);
    expect(schema.tables.map((t) => t.name)).toEqual(['posts']);
  });

  // Eight catalog reads, none depending on another's answer: serial, a remote database paid eight
  // round trips at every CLI command and every boot drift check. Every read is held unanswered, so
  // a serial loop has exactly one in flight however many turns pass; all eight means sent together.
  test('the eight catalog reads are in flight together', async () => {
    await apply('create table posts (id uuid primary key);');
    let inFlight = 0;
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holding: typeof client = {
      ...client,
      query: async <T>(fragment: Parameters<typeof client.query>[0]) => {
        inFlight += 1;
        await held;
        return client.query<T>(fragment);
      },
    };
    seen = [];
    const reading = introspectSchema({ client: holding });
    for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
    expect(inFlight).toBe(8);
    release();
    expect(findTable(await reading, 'posts')?.primaryKey).toEqual(['id']);
    expect(seen).toHaveLength(8);
  });
});
