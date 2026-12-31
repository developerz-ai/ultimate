// The plan over the framework DDL: every shipped statement is one the catalog can answer for, a
// current schema plans nothing, and a step never names two tables that a running job could hold.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { PgliteClient } from '@ultimat3/db';
import { pgliteClient, raw } from '@ultimat3/db';
import { applyFrameworkSchema, frameworkTableNames } from './framework-schema';
import {
  FRAMEWORK_STATEMENTS,
  type FrameworkCatalog,
  nextSchemaStep,
  readFrameworkCatalog,
  targetOf,
} from './framework-schema-plan';

const NONE: ReadonlySet<string> = new Set();
const EMPTY: FrameworkCatalog = { relations: new Map(), functions: new Set() };
/** A WASM compile plus an initdb, against bun's 5s default — a hang detector, not a budget. */
const PGLITE_BOOT_MS = 60_000;

describe('unit · targetOf', () => {
  test('every statement the framework ships is one the catalog can answer for', () => {
    // An unreadable one is sent on every deploy, which takes its table's lock with nothing to add.
    const unreadable = FRAMEWORK_STATEMENTS.filter(({ target }) => target.kind === 'unknown');
    expect(unreadable.map(({ pkg, text }) => ({ pkg, text }))).toEqual([]);
  });

  test('a comment above a statement, and one that names another table, is not read as it', () => {
    expect(
      targetOf('\n-- create table if not exists x_other (\nalter table x_a set unlogged\n'),
    ).toEqual({ kind: 'persistence', table: 'x_a', unlogged: true });
  });

  test('a shape nobody listed is unknown, never guessed at', () => {
    expect(targetOf('alter table x_a drop column b').kind).toBe('unknown');
    expect(targetOf('create index x_a_idx on x_a (b)').kind).toBe('unknown');
  });
});

