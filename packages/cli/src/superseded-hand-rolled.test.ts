// The hand-rolled rows (`superseded-hand-rolled.ts`), each against the workaround it names and the
// look-alike it must not, plus the two reads they need: `#` comments and code-only patterns.

import { describe, expect, test } from 'bun:test';
import { SUPERSEDED_WORKAROUNDS } from './superseded';
import { commentBlocks, matchSuperseded } from './superseded-match';

const ids = (path: string, text: string): readonly string[] =>
  matchSuperseded(path, text, SUPERSEDED_WORKAROUNDS).map((hit) => hit.id);

describe('unit · # comments', () => {
  // A trailing comment joins the block above it, as a trailing `//` does: one note, one sentence.
  test('a shell script, a TOML file and an extensionless bin/ script read # comments', () => {
    const text = '#!/bin/sh\n# one\n# two\necho hi # three\nexit 0\n# four\n';
    for (const path of ['scripts/check.sh', 'bunfig.toml', 'bin/check']) {
      expect(commentBlocks(path, text).map((block) => block.text)).toEqual([
        '!/bin/sh one two three',
        'four',
      ]);
    }
  });

  test('a # in TypeScript is code, never a comment', () => {
    expect(commentBlocks('a.ts', '#private = 1;\n')).toEqual([]);
  });
});

describe('unit · patched-ultimat3-dependency', () => {
  const manifest = (key: string): string =>
    `{\n  "patchedDependencies": {\n    "${key}": "patches/fix.patch"\n  }\n}\n`;

  test('a patch on an @ultimat3 package is the workaround, at its line', () => {
    expect(
      matchSuperseded('package.json', manifest('@ultimat3/jobs@31.51.0'), SUPERSEDED_WORKAROUNDS),
    ).toEqual([{ id: 'patched-ultimat3-dependency', at: 'package.json:3' }]);
    expect(ids('apps/web/package.json', manifest('@ultimat3/jobs@31.51.0'))).toEqual([
      'patched-ultimat3-dependency',
    ]);
  });

  // The row knows one fix, shipped in 31.52.0: a patch on a release at or past it carries a bug
  // that release did not fix, and deleting it would bring the bug back.
  test('a patch on a release at or past the fix is not one: no shipped release retires it', () => {
    expect(ids('package.json', manifest('@ultimat3/jobs@31.51.9'))).toEqual([
      'patched-ultimat3-dependency',
    ]);
    expect(ids('package.json', manifest('@ultimat3/core@30.4.1'))).toEqual([
      'patched-ultimat3-dependency',
    ]);
    for (const version of ['31.52.0', '31.60.2', '32.1.1', '100.0.0']) {
      expect([version, ids('package.json', manifest(`@ultimat3/jobs@${version}`))]).toEqual([
        version,
        [],
      ]);
    }
  });

  test('a patch on any other package is not one, nor the same text outside a manifest', () => {
    expect(ids('package.json', manifest('left-pad@1.3.0'))).toEqual([]);
    expect(ids('a.ts', `const m = '"@ultimat3/jobs@31.51.0": "patches/fix.patch"';`)).toEqual([]);
  });
});

describe('unit · bunfig-jsx-preload', () => {
  test('a preload of its own that installs the render loader for .tsx', () => {
    const text = [
      '// Our workspace tests need the JSX transform: preload it here.',
      "import { installRenderLoader } from '@ultimat3/render/server';",
      'installRenderLoader();',
    ].join('\n');
    expect(ids('packages/ui/test/preload.ts', text)).toEqual(['bunfig-jsx-preload']);
  });

  test('a bunfig.toml line naming the extra JSX preload', () => {
    const text =
      '[test]\n# the extra preload compiles .tsx with the framework JSX\npreload = ["@ultimat3/testing/preload", "./jsx.ts"]\n';
    expect(ids('packages/ui/bunfig.toml', text)).toEqual(['bunfig-jsx-preload']);
  });

  // A note may say why the framework preload is there: only a preload beside it is the extra one.
  test('a JSX note above the framework preload alone is not one', () => {
    for (const line of [
      'preload = ["@ultimat3/testing/preload"]',
      "preload = [ '@ultimat3/testing/preload' ]  # the one preload",
      'preload = "@ultimat3/testing/preload"',
    ]) {
      const text = `[test]\n# preload for JSX tests\n${line}\n`;
      expect([line, ids('packages/ui/bunfig.toml', text)]).toEqual([line, []]);
    }
  });

  test('a JSX note above a preload naming a file of its own, as a string, is one', () => {
    const text = '[test]\n# preload for JSX tests\npreload = "./jsx.ts"\n';
    expect(ids('packages/ui/bunfig.toml', text)).toEqual(['bunfig-jsx-preload']);
  });

  test('the framework preload alone, with its scaffold comment, is not one', () => {
    const text =
      '[test]\nroot = "."\n# Frozen clock, seeded RNG, sealed network.\npreload = ["@ultimat3/testing/preload"]\n';
    expect(ids('bunfig.toml', text)).toEqual([]);
  });
});

