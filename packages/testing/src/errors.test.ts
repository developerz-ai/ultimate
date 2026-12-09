// A test failure has to be as actionable as a runtime failure, and the title is the first line
// of that contract — in the terminal, the dev overlay and `--json`. These tests prove the
// registry actually reflects what TESTING_ERROR_TITLES declares.

import { describe, expect, test } from 'bun:test';
import { describeErrorCode, errorDocsUrl, hasErrorCode } from '@ultimat3/core';
import {
  FixtureUnknownError,
  fixtureUnknown,
  hostOf,
  NetworkRaceError,
  NetworkSealedError,
  RegistryLeakError,
  TESTING_ERROR_CODES,
  TESTING_ERROR_TITLES,
  TestEvalThresholdError,
  TestJobExpectedError,
  TestSchemaExpectedError,
} from './errors';
import { islandMountMissing } from './island-errors';
import { testName } from './test-types';

describe(testName('unit', 'TESTING_ERROR_TITLES'), () => {
  test('has exactly one entry per code in TESTING_ERROR_CODES, and no others', () => {
    expect(Object.keys(TESTING_ERROR_TITLES).sort()).toEqual([...TESTING_ERROR_CODES].sort());
  });

  test('every title is a non-empty string', () => {
    for (const code of TESTING_ERROR_CODES) {
      expect(typeof TESTING_ERROR_TITLES[code]).toBe('string');
      expect(TESTING_ERROR_TITLES[code].length).toBeGreaterThan(0);
    }
  });

  test('every code this package declares is one it owns, so all of them are titled', () => {
    // Nothing here is borrowed: `TESTING_ERROR_CODES` is exactly what `registerErrorCodes()`
    // is handed at import, unconditionally, so a collision surfaces as X_ERROR_CODE_DUPLICATE.
    expect(Object.keys(TESTING_ERROR_TITLES).length).toBe(TESTING_ERROR_CODES.length);
  });
});

describe(testName('unit', 'error code registry'), () => {
  test('every testing code is registered with its declared title', () => {
    for (const code of TESTING_ERROR_CODES) {
      expect(hasErrorCode(code)).toBe(true);
      expect(describeErrorCode(code).title).toBe(TESTING_ERROR_TITLES[code]);
    }
  });

  test('every testing code documents at its own X_* url', () => {
    for (const code of TESTING_ERROR_CODES) {
      expect(describeErrorCode(code).docs).toBe(errorDocsUrl(code));
    }
  });
});

describe(testName('unit', 'X_TEST_NETWORK_SEALED names the host to allow'), () => {
  test('the fix line carries the request URL and its host, not a placeholder', () => {
    const error = new NetworkSealedError({
      url: 'https://api.stripe.com/v1/charges',
      method: 'POST',
      allowed: ['localhost'],
    });
    expect(error.code).toBe('X_TEST_NETWORK_SEALED');
    expect(error.cause).toBe(
      'POST https://api.stripe.com/v1/charges was not mocked (allowed hosts: localhost)',
    );
    expect(error.fix).toContain("mockFetch('https://api.stripe.com/v1/charges'");
    expect(error.fix).toContain("allowHost('api.stripe.com')");
  });

  test('an empty allowlist reads "none" — never an empty parenthesis the reader must decode', () => {
    const error = new NetworkSealedError({ url: 'https://x.test/', method: 'GET', allowed: [] });
    expect(error.cause).toContain('(allowed hosts: none)');
  });

  test('a URL the URL parser refuses still yields a fix line — hostOf falls back to the input', () => {
    // The seal catches whatever the app passed to fetch(); a relative or malformed specifier is
    // exactly the case where the reader most needs a message rather than a TypeError from here.
    expect(hostOf('not a url at all')).toBe('not a url at all');
    expect(new NetworkSealedError({ url: '/api/me', method: 'GET', allowed: [] }).fix).toContain(
      "allowHost('/api/me')",
    );
  });
});

describe(testName('unit', 'X_TEST_FIXTURE_UNKNOWN lists what IS registered'), () => {
  test('with fixtures registered, the cause names them so a typo is visible', () => {
    const error = new FixtureUnknownError({ name: 'actorr', registered: ['actor', 'seed'] });
    expect(error.code).toBe('X_TEST_FIXTURE_UNKNOWN');
    expect(error.cause).toBe('test requested fixture "actorr"; registered: actor, seed');
    expect(error.fix).toBe(
      'defineFixtures({ actorr: () => buildIt() })   // register it at test setup',
    );
  });

  test('with none registered it says so, rather than printing an empty list', () => {
    expect(new FixtureUnknownError({ name: 'actor', registered: [] }).cause).toBe(
      'test requested fixture "actor" but none are registered',
    );
  });

  test('fixtureUnknown() builds the same error the class does', () => {
    const built = fixtureUnknown('actor', ['seed']);
    expect(built).toBeInstanceOf(FixtureUnknownError);
    expect(built.cause).toBe('test requested fixture "actor"; registered: seed');
  });
});

