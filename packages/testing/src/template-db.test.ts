import { describe, expect, test } from 'bun:test';
import type { SqlRunner } from './template-db';
import {
  acquireWorkerDatabase,
  DEFAULT_TEMPLATE,
  databaseNameFor,
  dropSql,
  lockSql,
  templateSql,
  unlockSql,
  urlFor,
  workerId,
} from './template-db';
import { openCloneSql, provenCloneSql, unopenedCloneSql } from './template-db-clone';

const ADMIN = 'postgres://user:pw@localhost:5432/postgres?sslmode=disable';

const recorder = (): { statements: string[]; connect: (url: string) => SqlRunner } => {
  const statements: string[] = [];
  return {
    statements,
    connect: () => ({
      exec: async (sql: string) => {
        statements.push(sql);
      },
      close: async () => undefined,
    }),
  };
};

describe('unit · template-db', () => {
  test('each worker id owns a different database', () => {
    const names = [0, 1, 2, 3].map((worker) => databaseNameFor(DEFAULT_TEMPLATE, worker));
    expect(new Set(names).size).toBe(4);
    expect(names[2]).toBe(`${DEFAULT_TEMPLATE}_w2`);
  });

  test('a name Postgres would cut still gives each worker its own, and never the template itself', () => {
    const bytes = (name: string): number => new TextEncoder().encode(name).length;
    for (const template of ['a'.repeat(61), 'a'.repeat(63), 'ş'.repeat(31)]) {
      const names = [1, 2, 12].map((worker) => databaseNameFor(template, worker));
      expect(new Set([...names, template]).size).toBe(4);
      for (const name of names) expect(bytes(name)).toBeLessThanOrEqual(63);
    }
    // Two long templates that differ only past the cut are two still.
    const [one, two] = ['x', 'y'].map((end) => databaseNameFor(`${'a'.repeat(62)}${end}`, 1));
    expect(one).not.toBe(two);
    // One that fits is what it always was.
    expect(databaseNameFor('a'.repeat(60), 1)).toBe(`${'a'.repeat(60)}_w1`);
  });

  test('a template name Postgres would cut is two templates for two migration sets', async () => {
    const stem = 'long'.repeat(18);
    const created: string[] = [];
    for (const hash of ['3f9a1c2b', 'c41d7e90', '3f9a1c2b']) {
      const { statements, connect } = recorder();
      await acquireWorkerDatabase(
        { adminUrl: ADMIN, templateName: `${stem}_${hash}` },
        { connect, env: {} },
      );
      // The statement after the lock: the template's name is the one thing in quotes.
      created.push(statements[1]?.split('"')[1] ?? '');
    }
    const [one, two, again] = created;
    expect([one?.length, two?.length, again]).toEqual([63, 63, one]);
    expect(one).not.toBe(two);
  });

  test('the worker id comes from the test runner environment', () => {
    expect(workerId({ BUN_TEST_WORKER_ID: '3' })).toBe(3);
    expect(workerId({ ULTIMATE_TEST_WORKER: '7' })).toBe(7);
    expect(workerId({}, 0)).toBe(0);
    expect(workerId({}, 4097)).toBe(1);
  });

  test('a runner-assigned shard beats the index Bun assigns its own --parallel worker', () => {
    // Measured on Bun 1.3.14: `bun test --parallel` sets BOTH of these, identically and 1-based.
    // The `x test` shard index has to win, or two shards share one cloned database.
    expect(
      workerId({ ULTIMATE_TEST_WORKER: '0', BUN_TEST_WORKER_ID: '2', JEST_WORKER_ID: '2' }),
    ).toBe(0);
    // And with no shard assigned, Bun's own workers stay distinct from each other.
    const parallel = [1, 2, 3].map((id) =>
      databaseNameFor(DEFAULT_TEMPLATE, workerId({ BUN_TEST_WORKER_ID: String(id) })),
    );
    expect(new Set(parallel).size).toBe(3);
  });

  test('two workers acquire distinct databases from the same template', async () => {
    const first = recorder();
    const second = recorder();
    const a = await acquireWorkerDatabase(
      { adminUrl: ADMIN },
      { connect: first.connect, env: { BUN_TEST_WORKER_ID: '0' } },
    );
    const b = await acquireWorkerDatabase(
      { adminUrl: ADMIN },
      { connect: second.connect, env: { BUN_TEST_WORKER_ID: '1' } },
    );
    expect(a.database).not.toBe(b.database);
    expect(a.url).not.toBe(b.url);
    expect(a.kind).toBe('postgres');
    expect(first.statements).toContain(unopenedCloneSql(DEFAULT_TEMPLATE, a.database));
    expect(second.statements).toContain(unopenedCloneSql(DEFAULT_TEMPLATE, b.database));
  });

  test('await using drops the worker database when its scope ends', async () => {
    const { statements, connect } = recorder();
    let name = '';
    let inside = 0;
    const drops = (): number => statements.filter((sql) => sql === dropSql(name)).length;
    {
      await using db = await acquireWorkerDatabase(
        { adminUrl: ADMIN },
        { connect, env: { BUN_TEST_WORKER_ID: '3' } },
      );
      name = db.database;
      inside = drops();
    }
    expect(drops()).toBe(inside + 1);
    expect(statements.at(-1)).toBe(dropSql(name));
  });

  test('the template is created and migrated once, under an advisory lock', async () => {
    const { statements, connect } = recorder();
    const migrated: string[] = [];
    await acquireWorkerDatabase(
      {
        adminUrl: ADMIN,
        migrate: async (url) => {
          migrated.push(url);
        },
      },
      { connect, env: { BUN_TEST_WORKER_ID: '0' } },
    );
    expect(statements[0]).toBe(lockSql(DEFAULT_TEMPLATE));
    expect(statements).toContain(templateSql(DEFAULT_TEMPLATE));
    expect(migrated).toEqual([urlFor(ADMIN, DEFAULT_TEMPLATE)]);
    expect(statements.some((sql) => sql.startsWith('SELECT pg_advisory_unlock'))).toBe(true);
  });

  test('the drop and the clone run INSIDE the lock, the unlock last', async () => {
    // The next worker's migration opens a session on the template the moment the lock is free,
    // and a clone waits 5 s for it to leave, then refuses (`template-db.live.test.ts`).
    const { statements, connect } = recorder();
    const db = await acquireWorkerDatabase(
      { adminUrl: ADMIN },
      { connect, env: { BUN_TEST_WORKER_ID: '0' } },
    );
    expect(statements).toEqual([
      lockSql(DEFAULT_TEMPLATE),
      templateSql(DEFAULT_TEMPLATE),
      provenCloneSql(db.database),
      dropSql(db.database),
      unopenedCloneSql(DEFAULT_TEMPLATE, db.database),
      openCloneSql(db.database),
      unlockSql(DEFAULT_TEMPLATE),
    ]);
  });

  // On any Postgres that outlives one run — a laptop, a self-hosted runner — the template is
  // created once and found again on every later run. Tolerating "already exists" for the CREATE
  // must not also skip the migrations, or every worker database is a clone of the first run's
  // schema and every live test asserts against a stale one.
  test('an existing template is still migrated', async () => {
    const statements: string[] = [];
    const migrated: string[] = [];
    const connect = (): SqlRunner => ({
      exec: async (sql: string) => {
        statements.push(sql);
        if (sql === templateSql(DEFAULT_TEMPLATE)) {
          throw new Error(`database "${DEFAULT_TEMPLATE}" already exists`);
        }
      },
      close: async () => undefined,
    });

    const db = await acquireWorkerDatabase(
      {
        adminUrl: ADMIN,
        migrate: async (url) => {
          migrated.push(url);
        },
      },
      { connect, env: { BUN_TEST_WORKER_ID: '0' } },
    );

    expect(migrated).toEqual([urlFor(ADMIN, DEFAULT_TEMPLATE)]);
    expect(statements).toContain(unopenedCloneSql(DEFAULT_TEMPLATE, db.database));
  });

  // Migrations are idempotent and the advisory lock serialises them, so a migration that fails is
  // a real failure. Swallowing it clones a half-migrated template and every test after it asserts
  // against a schema nobody declared.
  test('a failing migration is reported, not swallowed into a half-migrated clone', async () => {
    const statements: string[] = [];
    const connect = (): SqlRunner => ({
      exec: async (sql: string) => {
        statements.push(sql);
      },
      close: async () => undefined,
    });

    const failing = acquireWorkerDatabase(
      {
        adminUrl: ADMIN,
        // The message is the trap: a substring match on "already exists" reads a migration failure
        // as "another worker got here first".
        migrate: async () => {
          throw new Error('relation "x_jobs" already exists');
        },
      },
      { connect, env: { BUN_TEST_WORKER_ID: '0' } },
    );

    await expect(failing).rejects.toBeUltimateError('X_TEST_DB_UNAVAILABLE');
    expect(statements).toContain(unlockSql(DEFAULT_TEMPLATE));
    expect(
      statements.some((sql) => sql.startsWith('CREATE DATABASE "ultimate_test_template_w')),
    ).toBe(false);
  });

  test('a worker database is dropped before it is recreated, so a crashed run cannot leak', async () => {
    const { statements, connect } = recorder();
    const db = await acquireWorkerDatabase(
      { adminUrl: ADMIN },
      { connect, env: { BUN_TEST_WORKER_ID: '2' } },
    );
    // The drop has to be PRESENT for the comparison below to mean anything: a drop that is never
    // issued answers -1 from `indexOf`, and -1 is less than every real index, so the ordering read
    // as satisfied for a run that cloned straight over a crashed worker's leftover database.
    expect(statements).toContain(dropSql(db.database));
    expect(statements.indexOf(dropSql(db.database))).toBeLessThan(
      statements.indexOf(unopenedCloneSql(DEFAULT_TEMPLATE, db.database)),
    );
  });

  // The server's own word stands between the name and the drop (`template-db-clone.live.test.ts`).
  test.each([
    [
      'is no clone',
      { errno: 'P0001', message: 'ultimate: no clone of a test template' },
      {
        code: 'X_TEST_DB_NOT_OURS',
        fix: expect.stringContaining(
          `psql -h localhost -p 5432 -U user -d postgres -c 'DROP DATABASE "${DEFAULT_TEMPLATE}_w1"'`,
        ),
      },
    ],
    [
      'was not judged',
      { errno: '57014', message: 'canceling statement due to statement timeout' },
      { code: 'X_TEST_DB_UNAVAILABLE', cause: expect.stringContaining('statement timeout') },
    ],
  ])('a database that %s is not dropped', async (_what, answer, refused) => {
    const statements: string[] = [];
    const connect = (): SqlRunner => ({
      exec: async (sql: string) => {
        statements.push(sql);
        if (sql === provenCloneSql(`${DEFAULT_TEMPLATE}_w1`)) throw answer;
      },
      close: async () => undefined,
    });
    const acquired = acquireWorkerDatabase(
      { adminUrl: ADMIN },
      { connect, env: { BUN_TEST_WORKER_ID: '1' } },
    );
    await expect(acquired).rejects.toMatchObject(refused);
    expect(statements).not.toContain(dropSql(`${DEFAULT_TEMPLATE}_w1`));
    expect(statements).toContain(unlockSql(DEFAULT_TEMPLATE));
  });

  test('teardown drops only this worker database', async () => {
    const { statements, connect } = recorder();
    const db = await acquireWorkerDatabase(
      { adminUrl: ADMIN },
      { connect, env: { BUN_TEST_WORKER_ID: '5' } },
    );
    await db.drop();
    expect(statements.at(-1)).toBe(dropSql(`${DEFAULT_TEMPLATE}_w5`));
  });

  test('urlFor swaps the database and keeps credentials and parameters', () => {
    expect(urlFor(ADMIN, 'ultimate_test_template_w1')).toBe(
      'postgres://user:pw@localhost:5432/ultimate_test_template_w1?sslmode=disable',
    );
  });

  // Either would win over the path, and every worker would share the database it names (#1961).
  test('urlFor drops a database the query names', () => {
    for (const parameter of ['dbname', 'database']) {
      expect(urlFor(`${ADMIN}&${parameter}=postgres`, 'tpl_w1')).toBe(urlFor(ADMIN, 'tpl_w1'));
    }
  });

  test('with no Postgres configured it falls back to PGlite instead of failing', async () => {
    const db = await acquireWorkerDatabase({}, { connect: recorder().connect, env: {} });
    expect(db.kind).toBe('pglite');
    expect(db.url).toContain('pglite://memory/');
  });

  test('a failing admin connection reports X_TEST_DB_UNAVAILABLE with a fix', async () => {
    const connect = (): SqlRunner => ({
      exec: async () => {
        throw new Error('connection refused');
      },
      close: async () => undefined,
    });
    try {
      await acquireWorkerDatabase({ adminUrl: ADMIN }, { connect, env: {} });
      expect.unreachable('expected a throw');
    } catch (error) {
      expect(error).toBeUltimateError('X_TEST_DB_UNAVAILABLE');
      expect((error as { fix: string }).fix).toContain('TEST_DATABASE_URL');
    }
  });

  test('a driver that rejects with an unrenderable value still reports X_TEST_DB_UNAVAILABLE', async () => {
    // `String(Object.create(null))` THROWS: no `toString`, no `Symbol.toPrimitive`. The local
    // `String(error)` helper this replaced raised a TypeError while FORMATTING the refusal, so
    // the caller caught a TypeError where a named, fixable failure belongs — and `bun run
    // error-render` cannot see a value laundered through a helper.
    const hostile = Object.create(null) as Record<string, never>;
    const connect = (): SqlRunner => ({
      exec: async (sql: string) => {
        if (sql.includes('TEMPLATE "')) throw hostile;
      },
      close: async () => undefined,
    });
    try {
      await acquireWorkerDatabase(
        { adminUrl: ADMIN },
        { connect, env: { BUN_TEST_WORKER_ID: '0' } },
      );
      expect.unreachable('expected a throw');
    } catch (error) {
      expect(error).toBeUltimateError('X_TEST_DB_UNAVAILABLE');
    }
  });
});
