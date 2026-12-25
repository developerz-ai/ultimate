import { afterEach, describe, expect, test } from 'bun:test';
import { urlForDatabase, urlForUser } from './url-target';

const ADMIN = 'postgres://user:pw@localhost:5432/postgres';

/** The driver reads it for a URL that names no host. */
const hostBefore = process.env['PGHOST'];
const setHost = (host: string | undefined): void => {
  if (host === undefined) delete process.env['PGHOST'];
  else process.env['PGHOST'] = host;
};
afterEach(() => setHost(hostBefore));

describe('urlForDatabase', () => {
  test('swaps the database and keeps credentials and parameters', () => {
    expect(urlForDatabase(`${ADMIN}?sslmode=disable`, 'app_w1')).toBe(
      'postgres://user:pw@localhost:5432/app_w1?sslmode=disable',
    );
  });

  // `Bun.SQL` takes each of these over the path.
  test.each(['dbname', 'DBNAME', 'database'])('drops ?%s=, which would win over it', (name) => {
    const url = urlForDatabase(`${ADMIN}?${name}=postgres&sslmode=disable&${name}=other`, 'app_w1');
    expect(url).toBe('postgres://user:pw@localhost:5432/app_w1?sslmode=disable');
    expect(new Bun.SQL(url).options.database).toBe('app_w1');
  });

  test('a name reaches the driver as it is, and a URL without a host stays one', () => {
    setHost(undefined);
    const url = urlForDatabase('postgres:///postgres?user=u', 'a "b" 100%');
    expect(new Bun.SQL(url).options).toMatchObject({ database: 'a "b" 100%', username: 'u' });
    expect(new URL(url).hostname).toBe('');
  });

  test('a URL that takes no database is refused, never handed back as it was', () => {
    expect(() => urlForDatabase('postgres:?user=u', 'app_w1')).toThrow('the database "app_w1"');
  });
});

describe('urlForUser', () => {
  test.each(['', '?user=postgres&password=x', '?User=postgres'])(
    'signs in as the user it is given, whatever the URL said%s',
    (query) => {
      const url = urlForUser(`${ADMIN}${query}`, 'x_app', 'secret');
      expect(url).toBe('postgres://x_app:secret@localhost:5432/postgres');
      expect(new Bun.SQL(url).options.username).toBe('x_app');
    },
  );

  // `URL` drops credentials set beside no host, without a word: the suite ran as the owner.
  test.each([
    [undefined, 'postgres:///app?user=u&password=p', 'postgres://x_app:secret@localhost/app'],
    ['db.example', 'postgres:///app?user=u', 'postgres://x_app:secret@db.example/app'],
    [undefined, 'postgres:/app?user=u', 'postgres://x_app:secret@postgres/app'],
  ])('with PGHOST=%s, %s keeps the server the driver takes for it', (host, given, expected) => {
    setHost(host);
    const url = urlForUser(given, 'x_app', 'secret');
    expect(url).toBe(expected);
    expect(new Bun.SQL(url).options.hostname).toBe(new Bun.SQL(given).options.hostname);
  });

  test('a socket named in the URL stays the way in', () => {
    setHost(undefined);
    const url = urlForUser('postgres:///app?host=/run/pg&user=u', 'x_app', 'secret');
    expect(new Bun.SQL(url).options).toMatchObject({
      path: '/run/pg/.s.PGSQL.5432',
      username: 'x_app',
    });
  });

  // A bare IPv6 address, a socket's directory: neither is a URL's host. And a URL that names no
  // database means the one called as its user, which another user would change.
  test.each([
    ['::1', 'postgres:///app?user=u'],
    ['/run/pg', 'postgres:///app?user=u'],
    [undefined, 'postgres://localhost?user=u'],
  ])('with PGHOST=%s, %s is refused, never handed back for the old role', (host, given) => {
    setHost(host);
    expect(() => urlForUser(given, 'x_app', 'secret')).toThrow('the role "x_app"');
  });

  test('the refusal shows no password', () => {
    try {
      urlForUser('postgres://localhost?user=u&password=hunter2', 'x_app', 'secret');
      expect.unreachable('a URL without a database was accepted');
    } catch (error) {
      expect(error).toMatchObject({ code: 'X_DB_UNAVAILABLE' });
      expect(Bun.inspect(error)).not.toMatch(/hunter2|secret/);
    }
  });
});
