// `samlIdentityProvider({ honourSessionEnd: true })`: a session opened by an assertion ends when the
// IdP says its own does, by every way the sign-in can finish. Off, nothing changes (pinned beside the
// routes); on, no door may hand out a longer one.

import { describe, expect, test } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import { authenticate, defineAuth } from './auth';
import { caught } from './auth-fixture';
import { identityProviderRoutes } from './identity-provider-routes';
import { memoryAuthAdapter } from './memory-adapter';
import { totpCode, totpStep } from './mfa';
import { completeMfa } from './mfa-challenge';
import { MFA_CHALLENGE_COOKIE } from './mfa-handoff';
import { saveTotpSecret } from './mfa-secret';
import { samlIdentityProvider } from './saml-provider';
import { encodeResponse, readAuthnRequest, samlTestIdp } from './saml-test-idp';
import { ACS_URL, SAML_NOW, SP_ENTITY_ID } from './saml-test-support-fixture';
import { rotateSession } from './session';

const BASE = 'https://app.example.test';
const HOUR = 3_600_000;
const TOTP_SECRET = 'JBSWY3DPEHPK3PXP';
const inHours = (hours: number): Date => new Date(SAML_NOW.getTime() + hours * HOUR);

async function setup(honourSessionEnd: boolean | undefined) {
  const idp = await samlTestIdp();
  const clock = frozenClock(SAML_NOW);
  const adapter = memoryAuthAdapter(clock);
  const auth = defineAuth({ adapter, clock, providers: ['corp'] });
  const routes = identityProviderRoutes(auth, {
    providers: [
      samlIdentityProvider({
        id: 'corp',
        idp: idp.idp,
        spEntityId: SP_ENTITY_ID,
        trustEmail: true,
        emailDomains: ['corp.example'],
        honourSessionEnd,
      }),
    ],
    baseUrl: BASE,
    secret: 's'.repeat(40),
    mfaPath: '/sign-in/mfa',
  });
  const signIn = async (sessionNotOnOrAfter?: Date): Promise<Response> => {
    const out = await routes.start.handle(new Request(`${BASE}/auth/sso/corp`));
    const request = readAuthnRequest(out.headers.get('location') ?? '');
    const xml = await idp.responseXml({
      requestId: request.id,
      acsUrl: ACS_URL,
      audience: SP_ENTITY_ID,
      now: clock.now(),
      ...(sessionNotOnOrAfter === undefined ? {} : { sessionNotOnOrAfter }),
    });
    return await routes.acs.handle(
      new Request(`${BASE}/auth/sso/corp/callback`, {
        method: 'POST',
        headers: { cookie: (out.headers.get('set-cookie') ?? '').split(';')[0] ?? '' },
        body: new URLSearchParams({
          SAMLResponse: encodeResponse(xml),
          RelayState: request.relayState,
        }),
      }),
    );
  };
  const cookieOf = (answer: Response, name: string): string =>
    answer.headers.getSetCookie().find((line) => line.startsWith(`${name}=`)) ?? '';
  /** The one session of the one user these sign in, and the `Max-Age` of the cookie for it. */
  const opened = async (cookie: string) => {
    const user = await adapter.findUserByEmail('ada@corp.example');
    const [session, ...more] = await adapter.listSessions(user?.id ?? '');
    expect(more).toEqual([]);
    return {
      endsAt: session?.absoluteExpiresAt,
      maxAge: Number(/Max-Age=(\d+)/.exec(cookie)?.[1]),
      session: session ?? expect.unreachable('a session'),
      token: (cookie.split(';')[0] ?? '').slice('__Host-x_session='.length),
    };
  };
  return { auth, adapter, clock, signIn, cookieOf, opened };
}

