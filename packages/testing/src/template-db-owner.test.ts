import { describe, expect, test } from 'bun:test';
// why: a file of /proc says it is empty, and Bun.file reads by that size; Bun reads no link.
import { readFile, readlink } from 'node:fs/promises';
// why: Bun exposes no hostname().
import { hostname } from 'node:os';
import type { SqlRunner } from './template-db';
import { acquireWorkerDatabase } from './template-db';
import { FOREIGN_CLAIM_S, inUse, numberedHere } from './template-db-owner';
import { testName } from './test-types';

describe(testName('unit', 'whose a worker database is'), () => {
  const NOW = 1_798_000_000;
  /** `ago` seconds after the claim, by the server's clock. */
  const of = (host: string, pid: number, entered = false, ago = 0) =>
    inUse({ owner: `${host}:${String(pid)}:${String(NOW - ago)}`, entered, now: String(NOW) });

  test('a run on this machine is asked for by its process, whatever its sessions', async () => {
    const child = Bun.spawn([process.execPath, '-e', 'setInterval(() => {}, 1_000)']);
    try {
      expect(of(numberedHere(), child.pid)).toBe(true);
    } finally {
      child.kill();
    }
    await child.exited;
    expect(of(numberedHere(), child.pid, true)).toBe(false);
    // An acquire of this same run takes its own database again, as it did.
    expect(of(numberedHere(), process.pid, true)).toBe(false);
  });

  test('where neither /proc nor sysctl is, it is the host by its name, and no raw ENOENT', () => {
    expect(numberedHere('/nowhere', '/nowhere/sysctl')).toBe(hostname());
  });

  // The number of the first PID namespace is the same on every kernel.
  test('a machine of the same name is another machine: its boot says so', async () => {
    const [host, , namespace] = numberedHere().split('/');
    if (process.platform === 'linux') {
      const ownBoot = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
      const link = await readlink('/proc/self/ns/pid');
      // As every release since 33.5 writes it, so that one reads another's claim: the number alone,
      // out of the `pid:[4026531836]` the link says.
      const number = /^pid:\[(\d+)\]$/.exec(link)?.[1];
      expect(numberedHere()).toBe(`${hostname()}/${ownBoot}/${String(number)}`);
    }
    const twin = [host, '7a0e6f1c-0000-4000-8000-000000000000', namespace].join('/');
    for (const pid of [process.pid, 2 ** 22 + 1]) {
      expect(of(twin, pid)).toBe(true);
      expect(of(twin, pid, true, FOREIGN_CLAIM_S * 9)).toBe(true);
    }
  });

  // Two containers of one image: the same name for the host, and the runner is process 1 in both.
  test('a container that shares this host’s name is another machine, whatever its pid here', () => {
    for (const pid of [process.pid, 1, 2 ** 22 + 1]) {
      expect(of(`${hostname()}/1`, pid)).toBe(true);
      expect(of(`${hostname()}/1`, pid, false, FOREIGN_CLAIM_S)).toBe(false);
    }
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
    for (const row of [...rows, { owner: `${numberedHere()}:-1:${String(NOW)}`, entered: true }]) {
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
          ? [
              {
                owner: `ci-runner/7a0e-boot/4026531836:7:${String(NOW)}`,
                entered: true,
                now: String(NOW),
              },
            ]
          : [],
      close: async () => undefined,
    });
    const acquired = acquireWorkerDatabase(
      { adminUrl: 'postgres://user:pw@db.test:5432/postgres', templateName: 'taken' },
      { connect, env: { BUN_TEST_WORKER_ID: '1' } },
    );
    await expect(acquired).rejects.toMatchObject({
      code: 'X_TEST_DB_UNAVAILABLE',
      cause: expect.stringMatching(/64 .*taken_w1.*process 7 on ci-runner, so/s),
      fix: expect.stringContaining(`-c 'DROP DATABASE "taken_w1"'`),
    });
    expect(sent.filter((sql) => /DROP DATABASE|CREATE DATABASE "taken_w1/.test(sql))).toEqual([]);
  });
});
