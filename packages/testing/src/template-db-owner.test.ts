import { describe, expect, test } from 'bun:test';
// why: Bun exposes no hostname().
import { hostname } from 'node:os';
import { inUse } from './template-db-owner';
import { testName } from './test-types';

describe(testName('unit', 'whose a worker database is'), () => {
  const of = (host: string, pid: number, entered = false) =>
    inUse({ owner: `${host}:${String(pid)}`, entered });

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

  test('of another machine only the sessions are seen', () => {
    expect(of('ci-runner', 1, true)).toBe(true);
    expect(of('ci-runner', 1, false)).toBe(false);
  });

  test('no database, no owner and an unreadable one are nobody', () => {
    const rows = [undefined, {}, { owner: null, entered: true }, { owner: 'x', entered: true }];
    for (const row of [...rows, { owner: `${hostname()}:-1`, entered: true }]) {
      expect(inUse(row)).toBe(false);
    }
  });
});