describe('unit · chrome-path-symlink', () => {
  test('a CI step that links Chromium where Chrome was looked for', () => {
    const text = [
      '      # x verify looks for google-chrome: symlink chromium there',
      '      - run: sudo ln -sf /usr/bin/chromium /usr/bin/google-chrome',
    ].join('\n');
    expect(ids('.github/workflows/ci.yml', text)).toEqual(['chrome-path-symlink']);
  });

  test('a symlink of anything else, or CHROME_PATH set, is not one', () => {
    expect(ids('bin/setup', '# link the hooks\nln -s ../hooks .git/hooks\n')).toEqual([]);
    expect(ids('bin/setup', '# chrome lives here\nexport CHROME_PATH=/usr/bin/chromium\n')).toEqual(
      [],
    );
  });
});

describe('unit · build-before-verify', () => {
  test('a wrapper that builds first because budgets needs the stats', () => {
    const text = [
      '#!/bin/sh',
      '# build first: budgets is X_BUDGET_UNMEASURED on a fresh clone',
      'bunx x build --target static',
      'exec bunx x verify "$@"',
    ].join('\n');
    expect(ids('bin/check', text)).toEqual(['build-before-verify']);
  });

  test('a deploy script that builds is not one: no note ties the build to the gate', () => {
    expect(ids('bin/deploy', '# ship it\nbunx x build\nbunx x deploy\n')).toEqual([]);
  });
});

describe('unit · advisory-lock-by-hand', () => {
  test('a hand-written advisory lock in app code', () => {
    const text = "await tx.unsafe('select pg_advisory_xact_lock(hashtext($1))', [key]);";
    expect(matchSuperseded('apps/web/api/pay.ts', text, SUPERSEDED_WORKAROUNDS)).toEqual([
      { id: 'advisory-lock-by-hand', at: 'apps/web/api/pay.ts:1' },
    ]);
  });

  test('once per file, however many calls; a comment naming it is not the call', () => {
    const text = 'lock(`pg_advisory_xact_lock(1)`);\nlock(`pg_advisory_xact_lock(2)`);';
    expect(ids('a.ts', text)).toEqual(['advisory-lock-by-hand']);
    expect(ids('a.ts', '// lockKey replaced pg_advisory_xact_lock here\nf();')).toEqual([]);
    expect(ids('docs/locks.md', 'We used `pg_advisory_xact_lock` before lockKey.')).toEqual([]);
  });

  // #1813: a test taking the lock by hand is a test of the lock, not the workaround.
  test('a test file taking the advisory lock is a test, not the workaround', () => {
    const text = 'await sql`select pg_advisory_xact_lock(1)`;';
    for (const path of ['apps/web/api/payouts.test.ts', 'apps/web/api/lock.live.test.tsx']) {
      expect([path, ids(path, text)]).toEqual([path, []]);
    }
    expect(ids('apps/web/api/payouts.ts', text)).toEqual(['advisory-lock-by-hand']);
  });

  // lockKey is one blocking, exclusive, transaction-scoped lock: a session lock outlives the
  // transaction, a try-lock never waits, a shared one admits other holders. Telling those to move
  // to lockKey would change what they protect, so only the equivalent lock is the workaround.
  test('a session, try or shared advisory lock is not lockKey, so it is not one', () => {
    for (const call of [
      'pg_advisory_lock(1)',
      'pg_try_advisory_lock(1)',
      'pg_try_advisory_xact_lock(1)',
      'pg_advisory_xact_lock_shared(1)',
      'pg_advisory_lock_shared(1)',
    ]) {
      expect([call, ids('a.ts', `await sql\`select ${call}\`;`)]).toEqual([call, []]);
    }
  });
});

