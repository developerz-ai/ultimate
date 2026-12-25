// One place opens the app's embedded database, and it asks there who holds it. PGlite takes one
// opener and no lock of its own: a command that forgot to ask beside a live `x dev` lost every row
// (2026-12-24), so no caller is trusted to remember, `x token` and `x cache` among them.

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { pgliteDataDir, raw, setDbClient, sql } from '@ultimat3/db';
import { tempTrees } from '@ultimat3/testing';
import { dataDirWanted } from './dev-data-dir-lock';
import { lockPath, writeLock } from './dev-lock';
import { flockBinding } from './heavy-flock';
import { resolveServices } from './runtime-bindings';
import { startDb, startQueue } from './runtime-queue';

/** An embedded Postgres boot: a hang detector, not a budget. */
const BOOT_TIMEOUT_MS = 60_000;

/** flock(2) does not exist on Windows, where only a live `x dev` is asked (`heavy-flock.ts`). */
const FLOCK = (await flockBinding()).ok;

const trees = tempTrees();
let other: Bun.Subprocess | undefined;
// Another live process, standing for the `x dev` that wrote the lock.
beforeAll(() => {
  other = Bun.spawn([process.execPath, '-e', 'setInterval(() => {}, 60_000)'], {
    stdio: ['ignore', 'ignore', 'ignore'],
  });
});
// `startDb` installs what it builds as the process's `db()`.
afterEach(() => setDbClient(undefined));
afterAll(async () => {
  other?.kill();
  await other?.exited;
  await trees.dispose();
});

async function appHeldBy(pid: number | undefined) {
  const root = trees.make('queue-held-');
  await Bun.write(join(root, 'app.config.ts'), "export const config = { name: 'held' };\n");
  const services = resolveServices(root, {});
  if (pid !== undefined) {
    const lock = { pid, port: 1, url: 'http://localhost:1', startedAt: '' };
    await Bun.write(lockPath(services.stateDir), JSON.stringify(lock));
  }
  return { services, opened: () => Bun.file(join(root, '.x/pgdata/PG_VERSION')).exists() };
}

const refusalOf = (run: Promise<unknown>): Promise<unknown> =>
  run.then(
    () => expect.unreachable('a second opener was let in'),
    (error: unknown) => error,
  );

describe('unit · the embedded database beside the x dev that holds it', () => {
  test('startQueue, the boot of every command, is refused before the directory is touched', async () => {
    const { services, opened } = await appHeldBy(other?.pid);
    expect(await refusalOf(startQueue(services, undefined, {}))).toBeUltimateError(
      'X_DEV_ALREADY_RUNNING',
    );
    expect(await opened()).toBe(false);
  });

  test('so is a client startDb hands out, at its first statement', async () => {
    const { services, opened } = await appHeldBy(other?.pid);
    const { client } = startDb(services, {}, false);
    try {
      expect(await refusalOf(client.ping())).toBeUltimateError('X_DEV_ALREADY_RUNNING');
      expect(await opened()).toBe(false);
    } finally {
      await client.close();
    }
  });

  test(
    'the lock of an x dev that was killed holds nothing: startQueue opens the directory',
    async () => {
      const killed = Bun.spawn([process.execPath, '-e', '']);
      await killed.exited;
      const { services, opened } = await appHeldBy(killed.pid);
      const queue = await startQueue(services, undefined, {});
      try {
        expect(await opened()).toBe(true);
      } finally {
        await queue.stop();
      }
    },
    BOOT_TIMEOUT_MS,
  );

  test(
    'the holder opens its own directory, and so does anyone once nobody holds it',
    async () => {
      for (const pid of [process.pid, undefined]) {
        const { services, opened } = await appHeldBy(pid);
        const { client } = startDb(services, {}, false);
        try {
          await client.ping();
          expect(await opened()).toBe(true);
        } finally {
          await client.close();
        }
      }
    },
    BOOT_TIMEOUT_MS,
  );
});

// No `x dev` at all: two commands, or a command and an MCP call, started together.
describe.skipIf(!FLOCK)('unit · two openers of the embedded database, and no x dev', () => {
  test(
    'the second waits for the first to close, then reads what it wrote',
    async () => {
      const { services } = await appHeldBy(undefined);
      const first = startDb(services, {}, false).client;
      const second = startDb(services, {}, false).client;
      const order: string[] = [];
      try {
        await first.execute(raw('create table kept (id int)'));
        const rows = second.query(sql`select id from kept`).then((read) => {
          order.push('second read');
          return read;
        });
        const dataDir = pgliteDataDir(services.db.url);
        while (!(await dataDirWanted(dataDir))) await Bun.sleep(1); // real-clock: the wait is a poll
        await first.execute(sql`insert into kept values (1)`);
        order.push('first wrote');
        await first.close();
        expect(await rows).toEqual([{ id: 1 }]);
        expect(order).toEqual(['first wrote', 'second read']);
      } finally {
        await first.close();
        await second.close();
      }
    },
    BOOT_TIMEOUT_MS,
  );

  test(
    'an x dev that claims the checkout meanwhile ends the wait: it is refused, not queued',
    async () => {
      const { services } = await appHeldBy(undefined);
      const first = startDb(services, {}, false).client;
      const second = startDb(services, {}, false).client;
      try {
        await first.ping();
        const refused = refusalOf(second.ping());
        const pid = other?.pid ?? expect.unreachable('no other process');
        await writeLock(services.stateDir, { pid, port: 1, url: 'http://x', startedAt: '' });
        expect(await refused).toBeUltimateError('X_DEV_ALREADY_RUNNING');
      } finally {
        await first.close();
        await second.close();
      }
    },
    BOOT_TIMEOUT_MS,
  );

  test(
    'a closed client stays closed: a late statement would hold the directory for nobody',
    async () => {
      const { services } = await appHeldBy(undefined);
      const { client } = startDb(services, {}, false);
      await client.ping();
      await client.close();
      expect(await refusalOf(client.ping())).toBeUltimateError('X_DB_UNAVAILABLE');
      const next = startDb(services, {}, false).client;
      await next.ping();
      await next.close();
    },
    BOOT_TIMEOUT_MS,
  );
});

// The check above is worth what its being the only door is worth. No list of exceptions: a module
// that takes the app's directory from its services and opens it by hand is red.
test('unit · no other module opens the directory the app’s services name', async () => {
  const doors: string[] = [];
  for await (const file of new Bun.Glob('**/*.{ts,tsx}').scan({ cwd: import.meta.dir })) {
    if (/\.test\.|fixture/.test(file)) continue;
    const source = await Bun.file(join(import.meta.dir, file)).text();
    if (/\bpgliteClient\(/.test(source) && /\bservices\.db\b|\bresolveServices\(/.test(source)) {
      doors.push(file);
    }
  }
  expect(doors).toEqual(['runtime-queue.ts']);
});
