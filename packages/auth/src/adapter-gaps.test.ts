// The boot line an adapter gets that compiles without the members a race needs: said once, where people
// sign in, naming what is missing and what stays open. Never about an adapter that has them.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { installLogSink, resetBootWarnings } from '@ultimat3/core';
import { installBootWarnings } from '@ultimat3/core/adapter';
import type { AuthAdapter } from './adapter';
import { warnAdapterGaps } from './adapter-gaps';
import { defineAuth } from './auth';
import { adapterWith } from './auth-fixture';
import { PostgresAuthAdapter, postgresAuthAdapter } from './builtin-adapter';
import { memoryAuthAdapter } from './memory-adapter';

const lines: Record<string, unknown>[] = [];
let releases: (() => void)[] = [];

beforeEach(() => {
  resetBootWarnings();
  lines.length = 0;
  releases = [
    installLogSink((line) => void lines.push(JSON.parse(line) as Record<string, unknown>)),
    installBootWarnings({ roles: ['web'] }),
  ];
});
afterEach(() => {
  for (const release of releases.reverse()) release();
  resetBootWarnings();
});

const without = (...members: readonly (keyof AuthAdapter)[]): AuthAdapter =>
  adapterWith(
    memoryAuthAdapter(),
    Object.fromEntries(members.map((member) => [member, undefined])),
  );

describe('an adapter that has what a race needs says nothing', () => {
  class Own extends PostgresAuthAdapter {}
  const inherits = Object.create(memoryAuthAdapter()) as AuthAdapter;
  test.each<readonly [string, () => AuthAdapter]>([
    ['memory', () => memoryAuthAdapter()],
    ['Postgres', () => postgresAuthAdapter()],
    ['a subclass of it', () => new Own()],
    ['a proxy over one', () => adapterWith(memoryAuthAdapter(), {})],
    ['an object that inherits one', () => inherits],
    [
      'one without the other optional members',
      () => without('findUsersByIds', 'getSessionWithUser'),
    ],
  ])('%s', (_name, adapter) => {
    defineAuth({ adapter: adapter() });
    expect(lines).toEqual([]);
  });

  test('nor does a role nobody signs in on', () => {
    releases.push(installBootWarnings({ roles: ['worker', 'scheduler'] }));
    defineAuth({ adapter: without('replacePasswordHash') });
    expect(lines).toEqual([]);
  });
});

describe('an adapter written before them', () => {
  test('is named once, with each missing member and what it leaves open', () => {
    const adapter = without('replacePasswordHash', 'replaceSecondFactor', 'removeFromOrg');
    for (let time = 0; time < 3; time += 1) defineAuth({ adapter });
    expect(lines).toHaveLength(1);
    const [line] = lines;
    expect(line).toMatchObject({
      level: 'warn',
      code: 'X_NOT_IMPLEMENTED',
      adapter: 'memory',
      missing: ['replacePasswordHash', 'replaceSecondFactor', 'removeFromOrg'],
    });
    for (const says of ['old password', 'confirmTotpEnrolment is refused', 'api keys']) {
      expect(String(line?.['msg'])).toContain(says);
    }
    expect(String(line?.['fix'])).toContain('updateUser');
  });

  test('hears of the one it lacks, not of those it has', () => {
    defineAuth({ adapter: without('removeFromOrg') });
    expect(lines).toHaveLength(1);
    expect(lines[0]?.['missing']).toEqual(['removeFromOrg']);
    expect(String(lines[0]?.['msg'])).not.toContain('password');
  });

  test('is never what stops defineAuth: one that throws when it is looked at is left to its caller', async () => {
    const lazy = new Proxy({} as AuthAdapter, {
      get: () => expect.unreachable('not connected yet'),
    });
    expect(() => defineAuth({ adapter: lazy })).not.toThrow();
    // Nobody awaits it there, so a rejection would be the process's.
    expect(await warnAdapterGaps(lazy)).toBeUndefined();
    expect(lines).toEqual([]);
  });
});