describe('samlIdentityProvider({ honourSessionEnd: true })', () => {
  test('the session, its cookie and its rotation all end when the IdP says', async () => {
    const { auth, clock, signIn, cookieOf, opened } = await setup(true);
    const answer = await signIn(inHours(8));
    const { endsAt, maxAge, session, token } = await opened(cookieOf(answer, '__Host-x_session'));
    expect(endsAt).toEqual(inHours(8));
    expect(maxAge).toBe(8 * 3600);

    clock.advance(8 * HOUR - 1000);
    expect((await authenticate(auth, token)).sessionId).toBe(session.id);
    const rotated = await rotateSession(auth.sessions, session);
    expect(rotated.session.absoluteExpiresAt).toEqual(inHours(8));
    clock.advance(1000);
    expect((await caught(() => authenticate(auth, rotated.token)))?.code).toBe('X_SESSION_EXPIRED');
  });

  test('a second factor on the way does not buy a longer one', async () => {
    const { auth, adapter, clock, signIn, cookieOf, opened } = await setup(true);
    await signIn(inHours(1));
    const user = await adapter.findUserByEmail('ada@corp.example');
    const id = user?.id ?? '';
    await adapter.deleteSessionsForUser(id);
    await saveTotpSecret(auth, id, TOTP_SECRET);

    const answer = await signIn(inHours(8));
    expect(answer.headers.get('location')).toBe('/sign-in/mfa');
    const challenge = decodeURIComponent(
      (cookieOf(answer, MFA_CHALLENGE_COOKIE).split(';')[0] ?? '').split('=').slice(1).join('='),
    );
    clock.advance(60_000);
    const code = totpCode(TOTP_SECRET, totpStep(clock.now()));
    const { cookie } = await completeMfa(auth, challenge, code);
    const { endsAt, maxAge } = await opened(cookie);
    expect(endsAt).toEqual(inHours(8));
    expect(maxAge).toBe(8 * 3600 - 60);
  });

  test('a challenge opened just before the end does not outlive it', async () => {
    const { auth, adapter, clock, signIn, cookieOf } = await setup(true);
    await signIn(inHours(1));
    const id = (await adapter.findUserByEmail('ada@corp.example'))?.id ?? '';
    await saveTotpSecret(auth, id, TOTP_SECRET);
    await adapter.deleteSessionsForUser(id);
    const answer = await signIn(new Date(SAML_NOW.getTime() + 60_000));
    const line = cookieOf(answer, MFA_CHALLENGE_COOKIE).split(';')[0] ?? '';
    const challenge = decodeURIComponent(line.slice(line.indexOf('=') + 1));
    clock.advance(60_000);
    const code = totpCode(TOTP_SECRET, totpStep(clock.now()));
    const refused = await caught(() => completeMfa(auth, challenge, code));
    // The challenge itself is over: a wrong code answers the same code, with another cause.
    expect(refused?.cause).toContain('challenge');
    expect(refused?.code).toBe('X_UNAUTHENTICATED');
    expect(await adapter.listSessions(id)).toEqual([]);
  });

  test('it only ever shortens: a later end, or none, is the policy’s own ceiling', async () => {
    for (const asserted of [inHours(24 * 90), undefined]) {
      const { signIn, cookieOf, opened } = await setup(true);
      const { endsAt, maxAge } = await opened(cookieOf(await signIn(asserted), '__Host-x_session'));
      expect(endsAt).toEqual(inHours(24 * 30));
      expect(maxAge).toBe(30 * 24 * 3600);
    }
  });

  test('an IdP session already over is refused, and leaves no account behind', async () => {
    for (const asserted of [SAML_NOW, inHours(-1)]) {
      const { adapter, signIn } = await setup(true);
      const answer = await signIn(asserted);
      expect(answer.status).toBe(400);
      expect(((await answer.json()) as { code: string }).code).toBe('X_SAML_RESPONSE_INVALID');
      expect(await adapter.findUserByEmail('ada@corp.example')).toBeNull();
    }
  });

  test('left out, the asserted end changes nothing', async () => {
    for (const asserted of [inHours(8), inHours(-1)]) {
      const { signIn, cookieOf, opened } = await setup(undefined);
      const { endsAt } = await opened(cookieOf(await signIn(asserted), '__Host-x_session'));
      expect(endsAt).toEqual(inHours(24 * 30));
    }
  });
});
