// `DATABASE_URL=<prod> x db seed` from a shell that names nothing: it reads as development and writes
// dev rows, so it says where before the first one. Everybody who said which database it is, or whose
// database is this machine's, hears nothing.

import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test';
import { logger } from '@ultimat3/core';
import { unnamedRemoteSeed, warnUnnamedRemoteSeed } from './db-seed-target';

const embedded = { mode: 'embedded', url: 'pglite:///app/.x/pgdata' } as const;
const external = (url: string) => ({ mode: 'external', url }) as const;
const PROD = external('postgres://app:s3cr3t@db.prod.example.com:5432/app');

const warned = spyOn(logger, 'warn').mockImplementation(() => undefined);
afterEach(() => {
  warned.mockClear();
});
afterAll(() => warned.mockRestore());

describe('unit · x db seed at a database on another machine', () => {
  test.each([
    ['a shell that names nothing', {}, PROD, 'db.prod.example.com'],
    ['a host in the query', {}, external('postgres:///app?host=db.example.com'), 'db.example.com'],
    ['an address', {}, external('postgres://app@[2001:db8::1]/app'), '[2001:db8::1]'],
    ['a URL that does not parse', {}, external('not a url'), 'a URL that names no host'],
    [
      'a whole URL pasted as the host',
      {},
      external('postgres:///app?host=postgres://app:s3cr3t@db.example.com'),
      'a URL that names no host',
    ],
    ['an environment that is named', { ULTIMATE_ENV: 'development' }, PROD, undefined],
    ['one the platform names', { NODE_ENV: 'production' }, PROD, undefined],
    ['the embedded database', {}, embedded, undefined],
    ['this machine`s own', {}, external('postgres://app@localhost/app'), undefined],
    ['a local socket', {}, external('postgres:///app?host=/run/postgresql'), undefined],
  ] as const)('%s', (_name, env, database, host) => {
    expect(unnamedRemoteSeed(env, database)).toBe(host);
    warnUnnamedRemoteSeed(env, database);
    expect(warned).toHaveBeenCalledTimes(host === undefined ? 0 : 1);
  });

  test('the warning names the host and never the credential beside it', () => {
    warnUnnamedRemoteSeed({}, PROD);
    const said = JSON.stringify(warned.mock.calls);
    expect(said).toContain('db.prod.example.com');
    expect(said).toContain('export ULTIMATE_ENV=');
    expect(said).not.toContain('s3cr3t');
  });
});