describe(testName('unit', 'the three matcher/eval failures name the call to edit'), () => {
  test('X_TEST_EVAL_THRESHOLD carries the eval name, the threshold and the scores', () => {
    const error = new TestEvalThresholdError({
      name: 'summarise',
      threshold: 0.8,
      detail: 'terse=0.40',
    });
    expect(error.code).toBe('X_TEST_EVAL_THRESHOLD');
    expect(error.cause).toBe('eval "summarise" scored below 0.8: terse=0.40');
    expect(error.fix).toContain('lower the threshold passed to evalTest()');
  });

  test('X_TEST_SCHEMA_EXPECTED names toRejectInput(action.input), the pasteable call', () => {
    const error = new TestSchemaExpectedError();
    expect(error.code).toBe('X_TEST_SCHEMA_EXPECTED');
    expect(error.fix).toContain('toRejectInput(action.input)');
    expect(error.cause).toContain('Standard Schema');
  });

  test('X_TEST_JOB_EXPECTED names the job export, not the handler', () => {
    const error = new TestJobExpectedError();
    expect(error.code).toBe('X_TEST_JOB_EXPECTED');
    expect(error.fix).toContain('toEmitSteps(myJob)');
    expect(error.fix).toContain('not toEmitSteps(myJob.run)');
  });

  test('X_TEST_NETWORK_RACE tells the reader not to unseal mid-request', () => {
    const error = new NetworkRaceError();
    expect(error.code).toBe('X_TEST_NETWORK_RACE');
    expect(error.cause).toBe('sealed network lost its original fetch mid-request');
    expect(error.fix).toContain('before unsealNetwork()');
  });
});

describe(testName('unit', 'X_TEST_ISLAND_NO_MOUNT keeps chunk metadata outside the code'), () => {
  test('names the export and file in the cause and offers a literal mount example', () => {
    const error = islandMountMissing('apps/web/site/counter.island.tsx', ['Counter', 'PROPS']);

    expect(error.cause).toContain('suggested component: "Counter"');
    expect(error.cause).toContain('"apps/web/site/counter.island.tsx"');
    expect(error.fix).toContain("import { render } from '@solidjs/web';");
    expect(error.fix).toContain("import { mountOver } from '@ultimat3/render/client';");
    expect(error.fix).toContain('Parameters<typeof IslandComponent>[0]');
    expect(error.fix).toContain(
      'return mountOver(el, (root) => render(() => <IslandComponent {...props} />, root));',
    );
    expect(error.fix).not.toContain('Counter');
    expect(error.fix).not.toContain('counter.island.tsx');
  });

  test('keeps the same example for a lowercase export and a path with a newline', () => {
    const usual = islandMountMissing('apps/web/site/counter.island.tsx', ['Counter']);
    const alternate = islandMountMissing('apps/web/site/counter\n.island.tsx', ['counter']);

    expect(alternate.cause).toContain('suggested component: "counter"');
    expect(alternate.cause).toContain('counter\\n.island.tsx');
    expect(alternate.fix).toBe(usual.fix);
  });

  test('an export that is not an identifier is never pasted into JSX', () => {
    // `export { x as 'a b' }` and `export default` are both legal ES and neither can be written as
    // a JSX tag. A paste that emitted one would be a syntax error in the reader's file.
    const error = islandMountMissing('apps/web/site/counter.island.tsx', ['default', 'a b']);

    expect(error.fix).not.toContain('<default');
    expect(error.fix).not.toContain('<a b');
    expect(error.fix).toContain('x g island <name> --at apps/web/site');
  });

  // Alert #176: export names come from `Object.keys` on an imported chunk. A name shaped like code
  // stays data in the cause, and never reaches the JS/JSX in the paste.
  test('an injection-shaped export name cannot alter the literal mount example', () => {
    const hostile = 'X${process.exit(1)};</script><img src=x onerror=alert(1)>';
    const safe = islandMountMissing('apps/web/site/counter.island.tsx', ['Counter']);
    const error = islandMountMissing('apps/web/site/counter.island.tsx', [hostile, 'Counter']);

    expect(error.fix).toBe(safe.fix);
    expect(error.fix).not.toContain('process.exit');
    expect(error.fix).not.toContain('</script>');
    expect(error.fix).not.toContain('<img');
    expect(error.cause).toContain(JSON.stringify(hostile));
    expect(error.cause).toContain('suggested component: "Counter"');
  });

  test('a chunk exporting nothing at all names the generator, not a phantom component', () => {
    const error = islandMountMissing('apps/web/site/counter.island.tsx', []);

    expect(error.code).toBe('X_TEST_ISLAND_NO_MOUNT');
    expect(error.fix).toContain('x g island <name> --at apps/web/site');
    expect(error.cause).toContain('exports nothing');
  });
});

// Plan 101 row S12: the leaked file's path arrives from `Bun.plugin`'s `onLoad`, and the trailing
// `bun test <file>` rendered it with `renderFixLiteral` — double quotes, inside which `$(…)` and a
// backtick still run when the line is pasted.
describe('RegistryLeakError re-run command', () => {
  const rerun = (file: string): string =>
    new RegistryLeakError({ leaks: [{ file, tags: ['t'], tiers: [] }] }).fix.split(
      'then re-run: ',
    )[1] ?? '';

  test('a path carrying a command substitution is never spliced into bun test', () => {
    expect(rerun('a/$(touch pwned).test.ts')).toBe("bun test '<the file the cause names>'");
    expect(rerun('a/`id`.test.ts')).toBe("bun test '<the file the cause names>'");
  });

  test('an ordinary path, and one with a quote JSON can escape, still travel', () => {
    expect(rerun('packages/cli/src/cmd-dev.test.ts')).toBe(
      'bun test "./packages/cli/src/cmd-dev.test.ts"',
    );
    expect(rerun('a file" with a quote.test.ts')).toBe(
      String.raw`bun test "./a file\" with a quote.test.ts"`,
    );
    // Already anchored, or absolute: left as written.
    expect(rerun('/abs/x.test.ts')).toBe('bun test "/abs/x.test.ts"');
  });
});
