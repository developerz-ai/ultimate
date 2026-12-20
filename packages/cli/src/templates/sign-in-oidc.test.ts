// `x g sign-in --oidc`'s files against @ultimat3/auth's own path: the generated tests pin the start
// leg as a literal, so a literal that drifts from `oauthStartPath` ships a scaffold whose first gate
// is red (`/auth/oauth/<id>` after the routes moved to `/auth/sso/<id>`, breaking change #52).

import { describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory primitive and no recursive delete.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { OAUTH_BASE_PATH, OAUTH_CALLBACK_ROUTE_PATH, oauthStartPath } from '@ultimat3/auth';
import { exec } from '../exec';
import { workspaceRoot } from '../scaffold-typecheck-fixture';
import { oidcSignInFiles } from './sign-in-oidc';

const files = new Map(
  oidcSignInFiles('corp-sso', { locales: ['en'] }).map((file) => [
    file.path,
    String(file.contents),
  ]),
);
const ofName = (suffix: string): string =>
  [...files.entries()].find(([path]) => path.endsWith(suffix))?.[1] ?? '';

describe('unit · x g sign-in --oidc spells the start leg as @ultimat3/auth does', () => {
  test('the generated oidc test pins the path oauthStartPath answers', () => {
    expect(ofName('/oidc.test.ts')).toContain(`toBe('${oauthStartPath('corp-sso')}')`);
  });

  test('the generated page test looks for a link to that path', () => {
    expect(ofName('/sign-in/page.test.ts')).toContain(`href="${oauthStartPath('corp-sso')}"`);
  });

  test('no generated file names a path outside the auth base', () => {
    for (const [path, contents] of files) {
      for (const found of contents.match(/\/auth\/[a-z]+\/corp-sso/g) ?? []) {
        expect(`${path}: ${found}`).toBe(`${path}: ${OAUTH_BASE_PATH}/corp-sso`);
      }
    }
  });
});

describe('unit · x g sign-in --oidc is wiring over oidcLogin', () => {
  test('oidc.ts hands oidcLogin the provider, the issuer and the app`s toActor', () => {
    const oidc = ofName('/oidc.ts');
    expect(oidc).toContain("import { type OAuthGrants, oidcLogin } from '@ultimat3/auth';");
    expect(oidc).toContain('export const oidc = oidcLogin(appAuth, {');
    expect(oidc).toContain('  id: OIDC_PROVIDER,\n');
    expect(oidc).toContain("const issuer = (process.env[OIDC_ISSUER_ENV] ?? '').trim();");
    expect(oidc).toContain('  issuer,\n');
    expect(oidc).toContain('  toActor,\n');
    expect(oidc).toContain('export const toActor = (');
  });

  test('the mechanism is no longer copied: neither wiring file discovers, registers or memoises', () => {
    const copied = [
      'discoverOAuthProvider',
      'registerOAuthProvider',
      'oauthLogin(',
      'OAUTH_CALLBACK_ROUTE_PATH',
      'legs ??=',
    ];
    // The app's one `Auth` is `auth.ts`'s: oidc.ts no longer builds a second to name its provider.
    expect(ofName('/oidc.ts')).not.toContain('defineAuth');
    for (const path of ['/oidc.ts', '/sign-in-routes.ts']) {
      const contents = ofName(path);
      expect(contents).not.toBe('');
      for (const name of copied) {
        expect(`${path}: ${name} ${contents.includes(name)}`).toBe(`${path}: ${name} false`);
      }
    }
  });

  // was: "one value: handed to oauthLogin as callbackPath, mounted by the routes"
  test('one value: the routes mount the legs oidcLogin returned, path and meta included', () => {
    const oidc = ofName('/oidc.ts');
    expect(oidc).toContain('export const OIDC_START_PATH = oidc.start.path;');
    expect(oidc).toContain('export const OIDC_CALLBACK_PATH = oidc.callback.path;');
    const routes = ofName('/sign-in-routes.ts');
    expect(routes).toContain("import { devIdp, oidc } from './oidc';");
    expect(routes).toContain('  mount(oidc.start),\n  mount(oidc.callback),\n');
    expect(routes).toContain('path: leg.path,');
    expect(routes).toContain('meta: leg.meta,');
    expect(ofName('/sign-in-routes.test.ts')).toContain("['GET', OIDC_CALLBACK_PATH, 'public'],");
  });

  test('by default the generated app mounts exactly the framework`s callback path', () => {
    // oidc.ts names no `redirectPath`, so `oidcLogin` mounts auth's own pattern, unchanged.
    expect(OAUTH_CALLBACK_ROUTE_PATH).toBe(`${OAUTH_BASE_PATH}/:provider/callback`);
    expect(ofName('/oidc.ts')).not.toContain('redirectPath');
    for (const [path, contents] of files) {
      expect(`${path}: ${contents.includes('/callback')}`).toBe(`${path}: false`);
    }
  });

  test('no generated file but oidc.ts names the callback constant: a second mount cannot drift', () => {
    // The constant is `oidc.callback.path` now: the routes mount the leg, never a path of their own.
    const naming = [...files.entries()]
      .filter(([, contents]) => contents.includes('oidc.callback.path'))
      .map(([path]) => path.split('/').at(-1));
    expect(naming).toEqual(['oidc.ts']);
  });

  // 61: the routes import the dev issuer's this-machine gate, which lives in its own file.
  test('the wiring is under 61 generated lines, oidc.ts and its routes together', () => {
    const lines = `${ofName('/oidc.ts')}${ofName('/sign-in-routes.ts')}`.trimEnd().split('\n');
    expect(lines.length).toBeLessThan(61);
    expect(lines.length).toBeGreaterThan(20);
  });
});

describe('unit · x g sign-in --oidc signs in on a fresh clone, and guards a deploy', () => {
  test('with no issuer set, development and test get the in-process issuer — nowhere else', () => {
    const oidc = ofName('/oidc.ts');
    expect(oidc).toContain("issuer === '' && isLocal({ fallback: 'production' })");
    // Off its own subpath, and only inside the local branch: a production role never evaluates it.
    expect(oidc).toContain(
      "? (await import('@ultimat3/auth/oidc-dev')).oidcDevIdp({ origin: DEV_ORIGIN })",
    );
    expect(oidc).not.toMatch(/^import .* from '@ultimat3\/auth\/oidc-dev';$/m);
    // Spread last-but-one: the dev issuer's own client, transport, origin and handshake secret.
    expect(oidc).toContain('  ...devIdp?.loginOptions,\n');
    // Mounted behind the this-machine gate, never bare: it consents for whoever asks.
    const routes = ofName('/sign-in-routes.ts');
    expect(routes).toContain(
      '...(devIdp === undefined ? [] : [thisMachineOnly(mount(devIdp.authorize))])',
    );
    expect(routes).not.toContain('[mount(devIdp.authorize)]');
    // #1783: the mount hands every leg the caller, so the package refuses a LAN caller itself.
    expect(routes).toContain(
      'handler: (request) => leg.handle(request.raw, { ip: request.ctx.ip }),',
    );
    expect(ofName('/this-machine.ts')).toContain(
      '    assertThisMachine(request);\n    return route.handler(request, ctx);',
    );
  });

  test('a blank APP_URL is unset: the dev issuer falls back to localhost, never a relative URL', () => {
    const oidc = ofName('/oidc.ts');
    // `||`, not `??`: an empty value is the one `??` keeps.
    expect(oidc).toContain('const DEV_ORIGIN = process.env.APP_URL?.trim() || `http://localhost:');
  });

  test('the dev issuer answers a localhost Host from a direct loopback caller, and no one else', async () => {
    const root = await mkdtemp(join(workspaceRoot(), 'packages/cli/node_modules/.x-this-machine-'));
    try {
      await Bun.write(join(root, 'this-machine.ts'), ofName('/this-machine.ts'));
      const { assertThisMachine } = (await import(join(root, 'this-machine.ts'))) as {
        assertThisMachine: (request: unknown) => void;
      };
      const request = (host: string, ip: string, relayed = false) => ({
        header: (name: string) => (name === 'host' ? host : null),
        url: new URL(`http://${host}/_dev/idp/authorize`),
        pathname: '/_dev/idp/authorize',
        headers: new Headers(relayed ? { 'x-forwarded-for': '203.0.113.9' } : {}),
        ctx: { ip },
      });
      const verdict = (input: ReturnType<typeof request>): string => {
        try {
          assertThisMachine(input);
          return 'allowed';
        } catch (error) {
          return (error as { code?: string }).code ?? 'thrown';
        }
      };
      expect(verdict(request('localhost:3000', '127.0.0.1'))).toBe('allowed');
      expect(verdict(request('[::1]:3000', '::1'))).toBe('allowed');
      // `x dev --host`: a LAN device on the bound address.
      expect(verdict(request('192.168.1.20:3000', '192.168.1.7'))).toBe('X_FORBIDDEN');
      // A LAN socket naming localhost itself, and a relay speaking for the internet.
      expect(verdict(request('localhost:3000', '192.168.1.7'))).toBe('X_FORBIDDEN');
      expect(verdict(request('localhost:3000', '127.0.0.1', true))).toBe('X_FORBIDDEN');
      // A DNS-rebound name reaching this machine's loopback socket.
      expect(verdict(request('evil.example:3000', '127.0.0.1'))).toBe('X_FORBIDDEN');
      // The refusal's fix names the issuer's own origin: PORT, never a hardcoded 3000.
      const saved = { PORT: process.env['PORT'], APP_URL: process.env['APP_URL'] };
      process.env['PORT'] = '4000';
      delete process.env['APP_URL'];
      try {
        assertThisMachine(request('evil.example:4000', '127.0.0.1'));
        expect.unreachable('a rebound name was allowed');
      } catch (error) {
        expect((error as { fix?: string }).fix).toContain('http://localhost:4000/auth/sign-in');
      } finally {
        for (const [key, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('the boot guard judges the env it is handed, never the one oidc.ts read at import', async () => {
    const guard = ofName('/sign-in-guard.ts');
    // The issuer is one of the keys, so the handed env already answers for it.
    expect(guard).toContain("'CORP_SSO_ISSUER'");
    expect(guard).not.toContain('./oidc');
    // The generated test itself, in a process that names a deploy and sets no issuer: a guard that
    // asked `oidc.assertConfigured()` refused its own "all keys set" case there.
    const root = await mkdtemp(
      join(workspaceRoot(), 'packages/cli/node_modules/.x-sign-in-guard-'),
    );
    try {
      await Bun.write(join(root, 'sign-in-guard.ts'), guard);
      await Bun.write(join(root, 'sign-in-guard.test.ts'), ofName('/sign-in-guard.test.ts'));
      const run = await exec([process.execPath, 'test', './sign-in-guard.test.ts'], {
        cwd: root,
        env: { ULTIMATE_ENV: 'production', CORP_SSO_ISSUER: '' },
      });
      expect(`${run.stdout}\n${run.stderr}`).toMatch(/\b2 pass\b/);
      expect(run.code).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('unit · x g sign-in --oidc carries an MFA-enrolled user through', () => {
  // was: "oauthLogin is handed the mfaPath, and the page it names is generated"
  test('oidcLogin is handed the mfaPath, and the page it names is generated', () => {
    const oidc = ofName('/oidc.ts');
    expect(oidc).toContain('mfaPath: SECOND_FACTOR_PATH,');
    expect(oidc).toContain("import { SECOND_FACTOR_PATH } from './sign-in-challenge';");
    expect(ofName('/sign-in-challenge.ts')).toContain(
      "export const SECOND_FACTOR_PATH = '/auth/sign-in/second-factor';",
    );
    expect([...files.keys()]).toContain('apps/web/app/auth/sign-in/second-factor/page.tsx');
    expect(ofName('/sign-in/second-factor/page.tsx')).toContain("derivePath('confirmSession')");
  });

  test('the second leg reads and clears the cookie the callback sealed, through auth', () => {
    const challenge = ofName('/sign-in-challenge.ts');
    expect(challenge).toContain('readMfaChallenge({ headers: useRequestHeaders() })');
    expect(challenge).toContain("headers.append('set-cookie', clearMfaChallengeCookie())");
    expect(ofName('/actions/confirm-session.ts')).toContain('completeMfa(appAuth(), challenge');
    // The cookie is named by auth alone: no generated file spells it.
    for (const [path, contents] of files) {
      expect(`${path}: ${contents.includes('__Host-x_mfa')}`).toBe(`${path}: false`);
      // …and none recovers the name from a serialised line, or re-reads `meta.challenge` by hand.
      expect(`${path}: ${contents.includes(".split('=')")}`).toBe(`${path}: false`);
      expect(`${path}: ${contents.includes("meta?.['challenge']")}`).toBe(`${path}: false`);
    }
    expect(ofName('/actions/confirm-session.test.ts')).toContain('  MFA_CHALLENGE_COOKIE,\n');
  });

  test('every locale gets the second-factor copy the page renders', () => {
    expect(ofName('/en.json')).toContain('secondFactor');
  });
});
