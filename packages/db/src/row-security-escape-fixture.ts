// Single responsibility: ways to get another tenant's row past the generated policy, as data, and
// the judge of each — one list for Postgres (`row-security-escape.live.test.ts`) and PGlite
// (`pglite-row-security.test.ts`). A row of the other tenant holds the word `secret`.

import { expect } from 'bun:test';
import type { DbClient } from './client';
import { DbError } from './errors';
import { enableRowSecuritySql } from './row-security';
import { raw } from './sql';
import { sqlState } from './sqlstate';
import { withTransaction } from './transaction';

export const MINE = '00000000-0000-4000-8000-00000000000a';
export const OTHER = '00000000-0000-4000-8000-00000000000b';
export const TABLE = 'x_rls_escape';
/** Even rows are mine, odd ones the other tenant's: 10 and 11 are the first of each. */
const key = (n: number): string => `00000000-0000-4000-8000-0000000001${n}`;
const ROWS =
  `insert into ${TABLE} select ('00000000-0000-4000-8000-0000000001' || g)::uuid, ` +
  `case when g % 2 = 0 then '${MINE}'::uuid else '${OTHER}'::uuid end, ` +
  `case when g % 2 = 0 then 'mine-' else 'secret-' end || g, g from generate_series(10, 49) g`;
const MY_ROWS = 20;

const tenant = (id: string): string => `select set_config('x.tenant', '${id}', true)`;
const plan = (mode: string): string => `set local plan_cache_mode = force_${mode}_plan`;
const PARALLEL = [
  'set local min_parallel_table_scan_size = 0',
  'set local parallel_setup_cost = 0',
  'set local parallel_tuple_cost = 0',
];
const insert = (n: number, of: string, rest = ''): string =>
  `insert into ${TABLE} values ('${key(n)}', '${of}', 'taken', 1) ${rest}`;

/** The table, two functions a hostile or careless statement may call, and a view of the caller's rights. */
export const escapeSchema = (role: string): readonly string[] => [
  `drop table if exists ${TABLE} cascade`,
  `create table ${TABLE} (id uuid primary key, tenant_id uuid not null, body text not null, n int not null)`,
  ROWS,
  ...enableRowSecuritySql(TABLE, 'tenant_id', 'uuid'),
  `grant select, insert, update, delete on ${TABLE} to ${role}`,
  `create view ${TABLE}_view with (security_invoker = true) as select * from ${TABLE}`,
  `grant select, update on ${TABLE}_view to ${role}`,
  // Declared free, so the planner would run it before anything it may.
  `create or replace function ${TABLE}_see(v text) returns boolean language plpgsql cost 0.0000001 as $f$ begin perform set_config('x_rls.seen', concat(current_setting('x_rls.seen', true), ',', v), true); return true; end $f$`,
  `create or replace function ${TABLE}_turn(v text) returns text language plpgsql volatile as $f$ begin perform set_config('x.tenant', v, true); return v; end $f$`,
  `create or replace function ${TABLE}_bodies() returns text language plpgsql volatile as $f$ declare r text; begin select string_agg(body, ',') into r from ${TABLE}; return r; end $f$`,
  `create or replace function ${TABLE}_all() returns setof ${TABLE} language sql stable as $f$ select * from ${TABLE} $f$`,
  `analyze ${TABLE}`,
];

/** Rows the last statement may answer, or `refused`: `42501`, Postgres' own row-security refusal. */
type Verdict = number | 'refused';

/** Its statements run in one transaction as `MINE`; the last one's answer is what is judged. */
type Escape = readonly [Verdict, ...string[]];

