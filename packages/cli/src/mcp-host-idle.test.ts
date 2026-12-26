// The embedded database behind the MCP tools, with no `x dev`: kept a little past a call, because an
// agent asks again and every open cost 0.5 to 0.9 s, and given up at once to whoever else opens it.
// slow: each case opens a real embedded database, gives it up and opens it again; who has it open, and when, is what is judged.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// why: nothing may run between the delete and the call after it, and Bun copies no directory.
import { cpSync, rmSync } from 'node:fs';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import {
  baseClient,
  type DbClient,
  pgliteClient,
  pgliteDataDir,
  raw,
  setDbClient,
  sql,
} from '@ultimat3/db';
import { tempTrees } from '@ultimat3/testing';
import { flockBinding } from './heavy-flock';
import { lazyServices } from './mcp-host-db';
import { resolveServices } from './runtime-bindings';
import { startDb } from './runtime-queue';

/** An embedded Postgres boot: a hang detector, not a budget. */
const TIMEOUT_MS = 60_000;
// Windows has no flock: nothing could say that somebody waits, so nothing is kept there.
const FLOCK = (await flockBinding()).ok;

const trees = tempTrees();
afterAll(() => trees.dispose());

// An empty database, closed, made once: an `initdb` was most of what each test here cost, and only
// the first one is about a directory that is not there yet.
let closed: string;
beforeAll(async () => {
  const services = resolveServices(trees.make('mcp-idle-closed-'), {});
  const { client } = startDb(services, {}, false);
  await client.ping();
  await client.close();
  setDbClient(undefined);
  closed = pgliteDataDir(services.db.url);
}, TIMEOUT_MS);

async function app(idleMs?: number, database: 'none' | 'closed' = 'closed') {
  const root = trees.make('mcp-idle-');
  await Bun.write(join(root, 'app.config.ts'), "export const config = { name: 'mcp-idle' };\n");
  const env = { ULTIMATE_ENV: 'development' };
  const lazy = lazyServices({ root, env, ...(idleMs === undefined ? {} : { idleMs }) });
  const { services } = lazy;
  if (database === 'closed') {
    cpSync(closed, pgliteDataDir(services.db.url), { recursive: true });
  }
  /** PGlite's own file, there exactly while a process has the directory open. */
  const open = () => Bun.file(join(pgliteDataDir(services.db.url), 'postmaster.pid')).exists();
  return { lazy, open, services };
}

const clientOf = ({ db }: { readonly db: DbClient }): Promise<DbClient> => Promise.resolve(db);

