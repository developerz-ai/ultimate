import { describe, expect, test } from 'bun:test';
import { errorDocsUrl } from './error-docs';

describe('errorDocsUrl', () => {
  test('is the docs site page for the code, with the trailing slash the site serves', () => {
    expect(errorDocsUrl('X_DB_DRIFT')).toBe('https://ultimate.developerz.ai/errors/X_DB_DRIFT/');
  });

  test('a code is one path segment: nothing in it can leave the errors directory', () => {
    expect(errorDocsUrl('../x?y#z')).toBe('https://ultimate.developerz.ai/errors/..%2Fx%3Fy%23z/');
  });
});
