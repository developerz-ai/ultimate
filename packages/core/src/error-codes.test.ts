// Single responsibility: core's own entries in the framework-wide code registry. `errors.test.ts`
// covers the registry's mechanics (duplicates, snapshots, sorting); this file pins the codes core
// declares, because an unregistered code still renders — as a humanised guess nobody wrote.

import { afterAll, describe, expect, test } from 'bun:test';
import {
  describeErrorCode,
  errorCodeSnapshot,
  errorDocsUrl,
  hasErrorCode,
  listErrorCodes,
  registerErrorCodes,
  resetErrorCodes,
} from './error-codes';
import { UltimateError } from './errors';

// The registry is process-global, every package fills it once at import time, and bun shares one
// process across files — so the reset below would strip whatever ran before this file and leave
// their errors rendering the humanised fallback for the rest of the run. Same guard, same reason
// as errors.test.ts: snapshot at module scope, undo in `afterAll`.
const restoreRegistry = errorCodeSnapshot();

afterAll(restoreRegistry);

describe('the codes core owns', () => {
  // Core owns this one because core owns the cursor codec, and the title is the only thing
  // standing between `x doctor` reporting a forgeable page position and reporting `cursor secret
  // dev` — the humanised fallback, which reads like a setting rather than a defect.
  test('X_CURSOR_SECRET_DEV is registered, not humanised', () => {
    // Reset first, so this passes on core's own table rather than on whatever an earlier import
    // happened to register — the claim is ownership, not that something, somewhere, filled it in.
    resetErrorCodes();
    expect(hasErrorCode('X_CURSOR_SECRET_DEV')).toBe(true);
    expect(describeErrorCode('X_CURSOR_SECRET_DEV').title).toBe(
      'cursors are signed with the shipped development key',
    );
  });
});

describe('where an error sends its reader', () => {
  // `https://ultimate.dev/errors/<code>` answered 404 on every error 9.x threw, and the wiki page
  // that replaced it had no per-code anchor. The docs site serves one page per code.
  test('every code, registered or not, points at its own page on the docs site', () => {
    resetErrorCodes();
    for (const code of ['X_ABORTED', 'X_CONFIG_INVALID', 'X_INTERNAL', 'X_TIMEOUT']) {
      expect(describeErrorCode(code).docs).toBe(`https://ultimate.developerz.ai/errors/${code}/`);
      expect(describeErrorCode(code).docs).toBe(errorDocsUrl(code));
    }
  });

  // The docs site serves a page for a framework code and for nothing else: a link to an app's code
  // would be a 404 printed under `docs:` as if the framework wrote the page.
  test('a code nobody registered, or an app registered, has no docs line', () => {
    expect(describeErrorCode('X_NOBODY_REGISTERED_THIS').docs).toBeUndefined();
    registerErrorCodes({ X_APP_OWNED_CODE: { title: 'an app code' } });
    expect(describeErrorCode('X_APP_OWNED_CODE').docs).toBeUndefined();
    expect(
      listErrorCodes().find((entry) => entry.code === 'X_APP_OWNED_CODE')?.docs,
    ).toBeUndefined();
    const error = new UltimateError({ code: 'X_APP_OWNED_CODE', cause: 'c', fix: 'f' });
    expect(error.docs).toBeUndefined();
    expect(error.toJSON()).not.toHaveProperty('docs');
    expect(error.format({ docs: true }).split('\n')).toHaveLength(3);
  });

  test('a framework package’s registration is the one that links', () => {
    registerErrorCodes(
      { X_FRAMEWORK_OWNED_CODE: { title: 'a framework code' } },
      { owner: 'framework' },
    );
    expect(describeErrorCode('X_FRAMEWORK_OWNED_CODE').docs).toBe(
      'https://ultimate.developerz.ai/errors/X_FRAMEWORK_OWNED_CODE/',
    );
  });

  test('a declaration that sets its own docs keeps it', () => {
    registerErrorCodes({ X_OWN_DOCS_PIN: { title: 'own', docs: 'docs://recipes/x' } });
    expect(describeErrorCode('X_OWN_DOCS_PIN').docs).toBe('docs://recipes/x');
  });

  test('an UltimateError follows: its docs line is its own code’s page', () => {
    expect(new UltimateError({ code: 'X_INTERNAL', cause: 'c', fix: 'f' }).docs).toBe(
      'https://ultimate.developerz.ai/errors/X_INTERNAL/',
    );
  });
});