describe('unit · nextSchemaStep', () => {
  let client: PgliteClient;
  beforeAll(async () => {
    client = pgliteClient();
    await applyFrameworkSchema((statement) => client.execute(raw(statement)));
  }, PGLITE_BOOT_MS);
  afterAll(async () => {
    await client.close();
  });

  const plan = async (stamped = true) =>
    nextSchemaStep({ catalog: await readFrameworkCatalog(client), stamped, ran: NONE });
  /** Run `ddl`, read the plan, and put the schema back. */
  const planAfter = async (...ddl: readonly string[]) => {
    await client.execute(raw('begin'));
    try {
      for (const statement of ddl) await client.execute(raw(statement));
      return (await plan()).map(({ target }) => target);
    } finally {
      await client.execute(raw('rollback'));
    }
  };

  test('a schema this build applied needs nothing', async () => {
    expect(await plan()).toEqual([]);
  });

  test('another build applied last: only the function, whose body is not read back', async () => {
    expect((await plan(false)).map(({ target }) => target)).toEqual([
      { kind: 'function', name: 'x_meter_key_counted' },
    ]);
  });

  test('an empty database gets the whole schema in one step, less the drops of what never was', () => {
    const step = nextSchemaStep({ catalog: EMPTY, stamped: false, ran: NONE });
    const dropped = FRAMEWORK_STATEMENTS.filter(({ target }) => target.kind === 'drop-index');
    expect(dropped.length).toBeGreaterThan(0);
    expect(step.length).toBe(FRAMEWORK_STATEMENTS.length - dropped.length);
    expect(step.some(({ target }) => target.kind === 'drop-index')).toBe(false);
  });

  test('two missing columns of one live table are two steps: each lock is let go', async () => {
    expect(
      await planAfter('alter table x_jobs drop column progress, drop column settle_result'),
    ).toEqual([{ kind: 'column', table: 'x_jobs', name: 'progress' }]);
  });

  test('an existing admin audit table gets the nullable class without a retention index', async () => {
    const drop = 'alter table x_admin_audit drop column actor_class';
    const add = 'alter table x_admin_audit add column actor_class text';
    expect(await planAfter(drop)).toEqual([
      { kind: 'column', table: 'x_admin_audit', name: 'actor_class' },
    ]);
    expect(await planAfter(drop, add)).toEqual([]);
    expect(
      await client.query(raw("select to_regclass('x_admin_audit_retention_idx') as name")),
    ).toEqual([{ name: null }]);
  });

  test('a missing table comes back whole, with the indexes and columns that follow it', async () => {
    const own = FRAMEWORK_STATEMENTS.map(({ target }) => target).filter(
      (target) =>
        (target.kind === 'table' && target.name === 'x_idempotency') ||
        ('table' in target && target.table === 'x_idempotency'),
    );
    expect(new Set(own.map(({ kind }) => kind))).toEqual(new Set(['table', 'index', 'column']));
    expect(own[0]?.kind).toBe('table');
    expect(await planAfter('drop table x_idempotency')).toEqual(own);
  });

  test('superseded unique indexes leave with the one that replaces them, never before it', async () => {
    const steps = await planAfter(
      `alter index x_jobs_name_tenant_idempotency_live_idx rename to x_jobs_name_idempotency_live_idx`,
    );
    expect(steps).toEqual([
      { kind: 'drop-index', name: 'x_jobs_name_idempotency_live_idx' },
      { kind: 'index', name: 'x_jobs_name_tenant_idempotency_live_idx', table: 'x_jobs' },
    ]);
  });

  test('an INVALID index is dropped in a step of its own, so its rebuild lets reads through', async () => {
    const invalid = (name: string) =>
      `update pg_index set indisvalid = false where indexrelid = '${name}'::regclass`;
    expect(await planAfter(invalid('x_accounts_user_id_idx'))).toEqual([
      { kind: 'drop-index', name: 'x_accounts_user_id_idx' },
    ]);
    // Before the superseded one leaves with it: `if not exists` would find the INVALID one there.
    expect(
      await planAfter(
        'create index x_jobs_name_idempotency_live_idx on x_jobs (name)',
        invalid('x_jobs_name_tenant_idempotency_live_idx'),
      ),
    ).toEqual([{ kind: 'drop-index', name: 'x_jobs_name_tenant_idempotency_live_idx' }]);
  });

  const rename =
    'alter index x_jobs_name_tenant_idempotency_live_idx rename to x_jobs_name_idempotency_live_idx';

  test('on a large table an index is built beside the writes, in a step of its own', async () => {
    const planned = async (ddl: string, sessionless = false) => {
      await client.execute(raw('begin'));
      try {
        await client.execute(raw(ddl));
        const catalog = await readFrameworkCatalog(client);
        return [NONE, new Set([built])].map((ran) =>
          nextSchemaStep({ catalog, stamped: true, ran, large: new Set(['x_jobs']), sessionless }),
        );
      } finally {
        await client.execute(raw('rollback'));
      }
    };
    const built = 'create index concurrently if not exists x_jobs_run_idx on x_jobs (run_id)';
    const [first, again] = await planned('drop index x_jobs_run_idx');
    expect(first?.map(({ text, beside }) => ({ text, beside }))).toEqual([
      { text: built, beside: true },
    ]);
    // Sent, and there under no name all the same: once more as it always was, and never in a loop.
    expect(again?.map(({ beside }) => beside)).toEqual([undefined]);
    // Behind a transaction pooler there is no session to build it in.
    const [pooled] = await planned('drop index x_jobs_run_idx', true);
    expect(pooled?.map(({ beside }) => beside)).toEqual([undefined]);
    // The one it replaces leaves in the step after, so no moment is without the rule.
    const [swap] = await planned(rename);
    expect(swap?.map(({ text }) => text.slice(0, 57))).toEqual([
      'create unique index concurrently if not exists x_jobs_nam',
    ]);
    expect(
      await planAfter(
        rename,
        'create index x_jobs_name_tenant_idempotency_live_idx on x_jobs (name)',
      ),
    ).toEqual([{ kind: 'drop-index', name: 'x_jobs_name_idempotency_live_idx' }]);
  });

  test('a setting a hand reset, or changed, is written again', async () => {
    const expected: ReturnType<typeof targetOf>[] = [
      { kind: 'settings', table: 'x_jobs', settings: new Map([['fillfactor', 80]]) },
    ];
    expect(await planAfter('alter table x_jobs reset (fillfactor)')).toEqual(expected);
    expect(await planAfter('alter table x_jobs set (fillfactor = 100)')).toEqual(expected);
  });

  test('a statement already run is never planned twice, whatever the catalog says', async () => {
    const ran = new Set(FRAMEWORK_STATEMENTS.map(({ text }) => text));
    expect(nextSchemaStep({ catalog: EMPTY, stamped: false, ran })).toEqual([]);
  });

  test('the read finds every framework table by name', async () => {
    const { relations } = await readFrameworkCatalog(client);
    expect(frameworkTableNames().filter((table) => !relations.has(table))).toEqual([]);
  });
});
