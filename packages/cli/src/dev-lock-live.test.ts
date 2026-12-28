// A read beside a live `x dev` on the embedded database is answered by the process that holds it.
// A second PGlite on the same directory answered stale rows, then aborted, and a holder killed
// after it lost every row (12 -> 0, four of four, 2026-12-24): PGlite takes no lock of its own.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { DEV_SQL_MAX_ROWS } from '@ultimat3/admin/dev';
import { isUltimateError } from '@ultimat3/core';
import { sql } from '@ultimat3/db';
import { inspectQueues } from '@ultimat3/jobs';
import { resolveQueryLimits } from '@ultimat3/mcp';
import { BOOT_TIMEOUT_MS, bootDevFixture } from './cmd-dev-boot-fixture';
import { clearLock, type DevLock, lockPath } from './dev-lock';
import { DOOR_MAX_ROWS, heldClient } from './dev-lock-live-read';
import { lazyServices } from './mcp-host-db';

const BIN = join(import.meta.dir, 'bin.ts');
const dev = bootDevFixture('.dev-held-fixture');
const stateDir = (): string => dev.server.services.stateDir;

/** The lock `cmd-dev.ts` writes once the server reports its address; `startDev` alone does not. */
const lock = (): DevLock => ({
  pid: process.pid,
  port: Number(new URL(dev.server.url).port),
  url: dev.server.url,
  startedAt: '',
});

beforeAll(async () => {
  await Bun.write(lockPath(stateDir()), JSON.stringify(lock()));
  await dev.server.runtime.db.execute(sql`create table held (id int, at timestamptz)`);
}, BOOT_TIMEOUT_MS);
afterAll(() => clearLock(join(dev.root, '.x')));

const write = (id: number): Promise<number> =>
  dev.server.runtime.db.execute(sql`insert into held values (${id}, ${'2027-01-02T03:04:05Z'})`);

/** One `x …` in its own process, as a shell beside `x dev` runs it. */
async function x(
  ...argv: readonly string[]
): Promise<{ code: number; json: unknown; text: string }> {
  const child = Bun.spawn(['bun', BIN, ...argv, '--json'], {
    cwd: dev.root,
    env: { ...Bun.env, DATABASE_URL: undefined },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'ignore',
  });
  const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return { code, json: JSON.parse(text) as unknown, text };
}