describe.skipIf(!FLOCK)('unit · the embedded database between two MCP calls', () => {
  test(
    'the next call finds it open, and another opener has it at once',
    async () => {
      const { lazy, open, services } = await app(undefined, 'none');
      try {
        const first = await lazy.use(async (opened) => {
          await opened.db.execute(raw('create table asked (id int)'));
          // Its own, so no reason to give the directory up.
          await opened.db.execute(raw('checkpoint'));
          return clientOf(opened);
        });
        expect(await open()).toBe(true);
        // The same client, so no second boot.
        expect(await lazy.use(clientOf)).toBe(first);

        const command = startDb(services, {}, false).client;
        try {
          await command.execute(sql`insert into asked values (7)`);
          // A call beside the command waits its turn, and then reads what it wrote.
          const rows = lazy.use(({ db }) => db.query(sql`select id from asked`));
          await Promise.resolve();
          await command.close();
          expect(await rows).toEqual([{ id: 7 }]);
          expect(await lazy.use(clientOf)).not.toBe(first);
        } finally {
          await command.close();
          setDbClient(undefined);
        }
      } finally {
        await lazy.close();
      }
      expect(await open()).toBe(false);
    },
    TIMEOUT_MS,
  );

  test(
    'deleted while it is kept: the next call opens what is there, and the close leaves that alone',
    async () => {
      const { lazy, services } = await app();
      const dataDir = pgliteDataDir(services.db.url);
      try {
        const kept = await lazy.use(clientOf);
        for (const suffix of ['', '.lock', '.next']) {
          rmSync(`${dataDir}${suffix}`, { recursive: true, force: true });
        }
        // Asked ahead of the session's own look, which a busy thread holds up for as long as it is.
        expect(await lazy.use(clientOf)).not.toBe(kept);
        const command = startDb(services, {}, false).client;
        await command.execute(raw('create table made (id int)'));
        await command.execute(sql`insert into made values (9)`);
        await command.close();
        setDbClient(undefined);
        const rows = await lazy.use(({ db }) => db.query(sql`select id from made`));
        expect(rows).toEqual([{ id: 9 }]);
      } finally {
        await lazy.close();
      }
      const after = startDb(services, {}, false).client;
      expect(await after.query(sql`select id from made`)).toEqual([{ id: 9 }]);
      await after.close();
      setDbClient(undefined);
    },
    TIMEOUT_MS,
  );

  test(
    'nobody asks: it is given up when its time is over, with nothing left running',
    async () => {
      const { lazy, open } = await app(1);
      try {
        await lazy.use(clientOf);
        while (await open()) await Bun.sleep(5); // real-clock: the hold ends on the real clock
        await lazy.use(clientOf);
      } finally {
        await lazy.close();
      }
      expect(await open()).toBe(false);
    },
    TIMEOUT_MS,
  );

  test(
    'a boot of this process`s own over it runs with it closed, and calls wait for that boot',
    async () => {
      const { lazy, open } = await app();
      try {
        const slow = Promise.withResolvers<void>();
        const reading = lazy.use(async () => {
          await slow.promise;
          return open();
        });
        const order: string[] = [];
        const aside = lazy.aside(async () => {
          order.push(`aside, open: ${String(await open())}`);
        });
        const after = lazy.use(async () => {
          order.push('the next call');
        });
        slow.resolve();
        // The call in flight was let finish over its own open database.
        expect(await reading).toBe(true);
        await Promise.all([aside, after]);
        expect(order).toEqual(['aside, open: false', 'the next call']);
      } finally {
        await lazy.close();
      }
    },
    TIMEOUT_MS,
  );

  // `ui.shot` beside a `db.query`: the query waited 30 s for its own session's server, and its close
  // took that server's client away ("DATABASE_URL is not set", 2026-12-24).
  test.each([
    ['sent with it', 'together'],
    ['that is looking for a holder', 'looking'],
    ['whose database is just closing', 'closing'],
  ])(
    'a boot of its own never meets a call %s',
    async (_what, when) => {
      const { lazy, open, services } = await app(0);
      const seen: unknown[] = [];
      const boot = () =>
        lazy.aside(async () => {
          seen.push(await open());
          const { client } = startDb(services, {}, false);
          await client.ping();
          // Past the start of a boot of the call's own, had it begun one: it installs its client
          // there, ahead of the 0.5 s the database takes to open.
          for (let turn = 0; turn < 50; turn += 1) await Bun.sleep(1); // real-clock: another boot's time
          seen.push(baseClient() === client);
          await client.close();
          setDbClient(undefined);
        });
      try {
        let booted: Promise<void> | undefined;
        const later = async (turns: number) => {
          for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
          booted = boot();
        };
        const call = lazy.use(async () => {
          // Past the call's own end, into its close: 5 turns to 40 all met it there.
          if (when === 'closing') void later(12);
        });
        // The call's own first turn, then into its look at the lock.
        if (when === 'looking') await later(2);
        if (when === 'together') booted = boot();
        await call;
        await booted;
        expect(seen).toEqual([false, true]);
      } finally {
        setDbClient(undefined);
        await lazy.close();
      }
    },
    TIMEOUT_MS,
  );
});

// Opened with no lock of their own, as every opener is where there is no flock: what keeps two boots
// apart is `aside` alone.
describe('unit · two boots of this process`s own over the embedded database', () => {
  test(
    'asked for together, they run one after the other, and a call after both',
    async () => {
      const { lazy, services } = await app(0);
      const dataDir = pgliteDataDir(services.db.url);
      const order: string[] = [];
      const boot = (id: number) =>
        lazy.aside(async () => {
          order.push(`${String(id)} opens`);
          const client = pgliteClient({ dataDir });
          await client.execute(raw('create table if not exists kept (id int primary key)'));
          await client.execute(sql`insert into kept values (${id})`);
          await client.close();
          order.push(`${String(id)} closed`);
        });
      try {
        await lazy.use(clientOf);
        const boots = Promise.all([boot(1), boot(2)]);
        const rows = await lazy.use(({ db }) =>
          db.query<{ id: number }>(sql`select id from kept order by id`),
        );
        await boots;
        expect(rows.map((row) => row.id)).toEqual([1, 2]);
        expect(order).toEqual(['1 opens', '1 closed', '2 opens', '2 closed']);
      } finally {
        await lazy.close();
      }
    },
    TIMEOUT_MS,
  );

  test('one that failed holds up nobody, and one after the close is refused', async () => {
    const { lazy } = await app(0);
    const stop = new RangeError('the boot stops');
    const failed = lazy.aside(() => Promise.reject(stop)).catch((error: unknown) => error);
    const second = lazy.aside(async () => 'booted');
    expect(await failed).toBe(stop);
    expect(await second).toBe('booted');

    const slow = Promise.withResolvers<void>();
    const began = Promise.withResolvers<void>();
    const running = lazy.aside(async () => {
      began.resolve();
      await slow.promise;
    });
    await began.promise;
    let late = 0;
    const waiting = lazy
      .aside(async () => {
        late += 1;
      })
      .catch((error: unknown) => error);
    const call = lazy.use(async () => 'used').catch((error: unknown) => error);
    await lazy.close();
    // While the boot under way still runs: one that never ends would have held them for good.
    expect(await waiting).toBeUltimateError('X_DRAINING');
    expect(await call).toBeUltimateError('X_DRAINING');
    expect(late).toBe(0);
    slow.resolve();
    await running;
  });
});
