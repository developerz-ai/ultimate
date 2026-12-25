/**
 * unit — the development sign-in as `runtime.ts` SERVES it: `oidcLogin` against `oidcDevIdp()`
 * through a real `httpServer`, every leg real (discovery, an ES256 id token, PKCE, the sealed
 * handshake), the persona cookie choosing who consents, and the session read back by Postly's own
 * authenticator as that member. Outside development and test nothing of it is mounted.
 */

import { db, driver } from '@postly/db';
import { memoryAuthAdapter } from '@ultimat3/auth';
import { actorFact, ctxOf, runWithContext } from '@ultimat3/core';
import { seedId } from '@ultimat3/entity';
import { defineHttpConfig, httpServer } from '@ultimat3/http';
import { afterEach, beforeEach, describe, expect, test } from '@ultimat3/testing';
import { sessionAuthenticator } from './authenticator';
import { DEV_PERSONAS, seatMember } from './dev-sign-in';
import { postlyAuth } from './login';
import { AFTER_SIGN_IN } from './sign-in-paths';
import { DEV_IDP_AUTHORIZE_PATH, signInRoutes } from './sign-in-routes';

const ORIGIN = 'http://localhost:3000';
const ORG = '00000000-0000-4000-8000-00000000d0c1';
const MARA = DEV_PERSONAS['mara'];
/** The account the issuer vouches for, and the seat that names it. */
const ACCOUNT = MARA?.sub ?? '';
const MEMBER = seedId('member:mara');

// Before as well as after: the persona's subject is a SEED id, and a suite that ran earlier in this
// process may have left the seeded member behind.
beforeEach(() => {
  driver.reset?.();
});

afterEach(() => {
  driver.reset?.();
});

const serve = (env: Readonly<Record<string, string>>) => {
  const auth = postlyAuth({ adapter: memoryAuthAdapter() });
  const server = httpServer({
    routes: [...signInRoutes(env, { auth: () => Promise.resolve(auth), devOrigin: ORIGIN })],
    config: defineHttpConfig({ rateLimit: { scope: 'process' } }),
  });
  return { auth, server };
};

const cookiePair = (line: string): string => line.slice(0, line.indexOf(';'));

/** One browser hop: the request with the jar, the jar updated from what the answer set. */
async function hop(
  server: ReturnType<typeof serve>['server'],
  url: string,
  jar: Map<string, string>,
): Promise<Response> {
  const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
  const response = await server.fetch(new Request(new URL(url, ORIGIN), { headers: { cookie } }));
  for (const line of response.headers.getSetCookie()) {
    const [name, value] = cookiePair(line).split('=', 2) as [string, string];
    jar.set(name, value);
  }
  return response;
}