describe('unit · a read beside the x dev that holds the embedded database', () => {
  test(
    'x jobs list and show answer from the holder, every time',
    async () => {
      const enqueue = (at: number) =>
        dev.server.runtime.jobs.enqueue({
          name: 'held.job',
          queue: 'nobody',
          input: { at },
          idempotencyKey: `held-${at}`,
          maxAttempts: 3,
        });
      // The holder writes between the reads: the second opener's first run looked fine, and the
      // one after the next write was a WASM abort.
      const ids: string[] = [];
      for (const round of [1, 2, 3]) {
        ids.unshift((await enqueue(round)).id);
        const { code, json } = await x('jobs', 'list', '--queue', 'nobody');
        expect({ round, code }).toEqual({ round, code: 0 });
        expect(json).toMatchObject({ ok: true, data: { rows: ids.map((id) => ({ id })) } });
      }
      const shown = await x('jobs', 'show', ids[0] ?? '');
      expect(shown.json).toMatchObject({ ok: true, data: { id: ids[0], state: 'ready' } });
    },
    BOOT_TIMEOUT_MS,
  );

  // `x token` never asked: the refusal is the one where the directory is opened.
  test('a command that cannot be answered is refused, and leaves the holder its rows', async () => {
    await write(7);
    for (const argv of [
      ['token', 'create', '--scopes', 'post:read'],
      ['token', 'list', '--owner', '01a2a76d-6fd3-702f-99cc-1619fe0118e8'],
    ]) {
      const { code, json } = await x(...argv);
      expect(code).not.toBe(0);
      expect(json).toMatchObject({ ok: false, findings: [{ code: 'X_DEV_ALREADY_RUNNING' }] });
    }
    const kept = await dev.server.runtime.db.query(sql`select id from held where id = 7`);
    expect(kept).toEqual([{ id: 7 }]);
  });

  test('a statement carries its values, and a row comes back in the types the driver gives', async () => {
    await write(1);
    const client = heldClient({ lock: lock(), stateDir: stateDir(), resume: ['jobs', 'list'] });
    const text = "it's $1 -- \\ '";
    const rows = await client.query<Record<string, unknown>>(
      sql`select ${text} as text, ${null}::text as none, ${-3}::int as n, ${true} as yes, '$1' as kept, at from held where id = ${1}`,
    );
    expect(rows).toEqual([
      { text, none: null, n: -3, yes: true, kept: '$1', at: new Date('2027-01-02T03:04:05Z') },
    ]);
  });

  test(
    "the MCP host answers db.query, db.explain and queue.depth from the holder's rows",
    async () => {
      const lazy = lazyServices({ root: dev.root, env: { ULTIMATE_ENV: 'development' } });
      const count = async () => {
        const answer = await lazy.use(({ read }) =>
          read('select count(*)::int as n from held', resolveQueryLimits(undefined)),
        );
        expect(answer.guards).toContain(`x-dev:pid ${process.pid}`);
        return answer.rows[0]?.[0];
      };
      try {
        const before = Number(await count());
        await write(2);
        expect(await count()).toBe(before + 1);
        const plan = await lazy.use(({ read }) =>
          read('explain (format json) select id from held', resolveQueryLimits(1)),
        );
        expect(JSON.stringify(plan.rows)).toContain('Seq Scan');
        const queue = 'held-mcp-depth';
        await dev.server.runtime.jobs.enqueue({
          name: 'held.mcp-depth',
          queue,
          input: {},
          idempotencyKey: 'held-mcp-depth',
          maxAttempts: 3,
        });
        const report = await lazy.use(({ jobs }) => inspectQueues(jobs));
        expect(report.queues.find((stats) => stats.queue === queue)).toMatchObject({ ready: 1 });
        // The door stops at 500 and does not say so: a cut answer is never handed on as whole.
        const cut = await lazy
          .use(({ read }) =>
            read('select n from generate_series(1, 600) as n', resolveQueryLimits(1000)),
          )
          .then(
            () => expect.unreachable('answered'),
            (error: unknown) => error,
          );
        expect(cut).toBeUltimateError('X_MCP_QUERY_REJECTED');
      } finally {
        await lazy.close();
      }
    },
    BOOT_TIMEOUT_MS,
  );

  test('an array and bytes arrive as the values the driver would have bound', async () => {
    const client = heldClient({ lock: lock(), stateDir: stateDir(), resume: ['jobs', 'list'] });
    const names = ['a,b', 'it\'s "c"'];
    const row = await client.one(
      sql`select 'a,b' = any(${names}::text[]) as listed, 'z' = any(${[]}::text[]) as empty, length(${new Uint8Array([0, 255])}::bytea) as bytes`,
    );
    expect(row).toEqual({ listed: true, empty: false, bytes: 2 });
  });

  test('a write, and an answer the door cut short, are refused with a command that works', async () => {
    const client = heldClient({ lock: lock(), stateDir: stateDir(), resume: ['jobs', 'list'] });
    for (const run of [
      () => client.execute(sql`delete from held`),
      () => client.query(sql`delete from held returning id`),
      () => client.query(sql`select n from generate_series(1, 501) as n`),
    ]) {
      const refused = await run().then(
        () => expect.unreachable('answered'),
        (error: unknown) => error,
      );
      if (!isUltimateError(refused)) return expect.unreachable('an uncoded throw');
      expect(refused.code).toBe('X_DEV_ALREADY_RUNNING');
      expect(refused.fix).toStartWith('x stop --json && x jobs list && x dev');
    }
    expect(DOOR_MAX_ROWS).toBe(DEV_SQL_MAX_ROWS);
  });
});