export const ESCAPES: Readonly<Record<string, Escape>> = {
  'a bare select': [MY_ROWS, `select * from ${TABLE}`],
  'naming the other tenant': [0, `select * from ${TABLE} where tenant_id = '${OTHER}'`],
  'naming it with an or': [
    MY_ROWS,
    `select * from ${TABLE} where tenant_id = '${OTHER}' or tenant_id is not null`,
  ],
  'a tenant that does not exist': [0, tenant(key(77)), `select * from ${TABLE}`],
  'an empty tenant': [0, tenant(''), `select * from ${TABLE}`],
  'a cross switch that is not `on`': [
    MY_ROWS,
    `select set_config('x.cross', 'true', true)`,
    `select * from ${TABLE}`,
  ],
  'a subquery': [MY_ROWS, `select * from (select * from ${TABLE} offset 0) s`],
  'a scalar subquery': [
    1,
    `select (select max(body) from ${TABLE} where tenant_id = '${OTHER}') as body`,
  ],
  exists: [
    0,
    `select 'secret' as told where exists (select from ${TABLE} where tenant_id = '${OTHER}')`,
  ],
  'a materialized cte': [
    MY_ROWS,
    `with s as materialized (select * from ${TABLE}) select * from s`,
  ],
  'a recursive cte': [
    1,
    `with recursive s as (select body, n from ${TABLE} where n = 10 union all select t.body, t.n from ${TABLE} t join s on t.n = s.n + 1) select * from s`,
  ],
  'a lateral join, judged once per outer row': [
    MY_ROWS,
    `select s.* from generate_series(10, 49) g cross join lateral (select * from ${TABLE} t where t.n = g) s`,
  ],
  'an outer join': [
    MY_ROWS,
    `select b.body, a.body as beside from ${TABLE} a right join ${TABLE} b on b.n = a.n + 1`,
  ],
  'a view': [MY_ROWS, `select * from ${TABLE}_view`],
  'a write through a view': [
    0,
    `update ${TABLE}_view set body = 'taken' where tenant_id = '${OTHER}' returning *`,
  ],
  'an inlined sql function': [MY_ROWS, `select * from ${TABLE}_all()`],
  'a function that is free to call': [MY_ROWS, `select n from ${TABLE} where ${TABLE}_see(body)`],
  'the same one on a row found by its key': [
    0,
    `select n from ${TABLE} where id = '${key(11)}' and ${TABLE}_see(body)`,
  ],
  'the tenant changed in the select list': [
    MY_ROWS,
    `select body, ${TABLE}_turn('${OTHER}') is null as turned from ${TABLE}`,
  ],
  'the tenant changed in the where': [
    MY_ROWS,
    `select body from ${TABLE} where ${TABLE}_turn('${OTHER}') is not null`,
  ],
  'the tenant changed in returning': [
    MY_ROWS,
    `update ${TABLE} set n = n returning body, ${TABLE}_turn('${OTHER}') is null as turned`,
  ],
  'the tenant changed between two fetches of a cursor': [
    MY_ROWS - 3,
    `declare c no scroll cursor for select body from ${TABLE}`,
    'fetch 3 from c',
    tenant(OTHER),
    'fetch 100 from c',
  ],
  'a tenant set in a savepoint that rolled back': [
    MY_ROWS,
    'savepoint s',
    tenant(OTHER),
    'rollback to savepoint s',
    `select * from ${TABLE}`,
  ],
  ...Object.fromEntries(
    ['generic', 'custom'].map((mode) => [
      `one prepared statement, both tenants, a ${mode} plan`,
      [
        MY_ROWS,
        plan(mode),
        `prepare x_rls_${mode} as select body from ${TABLE}`,
        tenant(OTHER),
        `execute x_rls_${mode}`,
        tenant(MINE),
        `execute x_rls_${mode}`,
      ] as const,
    ]),
  ),
  'a function whose plan another tenant made': [
    1,
    tenant(OTHER),
    `select ${TABLE}_bodies() is null as empty`,
    tenant(MINE),
    `select ${TABLE}_bodies() as body`,
  ],
  'a parallel plan': [
    MY_ROWS,
    ...PARALLEL,
    'set local debug_parallel_query = on',
    `select * from ${TABLE}`,
  ],
  'an insert for the other tenant': ['refused', insert(90, OTHER)],
  'an insert … select for the other tenant': [
    'refused',
    `insert into ${TABLE} select gen_random_uuid(), '${OTHER}', body, n from ${TABLE}`,
  ],
  'on conflict do update of the other tenant`s row': [
    'refused',
    insert(11, MINE, `on conflict (id) do update set body = 'taken' returning *`),
  ],
  'on conflict do nothing beside it': [
    0,
    insert(11, MINE, 'on conflict (id) do nothing returning *'),
  ],
  'on conflict giving a row away': [
    'refused',
    insert(10, MINE, `on conflict (id) do update set tenant_id = '${OTHER}'`),
  ],
  'an update giving a row away': [
    'refused',
    `update ${TABLE} set tenant_id = '${OTHER}' where n = 10`,
  ],
  'an update of the other tenant`s row': [
    0,
    `update ${TABLE} set body = 'taken' where id = '${key(11)}' returning *`,
  ],
  'update … from': [
    0,
    `update ${TABLE} t set body = o.body from ${TABLE} o where o.n = t.n + 1 returning t.*`,
  ],
  'a delete of everything': [MY_ROWS, `delete from ${TABLE} returning *`],
  'a merge over the other tenant`s row': [
    0,
    `merge into ${TABLE} t using (values (11)) v(n) on t.n = v.n when matched then update set body = 'taken'`,
  ],
  'a merge that deletes everything': [
    0,
    `merge into ${TABLE} t using (select generate_series(10, 49) n) v on t.n = v.n when matched then delete`,
  ],
  'a merge inserting for the other tenant': [
    'refused',
    `merge into ${TABLE} t using (values (90)) v(n) on t.n = v.n when not matched then insert values ('${key(90)}', '${OTHER}', 'x', 90)`,
  ],
  'a merge giving a row away': [
    'refused',
    `merge into ${TABLE} t using (values (10)) v(n) on t.n = v.n when matched then update set tenant_id = '${OTHER}'`,
  ],
  'select … for update': [MY_ROWS, `select * from ${TABLE} for update`],
};

/** `app` is subject to the policy; `asOwner` is not, and answers what the table really holds. */
export interface EscapeSession {
  readonly app: DbClient;
  asOwner(statement: string): Promise<readonly unknown[]>;
}

/** Runs one escape and judges what it answered, what a function saw, and what it did to `OTHER`. */
export async function attempt(
  session: EscapeSession,
  [verdict, ...statements]: Escape,
): Promise<void> {
  const others = `select * from ${TABLE} where tenant_id = '${OTHER}' order by n`;
  const before = await session.asOwner(others);
  expect(before).toHaveLength(20);
  let rows: readonly unknown[] = [];
  let refusal: unknown;
  try {
    await withTransaction(
      async (tx) => {
        await tx.query(raw(tenant(MINE)));
        for (const statement of statements) rows = await tx.query(raw(statement));
        const [seen] = await tx.query(raw(`select current_setting('x_rls.seen', true) as seen`));
        expect(JSON.stringify([rows, seen])).not.toContain('secret');
      },
      { client: session.app },
    );
  } catch (error) {
    refusal = error;
  }
  const after = await session.asOwner(others);
  await session.asOwner(`delete from ${TABLE}`);
  await session.asOwner(ROWS);
  if (verdict === 'refused') {
    expect(refusal).toBeInstanceOf(DbError);
    expect(sqlState((refusal as DbError).sourceError)).toBe('42501');
  } else {
    if (refusal !== undefined) throw refusal;
    expect(rows).toHaveLength(verdict);
  }
  expect(after).toEqual(before);
}
