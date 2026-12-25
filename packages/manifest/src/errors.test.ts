// A registered error code is a contract: hasErrorCode() must see it, describeErrorCode()
// must render the title this package declared, and every code must resolve to its docs
// page. `x verify` shows these codes verbatim, so a silent drift here is a silent drift
// for every developer and every agent reading the gate.

import { describe, expect, test } from 'bun:test';
import { describeErrorCode, errorDocsUrl, hasErrorCode } from '@ultimat3/core';
import { MANIFEST_ERROR_CODES, MANIFEST_ERROR_TITLES, ManifestBreakingError } from './errors';

describe('MANIFEST_ERROR_TITLES', () => {
  test('has exactly one title per declared code, and no extras', () => {
    const titled = Object.keys(MANIFEST_ERROR_TITLES).sort();
    const declared = [...MANIFEST_ERROR_CODES].sort();
    expect(titled).toEqual(declared);
  });
});

describe('registration', () => {
  test('every declared code is registered in the framework-wide registry', () => {
    for (const code of MANIFEST_ERROR_CODES) {
      expect(hasErrorCode(code)).toBe(true);
    }
  });

  test('describeErrorCode renders the title this package declared', () => {
    for (const code of MANIFEST_ERROR_CODES) {
      expect(describeErrorCode(code).title).toBe(MANIFEST_ERROR_TITLES[code]);
    }
  });
});

describe('docs', () => {
  test('every code resolves to its canonical docs page', () => {
    for (const code of MANIFEST_ERROR_CODES) {
      expect(describeErrorCode(code).docs).toBe(errorDocsUrl(code));
    }
  });
});

/**
 * The message an app meets the FIRST time this gate fires, asserted as text because text is the
 * whole product of an error: three separate things in it were wrong, and every one of them sent a
 * reader somewhere that cannot work.
 */
describe('X_MANIFEST_BREAKING says something a reader can act on', () => {
  const changes = [
    {
      of: 'actions.publishPost',
      path: 'actions.publishPost',
      detail: 'action removed',
      unsaid: false,
    },
  ];

  test('the first-fire shape does not describe a comparison that moved', () => {
    // `from === to` is GUARANTEED here, not an edge case: the drift gate forces the committed
    // manifest to match the code in any green state, so both sides read the same package.json.
    const error = new ManifestBreakingError({ changes, from: '0.1.0', to: '0.1.0' });
    expect(error.cause).toBe(
      '1 breaking change(s) against the committed x.manifest.json, with package.json unchanged at 0.1.0: actions.publishPost: action removed',
    );
    expect(error.cause).not.toContain('from 0.1.0 to 0.1.0');
  });

  test('a version that really did move keeps the comparison', () => {
    const error = new ManifestBreakingError({ changes, from: '1.4.2', to: '1.5.0' });
    expect(error.cause).toBe(
      '1 breaking change(s) from 1.4.2 to 1.5.0 with no major version bump: actions.publishPost: action removed',
    );
  });

  /**
   * `AppConfig` has no `version` field and `defineConfig` excess-property-checks its literal, so
   * the old line — "bump the major version in app.config.ts" — fails typecheck when followed
   * literally. The version is read from `package.json`.
   */
  test('the fix names package.json, the file the version is actually read from', () => {
    for (const from of ['1.4.2', '0.1.0', 'next']) {
      const fix = new ManifestBreakingError({ changes, from, to: from }).fix;
      expect(fix, from).toContain('package.json');
      expect(fix, from).not.toContain('app.config.ts');
    }
  });

  /**
   * `x new` scaffolds an app at `0.1.0`, and `majorOf` compares leading integers only. The line led
   * with `x manifest`, which moves neither commit the gate compares with; `errors-fix.test.ts` runs
   * this one against a repository.
   */
  test('a 0.x app is led to 1.0.0, and told that a 0.x minor is not enough', () => {
    const fix = new ManifestBreakingError({ changes, from: '0.1.0', to: '0.1.0' }).fix;
    expect(fix).toStartWith('bun pm pkg set version=1.0.0 && x manifest   # the major bump');
    expect(fix.split('x manifest')).toHaveLength(2);
    expect(fix).toContain('a 0.x minor does not satisfy this gate');
  });

  test('a shipped app is told to raise the leading integer, not to re-commit a baseline', () => {
    const fix = new ManifestBreakingError({ changes, from: '1.4.2', to: '1.5.0' }).fix;
    // The leading integer of the COMMITTED version, plus one: `majorOf` compares nothing else.
    // Then the manifest, which records the version: the bump alone left `x verify` red on
    // X_MANIFEST_DRIFT and on a stale openapi.json. After the bump and never in its place —
    // re-committing the baseline by itself would publish the break unannounced.
    expect(fix).toStartWith('bun pm pkg set version=2.0.0 && x manifest   # the major bump');
    expect(fix.split('x manifest')).toHaveLength(2);
  });

  test('a version with no recognisable major is told nothing about 0.x', () => {
    const fix = new ManifestBreakingError({ changes, from: 'next', to: 'next' }).fix;
    expect(fix).toStartWith('bun pm pkg set version=');
    expect(fix).not.toContain('0.x');
  });
});
