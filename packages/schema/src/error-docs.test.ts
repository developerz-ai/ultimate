import { describe, expect, test } from 'bun:test';
import { errorDocsUrl } from './error-docs';

describe('errorDocsUrl', () => {
  test('is the docs site page for the code, with the trailing slash the site serves', () => {
    expect(errorDocsUrl('X_DB_DRIFT')).toBe('https://ultimate.developerz.ai/errors/X_DB_DRIFT/');
  });

  // The pathname a browser resolves, not the string built: `encodeURIComponent` leaves `.` and
  // `..` alone, and URL parsing drops a dot segment — `errors/../` was the site root.
  test.each(['..', '.', '../x?y#z', 'X_A/../..', '%2e%2e', 'x_db_drift', 'X_', ''])(
    'a string that is not a code (%p) never becomes a path: it gets the codes index',
    (code) => {
      expect(new URL(errorDocsUrl(code)).pathname).toBe('/error-codes/');
    },
  );

  test('a valid code resolves to exactly its own page under /errors/', () => {
    expect(new URL(errorDocsUrl('X_N_PLUS_ONE_QUERY')).pathname).toBe(
      '/errors/X_N_PLUS_ONE_QUERY/',
    );
  });
});