// A fix that opens with a shell command is pasted into a shell: its explanation follows a `#`, so
// `export X=1 — why` never hands `—` and the prose to the command as operands.
describe('unit · a shell fix pastes as it is', () => {
  test('every row whose fix opens with a command keeps its prose behind a # comment', () => {
    const shell = SUPERSEDED_WORKAROUNDS.filter((row) => /^(?:x|bunx|export) /.test(row.fix));
    expect(shell.length).toBeGreaterThan(0);
    for (const row of shell) {
      const command = row.fix.split(/\s+#\s/)[0] ?? '';
      expect([row.id, /[—’]/.test(command)]).toEqual([row.id, false]);
    }
  });
});

describe('unit · retry-in-error-prose', () => {
  test('code reading an error’s prose to decide whether to retry', () => {
    expect(ids('a.ts', "if (error.cause.includes('try again')) await later();")).toEqual([
      'retry-in-error-prose',
    ]);
    expect(ids('a.ts', 'const again = /retry/i.test(err.message);')).toEqual([
      'retry-in-error-prose',
    ]);
  });

  test('reading the classification, or prose for anything else, is not one', () => {
    expect(ids('a.ts', "if (error.retry === 'retryable') await later();")).toEqual([]);
    expect(ids('a.ts', "if (error.message.includes('not found')) return;")).toEqual([]);
  });
});

describe('unit · oidc-by-hand', () => {
  test('app code fetching an issuer’s discovery document itself', () => {
    const text = "const doc = await fetch(issuer + '/.well-known/openid-configuration');";
    expect(ids('apps/web/api/sso.ts', text)).toEqual(['oidc-by-hand']);
  });

  test('a link in prose or a comment is not a sign-in slice', () => {
    expect(ids('a.ts', '// see /.well-known/openid-configuration\nf();')).toEqual([]);
    expect(ids('README.md', 'Discovery: `/.well-known/openid-configuration`.')).toEqual([]);
  });

  // #1805: a test identity provider plays the issuer's side. It answers the well-known route and
  // serves the keys; oidcLogin replaces the client, never the provider it signs in against.
  test('a module serving discovery is the provider, not a hand-written client', () => {
    const routed = [
      'export const fakeIdp = Bun.serve({ port: 0, routes: {',
      "  '/.well-known/openid-configuration': () => Response.json(discovery),",
      '} });',
    ].join('\n');
    const compared = [
      'export function handle(request: Request): Response {',
      '  const { pathname } = new URL(request.url);',
      "  if (pathname === '/.well-known/openid-configuration') return Response.json(doc);",
      "  return new Response('no', { status: 404 });",
      '}',
    ].join('\n');
    const cased = [
      'switch (pathname) {',
      "  case '/.well-known/openid-configuration':",
      '    return Response.json(doc);',
      '}',
    ].join('\n');
    const emitted = [
      "const at = issuer + '/.well-known/openid-configuration';",
      "const doc = { issuer, jwks_uri: issuer + '/jwks', authorization_endpoint: issuer + '/a' };",
    ].join('\n');
    for (const [name, text] of [
      ['routed', routed],
      ['compared', compared],
      ['cased', cased],
      ['emitted', emitted],
    ] as const) {
      expect([name, ids('apps/web/app/auth/fake-idp.ts', text)]).toEqual([name, []]);
    }
  });

  test('a provider naming the discovery path once and answering it by that name', () => {
    const text = [
      "import { document } from './fake-idp-document';",
      "const discoveryPath = '/.well-known/openid-configuration';",
      'export function handle(request: Request): Response {',
      '  const { pathname } = new URL(request.url);',
      '  if (pathname === discoveryPath) return Response.json(document);',
      "  return new Response('no', { status: 404 });",
      '}',
    ].join('\n');
    expect(ids('apps/web/app/auth/fake-idp.ts', text)).toEqual([]);
    const routed = [
      "const DISCOVERY = '/.well-known/openid-configuration';",
      'Bun.serve({ routes: { [DISCOVERY]: () => Response.json(document) } });',
    ].join('\n');
    expect(ids('apps/web/app/auth/fake-idp.ts', routed)).toEqual([]);
  });

  test('a client naming the path, or renaming jwks_uri as it reads it, is still one', () => {
    const named = [
      "const DISCOVERY = '/.well-known/openid-configuration';",
      'const res = await fetch(issuer + DISCOVERY);',
    ].join('\n');
    expect(ids('apps/web/api/sso.ts', named)).toEqual(['oidc-by-hand']);
    for (const read of [
      'const { jwks_uri: jwksUrl } = await res.json();',
      'const { issuer: iss, jwks_uri: jwksUrl } = (await res.json()) as Discovery;',
      'const keys = await res.json().then(({ jwks_uri: jwksUrl }) => fetch(jwksUrl));',
    ]) {
      const text = `const res = await fetch(issuer + '/.well-known/openid-configuration');\n${read}`;
      expect([read, ids('apps/web/api/sso.ts', text)]).toEqual([read, ['oidc-by-hand']]);
    }
  });

  test('a test file reaching discovery is a test, not a sign-in slice', () => {
    const text = "const res = await fetch(idp.url + '/.well-known/openid-configuration');";
    for (const path of ['apps/web/app/auth/sso.test.ts', 'apps/web/e2e/sso.e2e.test.tsx']) {
      expect([path, ids(path, text)]).toEqual([path, []]);
    }
  });

  test('a client reading the key set’s address is still one', () => {
    const text = [
      'interface Discovery { jwks_uri: string; authorization_endpoint: string }',
      "const res = await fetch(new URL('/.well-known/openid-configuration', issuer));",
      'const doc = (await res.json()) as Discovery;',
      'const keys = await fetch(doc.jwks_uri);',
    ].join('\n');
    expect(ids('apps/web/api/sso.ts', text)).toEqual(['oidc-by-hand']);
  });
});

describe('unit · limiter-on-lease-store', () => {
  test('a rate limit built over LeaseStore, its note beside it', () => {
    const text = [
      '// Fleet-wide limiter: one lease per slot, so 4 workers share the 10 req/s.',
      'export const slots = (store: LeaseStore) => store.acquire(key, ttl);',
    ].join('\n');
    expect(ids('apps/web/api/limit.ts', text)).toEqual(['limiter-on-lease-store']);
  });

  test('a lease with no limiter note is a lease', () => {
    const text =
      '// One leader runs the sweep.\nconst leader = (store: LeaseStore) => store.acquire();';
    expect(ids('a.ts', text)).toEqual([]);
  });
});