describe('the development sign-in', () => {
  test('signs the persona in through every OIDC leg, as the member Postly seated', async () => {
    const { auth, server } = serve({ ULTIMATE_ENV: 'test' });
    if (MARA === undefined) return expect.unreachable('DEV_PERSONAS names mara');
    await db.orgs.insert({ id: ORG, slug: 'tinta-dev', name: 'Tinta', planCode: 'team' });
    // The member row ONLY, as the seed leaves it: no `x_users` row exists before the first sign-in.
    await db.members.insert({
      id: MEMBER,
      orgId: ORG,
      userId: ACCOUNT,
      email: MARA.email,
      name: 'Mara',
    });
    expect(await auth.adapter.findUserById(ACCOUNT)).toBeNull();

    const jar = new Map([['postly_demo_member', 'mara']]);
    const started = await hop(server, '/auth/sso/dev', jar);
    expect(started.status).toBe(302);
    const authorize = new URL(started.headers.get('location') ?? '');
    expect(authorize.pathname).toBe(DEV_IDP_AUTHORIZE_PATH);

    const consented = await hop(server, authorize.toString(), jar);
    expect(consented.status).toBe(302);
    const back = new URL(consented.headers.get('location') ?? '');
    expect(back.pathname).toBe('/auth/sso/dev/callback');

    const done = await hop(server, back.toString(), jar);
    expect(done.status).toBe(303);
    expect(done.headers.get('location')).toBe(AFTER_SIGN_IN);

    const authenticate = sessionAuthenticator({ auth: () => auth, development: false });
    const actor = await runWithContext(ctxOf({}), () =>
      authenticate({ cookie: (name) => jar.get(name) ?? null, header: () => null }),
    );
    expect(ACCOUNT).toBe(seedId('user:mara'));
    expect(actor?.id).toBe(ACCOUNT);
    expect(actorFact(actor ?? undefined, 'memberId')).toBe(MEMBER);
    expect((await auth.adapter.findUserById(ACCOUNT))?.emailVerifiedAt ?? null).not.toBeNull();
    expect(actorFact(actor ?? undefined, 'org')?.id).toBe(ORG);
  });

  // Two tabs racing their first sign-in: both find no `x_users` row and both create it under the
  // seat's account id. The loser reads the winner's row back instead of failing a valid sign-in.
  test('two concurrent first sign-ins for one persona both seat the same member', async () => {
    const auth = postlyAuth({ adapter: memoryAuthAdapter() });
    if (MARA === undefined) return expect.unreachable('DEV_PERSONAS names mara');
    await db.orgs.insert({ id: ORG, slug: 'tinta-dev', name: 'Tinta', planCode: 'team' });
    await db.members.insert({
      id: MEMBER,
      orgId: ORG,
      userId: ACCOUNT,
      email: MARA.email,
      name: 'Mara',
    });
    const seat = seatMember(() => Promise.resolve(auth));
    const claims = { sub: ACCOUNT, email: MARA.email, email_verified: true };
    const both = runWithContext(ctxOf({}), () => Promise.all([seat(claims), seat(claims)]));
    expect(await both).toEqual([{}, {}]);
    // `?? null`: a missing row reads `undefined`, which `.not.toBeNull()` would pass.
    const user = await auth.adapter.findUserById(ACCOUNT);
    expect(user?.id).toBe(ACCOUNT);
    expect(user?.emailVerifiedAt ?? null).not.toBeNull();
  });

  test('a persona no member row backs signs in as an identity nobody seated, with no grants', async () => {
    const { auth, server } = serve({ ULTIMATE_ENV: 'test' });
    const jar = new Map([['postly_demo_member', 'mara']]);
    const started = await hop(server, '/auth/sso/dev', jar);
    const consented = await hop(server, started.headers.get('location') ?? '', jar);
    const done = await hop(server, consented.headers.get('location') ?? '', jar);
    expect(done.status).toBe(303);
    // No member row: nothing was provisioned under the account the seat would name.
    expect(await auth.adapter.findUserById(ACCOUNT)).toBeNull();
  });

  test('outside development and test there is no issuer and no dev provider', async () => {
    const { server } = serve({ ULTIMATE_ENV: 'production' });
    expect((await server.fetch(new Request(`${ORIGIN}${DEV_IDP_AUTHORIZE_PATH}`))).status).toBe(
      404,
    );
    // Never a redirect to any login: the provider Postly never enabled, by code.
    const start = await server.fetch(new Request(`${ORIGIN}/auth/sso/dev`));
    expect(start.status).toBe(404);
    expect(start.headers.get('location')).toBeNull();
    expect(((await start.json()) as { code?: unknown }).code).toBe('X_OAUTH_PROVIDER_UNKNOWN');
    const back = await server.fetch(new Request(`${ORIGIN}/auth/sso/dev/callback?code=c&state=s`));
    expect(back.status).toBe(404);
  });

  // `x dev --host` binds past loopback: the issuer signs in WHOEVER asks, so it answers this
  // machine alone — by the Host it was named with (a rebound name is not this machine) and by the
  // peer (a LAN socket may name `localhost` itself).
  test('the authorize leg refuses a Host or a caller that is not this machine', async () => {
    const { server } = serve({ ULTIMATE_ENV: 'test' });
    const refusals = [
      new Request(`http://192.168.1.20:3000${DEV_IDP_AUTHORIZE_PATH}`),
      new Request(`http://rebound.example${DEV_IDP_AUTHORIZE_PATH}`),
      new Request(`${ORIGIN}${DEV_IDP_AUTHORIZE_PATH}`, {
        headers: { 'x-forwarded-for': '192.168.1.20' },
      }),
    ];
    for (const request of refusals) {
      const refused = await server.fetch(request);
      expect(refused.status).toBe(403);
      expect(refused.headers.get('location')).toBeNull();
      expect(((await refused.json()) as { code?: unknown }).code).toBe('X_FORBIDDEN');
    }
    // `x dev --host` from the LAN: a socket naming `localhost` itself. The mount hands the leg the
    // caller (`request.ctx.ip`), and the package refuses it — no copy of the check lives here.
    for (const ip of ['192.168.1.20', '10.0.0.7', 'fe80::1']) {
      const refused = await server.pipeline.handle(
        new Request(`${ORIGIN}${DEV_IDP_AUTHORIZE_PATH}`),
        { role: 'web', ip },
      );
      expect([ip, refused.status, refused.headers.get('location')]).toEqual([ip, 403, null]);
    }
    const loopback = await server.pipeline.handle(
      new Request(`${ORIGIN}${DEV_IDP_AUTHORIZE_PATH}`),
      { role: 'web', ip: '127.0.0.1' },
    );
    expect(loopback.status).not.toBe(403);
    // The same leg, named as this machine, still answers (with its own refusal of a bare call).
    for (const host of [ORIGIN, 'http://127.0.0.1:3000', 'http://app.localhost:3000']) {
      const answered = await server.fetch(new Request(`${host}${DEV_IDP_AUTHORIZE_PATH}`));
      expect(answered.status).not.toBe(403);
    }
  });
});
