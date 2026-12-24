/**
 * contract — the accept page and its form as a browser drives them: the page's own `load` decides
 * what it shows, the native form posts at `acceptInvite`, and every answer lands somewhere that
 * tells the person what happened. The seat rules are `../../seats.test.ts`'s.
 */

import { useT } from '@postly/i18n';
import { derivePath, toRoute } from '@ultimat3/action';
import { createSession } from '@ultimat3/auth';
import { type Actor, ctxOf, runWithContext } from '@ultimat3/core';
import { defineHttpConfig, httpServer } from '@ultimat3/http';
import { expect, renderRoute, test } from '@ultimat3/testing';
import { sessionAuthenticator } from '../../../auth/authenticator';
import { auth } from '../../../auth/login';
import { AFTER_SIGN_IN } from '../../../auth/sign-in-paths';
import { acceptInvite } from '../../actions/accept-invite';
import { inviteMember } from '../../actions/invite-member';
import { inviteAcceptPath } from '../../invite-link';
import { memberInvite } from '../../invite-token';
import * as page from './page';

const ORIGIN = 'https://postly.test';
const COOKIE = auth.sessions.policy.cookieName;

const authenticate = sessionAuthenticator({ auth: () => auth, development: false });
const server = httpServer({
  routes: [toRoute(acceptInvite)],
  config: defineHttpConfig({ rateLimit: { scope: 'process' } }),
  hooks: { authenticate },
});

/** An account of its own per test: the store lives for the file. */
let made = 0;
const somebody = async () => {
  made += 1;
  const id = crypto.randomUUID();
  const email = `invited${made}@postly.example`;
  await auth.adapter.createUser({
    id,
    email,
    passwordHash: null,
    orgId: null,
    roles: [],
    createdAt: new Date(),
  });
  return { id, email, cookie: (await createSession(auth.sessions, { userId: id })).token };
};

const linkFor = async (orgId: string, email: string) => {
  const mail = { send: () => Promise.resolve() };
  const { token } = await memberInvite.invite(auth, mail, { orgId, email, locale: 'en' });
  return { orgId, token };
};

type Link = Awaited<ReturnType<typeof linkFor>>;

const click = (link: Link, cookie: string): Promise<Response> =>
  server.fetch(
    new Request(`${ORIGIN}${derivePath('acceptInvite').path}`, {
      method: 'POST',
      headers: {
        accept: 'text/html',
        origin: ORIGIN,
        referer: `${ORIGIN}${inviteAcceptPath(link)}`,
        cookie: `${COOKIE}=${cookie}`,
      },
      body: new URLSearchParams({ ...link }),
    }),
  );

const sessionIn = (response: Response): string | undefined =>
  response.headers
    .getSetCookie()
    .find((line) => line.startsWith(`${COOKIE}=`))
    ?.slice(COOKIE.length + 1)
    .split(';')[0];

/** The page as `actor` reads it, over whichever link. */
const read = (path: string, actor: Actor | null, cookies = {}) =>
  renderRoute(page, { url: `${ORIGIN}${path}`, ...(actor === null ? {} : { actor }), cookies });

const actorOf = (cookie: string) =>
  runWithContext(ctxOf({}), () =>
    authenticate({ cookie: (name) => (name === COOKIE ? cookie : null), header: () => null }),
  );

test('accepting lands in the org under a new session, and a second click changes nothing', async ({
  seed,
  actorFor,
  runJobs: _queue,
}) => {
  const { owner } = await seed('dev').pick({ owner: 'member:mara' });
  const lin = await somebody();
  const { orgId } = owner;
  await inviteMember.as(actorFor(owner), { orgId, email: lin.email, role: 'author' });
  const link = await linkFor(orgId, lin.email);

  const first = await click(link, lin.cookie);
  expect(first.status).toBe(303);
  expect(first.headers.get('location')).toStartWith(AFTER_SIGN_IN);
  const joined = sessionIn(first) ?? expect.unreachable('a joined session has a new cookie');
  expect(joined).not.toBe(lin.cookie);

  // The browser's second post left with the cookie the first one ended: back on the invite, whose
  // page reads whatever session the browser now holds. Never an error page.
  const second = await click(link, lin.cookie);
  expect(second.status).toBe(303);
  expect(second.headers.get('location')).toStartWith(inviteAcceptPath(link));
  expect(sessionIn(second)).toBeUndefined();
  // And with the new one, the same form is a plain way in.
  const third = await click(link, joined);
  expect(third.headers.get('location')).toStartWith(AFTER_SIGN_IN);
});

test('a link that is not theirs brings them back to the page, which says so', async ({ seed }) => {
  const { owner } = await seed('dev').pick({ owner: 'member:mara' });
  const [lin, other] = [await somebody(), await somebody()];
  const link = await linkFor(owner.orgId, lin.email);

  const refused = await click(link, other.cookie);

  expect(refused.status).toBe(303);
  const back = refused.headers.get('location') ?? '';
  expect(back).toStartWith(inviteAcceptPath(link));
  const flash = refused.headers.getSetCookie().map((line) => {
    const pair = line.split(';')[0] ?? '';
    const at = pair.indexOf('=');
    return [pair.slice(0, at), decodeURIComponent(pair.slice(at + 1))];
  });
  const view = await read(back, await actorOf(other.cookie), Object.fromEntries(flash));
  const t = useT();
  expect(view.text).toContain(t('orgs.accept.refused', { email: other.email }));
  expect(view.text).toContain(t('common.signOut'));
});
