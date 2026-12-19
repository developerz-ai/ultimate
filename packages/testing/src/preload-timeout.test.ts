// Which test files get the database default, and at what number. The whole-run proof — that the
// default reaches every file on a shared worker — is `preload.test.ts`, in a child `bun test`.

import { describe, expect, test } from 'bun:test';
// why: the reads under test are synchronous, and Bun ships no synchronous file read.
import { readFileSync } from 'node:fs';
import {
  cliTimeoutMs,
  DB_TEST_TIMEOUT_MS,
  fileDefaultTimeout,
  psCmdline,
  touchesDatabase,
} from './preload-timeout';

/** A real failing read: what a host with no `/proc`, or a deleted file, answers. */
const MISSING = '/nonexistent-x-preload-timeout/cmdline';

describe('touchesDatabase', () => {
  test.each([
    ["import { db } from '@ultimat3/db';"],
    ["import { useMigratedDatabase } from '@acme/db/testing';"],
    ["import { client } from '../../db/client';"],
    ["const { db } = await import('./db');"],
    ["describeApp('orgs', { boot }, (app) => {});"],
    ["liveTest('reads', async () => {});"],
    ["test('signs up', async ({ seed, clock }) => {});"],
  ])('%s is a database file', (source) => {
    expect(touchesDatabase(source)).toBe(true);
  });

  test.each([
    ["import { expect, test } from '@ultimat3/testing';\ntest('adds', () => {});"],
    ["import { dbName } from './names';"],
    ["import { money } from '@ultimat3/money';\nconst seed = 4;"],
  ])('%s is a pure unit', (source) => {
    expect(touchesDatabase(source)).toBe(false);
  });
});

describe('cliTimeoutMs', () => {
  test('reads --timeout=<ms> and --timeout <ms> off the command line', () => {
    expect(cliTimeoutMs(() => 'bun\0test\0--timeout=7500\0./a.test.ts\0')).toBe(7500);
    expect(cliTimeoutMs(() => 'bun\0test\0--timeout\x00900\0')).toBe(900);
    expect(cliTimeoutMs(() => 'bun\0test\0./a.test.ts\0')).toBeUndefined();
  });

  test('a host with no readable command line answers null: unknown, never "none given"', () => {
    expect(cliTimeoutMs(() => readFileSync(MISSING, 'utf8'))).toBeNull();
  });

  test('ps spells this process as /proc does: NUL-joined, the flags included', () => {
    const args = (psCmdline() ?? '').split('\0');
    expect(args.some((arg) => arg.includes('bun'))).toBe(true);
    expect(psCmdline(2 ** 22 + 1)).toBeNull();
  });
});

describe('fileDefaultTimeout', () => {
  const db = { read: () => "import { db } from '@ultimat3/db';", env: {}, cliTimeout: undefined };

  test('a database file runs under 20 s, stretched by the pace', () => {
    expect(fileDefaultTimeout('/app/a.test.ts', db)).toBe(DB_TEST_TIMEOUT_MS);
    expect(
      fileDefaultTimeout('/app/a.test.ts', { ...db, env: { ULTIMATE_TEST_PACE: '1.5' } }),
    ).toBe(30_000);
  });

  test('never lowers a larger --timeout the run was given', () => {
    expect(fileDefaultTimeout('/app/a.test.ts', { ...db, cliTimeout: 90_000 })).toBe(90_000);
    expect(fileDefaultTimeout('/app/a.test.ts', { ...db, cliTimeout: 100 })).toBe(20_000);
  });

  test('an unreadable command line leaves Bun its own deadline: a --timeout may be in it', () => {
    // Windows: `bun test --timeout=90000` would have been cut to 20 s.
    expect(fileDefaultTimeout('/app/a.test.ts', { ...db, cliTimeout: null })).toBeUndefined();
  });

  test('a unit, a non-test module and an unreadable file keep the run default', () => {
    expect(fileDefaultTimeout('/app/a.test.ts', { ...db, read: () => 'test()' })).toBeUndefined();
    expect(fileDefaultTimeout('/app/preload.ts', db)).toBeUndefined();
    expect(
      fileDefaultTimeout('/app/gone.test.ts', {
        ...db,
        read: () => readFileSync(MISSING, 'utf8'),
      }),
    ).toBeUndefined();
  });
});
