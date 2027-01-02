// Which database failures tell a caller to come back. Only those met before the statement was sent: a
// connection that closed under one leaves open whether it ran, and a missing url stays missing.

import { describe, expect, test } from 'bun:test';
import { errorRetry } from '@ultimat3/core';
import { postgresClient } from './client';
import { dbUnavailable, driverError, poolAcquireTimeout } from './errors';
import { statementUnanswered } from './pool-sweep';
import { sql } from './sql';

const failure = (code: string) => Object.assign(new Error('from the driver'), { code });
const refusal = (errno: string) =>
  Object.assign(failure('ERR_POSTGRES_SERVER_ERROR'), { errno, severity: 'FATAL' });
const told = (error: { readonly meta?: unknown }) => ({
  retry: errorRetry(error),
  meta: error.meta,
});

describe('a database that is away', () => {
  test.each([
    'ERR_POSTGRES_CONNECTION_REFUSED',
    'ERR_POSTGRES_CONNECTION_FAILED',
    'ERR_POSTGRES_CONNECTION_TIMEOUT',
  ])('%s: not sent, come back', (code) => {
    const error = driverError('select 1', failure(code));
    expect(error.code).toBe('X_DB_UNAVAILABLE');
    expect(told(error)).toEqual({
      retry: 'retryable',
      meta: { unsent: true, retryAfterSeconds: 5 },
    });
  });

  test('a server that still starts refuses the connection, not the statement', () => {
    const error = driverError('select 1', refusal('57P03'));
    expect(told(error)).toEqual({
      retry: 'retryable',
      meta: { sqlState: '57P03', unsent: true, retryAfterSeconds: 5 },
    });
  });

  test('no connection to be had, from the server or from the pool, is soon over', () => {
    for (const error of [
      driverError('select 1', refusal('53300')),
      poolAcquireTimeout(5_000, 20),
    ]) {
      expect(error.code).toBe('X_DB_POOL_EXHAUSTED');
      expect(told(error)).toMatchObject({
        retry: 'retryable',
        meta: { unsent: true, retryAfterSeconds: 1 },
      });
    }
  });

  // It had room for one more, and what did not answer is the server: as long away as one that refuses.
  test('a server that takes no connection in time was sent no statement either', async () => {
    const silent = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: { data: () => undefined },
    });
    const client = postgresClient({
      url: `postgres://app@127.0.0.1:${String(silent.port)}/x`,
      role: 'web',
      env: {},
      profile: { acquireTimeoutMs: 100 },
    });
    try {
      const error = await client.reserve().then(
        () => expect.unreachable('a silent port answered'),
        (thrown: unknown) => thrown,
      );
      expect(error).toMatchObject({
        code: 'X_DB_POOL_EXHAUSTED',
        meta: { waitedMs: 100, unsent: true, retryAfterSeconds: 5 },
      });
      expect(errorRetry(error)).toBe('retryable');
    } finally {
      silent.stop(true);
      await client.close();
    }
  });

  test('the driver itself: a port nobody listens on', async () => {
    const client = postgresClient({ url: 'postgres://app@127.0.0.1:1/x', role: 'web', env: {} });
    const error = await client.query(sql`select 1`).then(
      () => expect.unreachable('a closed port answered'),
      (thrown: unknown) => thrown,
    );
    expect(error).toMatchObject({
      code: 'X_DB_UNAVAILABLE',
      retry: 'retryable',
      meta: { unsent: true },
    });
    await client.close();
  });
});

describe('a statement that was sent promises nothing, and says so', () => {
  test.each([
    [
      'a connection that closed under its statement',
      () => driverError('update t', failure('ERR_POSTGRES_CONNECTION_CLOSED')),
    ],
    ['a server told to stop, its statement begun', () => driverError('update t', refusal('57P01'))],
    ['no answer past the bound', () => statementUnanswered('update t', 15_000)],
  ])('%s', (_, made) => {
    const error = made();
    expect(errorRetry(error)).toBe('terminal');
    expect(error.meta).toMatchObject({ unsent: false });
    expect(error.meta).not.toHaveProperty('retryAfterSeconds');
  });

  test('a missing url and a refused statement are no outage', () => {
    for (const error of [
      dbUnavailable('DATABASE_URL is not set'),
      driverError('select nope', refusal('42703')),
    ]) {
      expect(errorRetry(error)).toBe('terminal');
      expect(error.meta ?? {}).not.toHaveProperty('unsent');
    }
  });

  test('a statement the server had no memory for has the code of a full pool, and not its promise', () => {
    const error = driverError('select every row', refusal('53200'));
    expect(error.code).toBe('X_DB_POOL_EXHAUSTED');
    expect(error.meta).toEqual({ sqlState: '53200' });
  });
});
