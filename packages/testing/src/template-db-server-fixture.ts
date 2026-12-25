// A real test Postgres for the template suites, seen from outside the code under test: which
// databases it holds, what is written on one, and a clock moved by rewriting a mark. Everything is
// on names of the run, and gone when the body ends. Loaded by live suites only.

import { probeDatabaseName } from '@ultimat3/core';
import type { SqlRunner, WorkerDatabase } from './template-db';
import { acquireWorkerDatabase } from './template-db';
import type { MarkFields } from './template-db-fixture';
import { markText } from './template-db-fixture';
import { identifier, literal } from './template-db-mark';

export const adminUrl = Bun.env['TEST_DATABASE_URL'] ?? '';
export const live = { needs: ['postgres'], timeoutMs: 60_000 } as const;

/** Names as an app's migrations give them: hashes, each read as one. */
export const [OLD, CURRENT, OTHER] = ['3f9a1c2b', 'c41d7e90', 'a07b5d1e'] as const;

export interface TemplateServer {
  readonly sql: Bun.SQL;
  /** The names one app would give its templates in turn: one stem, a hash of the migrations each. */
  family(...hashes: readonly string[]): readonly string[];
  /** Every name given here is dropped at the end, whatever the test made of it. */
  own(name: string): string;
  has(name: string): Promise<boolean>;
  oidOf(name: string): Promise<string | undefined>;
  markOf(name: string): Promise<string | null>;
  /** The clock moved: `name` was last used `hours` ago by the server's clock. */
  usedAgo(name: string, hours: number, fields?: Partial<MarkFields>): Promise<void>;
  comment(name: string, text: string): Promise<void>;
  /**
   * `'waiting'` once `runs` sessions stand in line for the lock of `name`, by the server's own list;
   * what `run` answers when it is over before that. No clock: a slow acquire is only seen later.
   */
  inLine<T>(run: Promise<T>, name: string, runs?: number): Promise<T | 'waiting' | 'neither'>;
}

/** What `run` answers, or `late` for one that hangs: far past any acquire, so only that one waits. */
export async function inTime<T>(run: Promise<T>, late: T): Promise<T> {
  const over = Promise.withResolvers<T>();
  const timer = setTimeout(() => over.resolve(late), 20_000);
  try {
    return await Promise.race([run, over.promise]);
  } finally {
    clearTimeout(timer);
  }
}

/** One migration set of the app: the table says a clone was made from a migrated template. */
export async function migrate(url: string): Promise<void> {
  const sql = new Bun.SQL(url, { max: 1 });
  try {
    await sql.unsafe('create table if not exists migrated (id int)');
  } finally {
    await sql.close();
  }
}

interface AcquireOptions {
  readonly worker?: number;
  readonly admin?: string;
  readonly connect?: (url: string) => SqlRunner;
  readonly migrate?: (url: string) => Promise<void>;
  readonly rowSecurity?: boolean;
  readonly lockWaitMs?: number;
}

export const acquire = (
  templateName: string,
  options: AcquireOptions = {},
): Promise<WorkerDatabase> =>
  acquireWorkerDatabase(
    {
      adminUrl: options.admin ?? adminUrl,
      templateName,
      migrate: options.migrate ?? migrate,
      rowSecurity: options.rowSecurity,
    },
    {
      env: { ULTIMATE_TEST_WORKER: String(options.worker ?? 1) },
      ...(options.lockWaitMs === undefined ? {} : { lockWaitMs: options.lockWaitMs }),
      ...(options.connect === undefined ? {} : { connect: options.connect }),
    },
  );

/** Acquire and release, as a run that is over: the template is what stays. */
export const use = async (templateName: string, options: AcquireOptions = {}): Promise<void> =>
  (await acquire(templateName, options)).drop();

/**
 * A connection whose statements pass through `exec`, which sends each itself or does not. A query is
 * always sent; `ahead` runs before it.
 */
export const connectThrough =
  (
    exec: (statement: string, sql: Bun.SQL) => Promise<unknown>,
    ahead: (query: string) => Promise<void> = async () => undefined,
  ) =>
  (url: string): SqlRunner => {
    const sql = new Bun.SQL(url, { max: 1 });
    return {
      exec: async (statement) => {
        await exec(statement, sql);
      },
      query: async (statement) => {
        await ahead(statement);
        return [...(await sql.unsafe(statement))];
      },
      close: () => sql.close(),
    };
  };

/** Whether a statement takes the database `name` away, by whichever name it is known then. */
export const takesAway = (statement: string, name: string): boolean =>
  /DROP DATABASE|RENAME TO/.test(statement) && statement.includes(`"${name}"`);

/** Runs `before` ahead of the statement that takes `name`: what arrives after the last look. */
export const beforeTakeOf = (name: string, before: () => Promise<void>) =>
  connectThrough(async (statement, sql) => {
    if (takesAway(statement, name)) await before();
    await sql.unsafe(statement);
  });

function templateServer(sql: Bun.SQL, owned: Set<string>, oids: Set<string>): TemplateServer {
  const own = (name: string): string => {
    owned.add(name);
    return name;
  };
  const comment = async (name: string, text: string): Promise<void> => {
    await sql.unsafe(`comment on database "${name}" is ${literal(text)}`);
  };
  const oidOf = async (name: string): Promise<string | undefined> => {
    const [row] = await sql`select oid::text as oid from pg_database where datname = ${name}`;
    if (row !== undefined) oids.add(row.oid);
    return row?.oid;
  };
  return {
    sql,
    own,
    oidOf,
    comment,
    family(...hashes) {
      const stem = probeDatabaseName('x_sweep').slice(0, -8);
      return hashes.map((hash) => own(`${stem}${hash}`));
    },
    async inLine(run, name, runs = 1) {
      let over = false;
      const end = (): void => {
        over = true;
      };
      run.then(end, end);
      for (let look = 0; look < 400 && !over; look += 1) {
        const [row] = await sql`select count(*)::int as n from pg_locks
          where locktype = 'advisory' and objsubid = 1 and not granted
            and ((classid::bigint << 32) | objid::bigint) = hashtext(${name})::bigint`;
        if (row.n >= runs) return 'waiting';
        await sql`select pg_sleep(0.05)`;
      }
      return over ? run : 'neither';
    },
    has: async (name) => (await oidOf(name)) !== undefined,
    async markOf(name) {
      const [row] =
        await sql`select shobj_description(oid, 'pg_database') as mark from pg_database where datname = ${name}`;
      return row?.mark ?? null;
    },
    async usedAgo(name, hours, fields = {}) {
      const [row] =
        await sql`select system_identifier::text as server, to_char((now() - make_interval(mins => ${Math.round(hours * 60)}::int)) at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as used from pg_control_system()`;
      const oid = (await oidOf(name)) ?? '';
      await comment(
        name,
        markText({
          name,
          oid,
          server: row.server,
          used: row.used,
          ...fields,
        }),
      );
    },
  };
}

export async function onServer(body: (server: TemplateServer) => Promise<void>): Promise<void> {
  const sql = new Bun.SQL(adminUrl, { max: 2 });
  const [owned, oids] = [new Set<string>(), new Set<string>()];
  try {
    await body(templateServer(sql, owned, oids));
  } finally {
    // What a sweep renamed and did not get to drop is this run's too.
    for (const oid of oids) owned.add(`ultimate_dropped_template_${oid}`);
    for (const name of owned) {
      await sql.unsafe(`drop database if exists ${identifier(name)} with (force)`);
    }
    await sql.close();
  }
}
