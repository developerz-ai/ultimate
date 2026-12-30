import { describe, expect, test } from 'bun:test';
// why: Bun exposes no hostname().
import { hostname } from 'node:os';
import type { SqlRunner } from './template-db';
import { acquireWorkerDatabase } from './template-db';
import { FOREIGN_CLAIM_S, inUse } from './template-db-owner';
import { testName } from './test-types';

describe(testName('unit', 'whose a worker database is'), () => {
  const NOW = 1_798_000_000;
  /** `ago` seconds after the claim, by the server's clock. */
  const of = (host: string, pid: number, entered = false, ago = 0) =>
    inUse({ owner: `${host}:${String(pid)}:${String(NOW - ago)}`, entered, now: String(NOW) });

  test('a run on this machine is asked for by its process, whatever its sessions', async () => {
    const child = Bun.spawn(['sleep', '30']);
    try {
      expect(of(hostname(), child.pid)).toBe(true);
    } finally {
      child.kill();
    }
    await child.exited;
    expect(of(hostname(), child.pid, true)).toBe(false);
    // An acquire of this same run takes its own database again, as it did.
    expect(of(hostname(), process.pid, true)).toBe(false);
  });

  test('of another machine the claim holds, a session open or not, until it is old', () => {
    expect(of('ci-runner', 1, true)).toBe(true);
    // Between the clone and the first query, and between two pools, a live run has no session.
    expect(of('ci-runner', 1, false)).toBe(true);
    expect(of('ci-runner', 1, false, FOREIGN_CLAIM_S - 1)).toBe(true);
    // Past any run: only somebody still in it speaks for it.
    expect(of('ci-runner', 1, false, FOREIGN_CLAIM_S)).toBe(false);
    expect(of('ci-runner', 1, true, FOREIGN_CLAIM_S * 9)).toBe(true);
    // A host's name may hold the mark between the fields.
    expect(of('fe80::1', 1, false)).toBe(true);
  });

  test('no database, no owner and an unreadable one are nobody', () => {
    const rows = [undefined, {}, { owner: null, entered: true }, { owner: 'x', entered: true }];
    for (const row of [...rows, { owner: `${hostname()}:-1:${String(NOW)}`, entered: true }]) {
      expect(inUse(row)).toBe(false);
    }
  });

  test('with every name taken nothing is dropped: refused, naming one and whose it is', async () => {
    const sent: string[] = [];
    const connect = (): SqlRunner => ({
      exec: async (sql) => {
        sent.push(sql);
      },
      query: async (sql) =>
        sql.includes('test_owner')
          ? [{ owner: `ci-runner:7:${String(NOW)}`, entered: true, now: String(NOW) }]
          : [],
      close: async () => undefined,
    });
    const acquired = acquireWorkerDatabase(
      { adminUrl: 'postgres://user:pw@db.test:5432/postgres', templateName: 'taken' },
      { connect, env: { BUN_TEST_WORKER_ID: '1' } },
    );
    await expect(acquired).rejects.toMatchObject({
      code: 'X_TEST_DB_UNAVAILABLE',
      cause: expect.stringMatching(/64 .*taken_w1.*process 7 on ci-runner/s),
      fix: expect.stringContaining(`-c 'DROP DATABASE "taken_w1"'`),
    });
    expect(sent.filter((sql) => /DROP DATABASE|CREATE DATABASE "taken_w1/.test(sql))).toEqual([]);
  });
});
