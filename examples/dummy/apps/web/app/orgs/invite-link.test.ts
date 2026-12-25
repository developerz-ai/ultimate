// The link an invite carries, and the way back to it through a sign-in: a fixed page with two
// checked values, never a path somebody else wrote.
import { defineHttpConfig, httpServer, type UltimateRequest } from '@ultimat3/http';
import { expect, unitTest } from '@ultimat3/testing';
import { AFTER_SIGN_IN } from '../auth/sign-in-paths';
import {
  INVITE_ACCEPT_PATH,
  inviteAcceptPath,
  inviteUrl,
  readInviteLink,
  rememberInvite,
  returnToInvite,
} from './invite-link';

const LINK = { orgId: '00000000-0000-4000-8000-00000000d001', token: 'dG9rZW4_-x' };
const ORIGIN = 'https://postly.test';

unitTest('a mailed link is read back as the two values it carries', () => {
  expect(inviteUrl(LINK)).toStartWith('http://localhost:3000/orgs/invites/accept?');
  expect(readInviteLink(inviteUrl(LINK))).toEqual(LINK);
});

unitTest('a link with either half missing or not ours is no link', () => {
  for (const query of [
    '',
    `?orgId=${LINK.orgId}`,
    `?token=${LINK.token}`,
    `?orgId=acme&token=${LINK.token}`,
    `?orgId=${LINK.orgId}&token=${encodeURIComponent('//evil.example')}`,
  ]) {
    expect(readInviteLink(`${ORIGIN}${INVITE_ACCEPT_PATH}${query}`)).toBeNull();
  }
});

/** The accept page keeping the link, and a sign-in leg answering what `answer` says. */
const server = httpServer({
  routes: [
    {
      method: 'GET',
      path: '/keep',
      meta: { name: 'keep', auth: 'public' },
      handler: () => {
        rememberInvite(LINK);
        return new Response(null);
      },
    },
    {
      method: 'GET',
      path: '/auth/sso/callback',
      meta: { name: 'callback', auth: 'public' },
      handler: (request: UltimateRequest) =>
        returnToInvite(
          request,
          new Response(null, {
            status: 303,
            headers: {
              location: new URL(request.raw.url).searchParams.get('to') ?? AFTER_SIGN_IN,
              'set-cookie': 'session=new',
            },
          }),
        ),
    },
  ],
  config: defineHttpConfig({ rateLimit: { scope: 'process' } }),
});
const get = (path: string, cookie = '') =>
  server.fetch(new Request(`${ORIGIN}${path}`, { headers: { cookie } }));

unitTest('a finished sign-in goes back to the invite it began on, once', async () => {
  const [kept = ''] = (await get('/keep')).headers.getSetCookie();
  // Sent to the sign-in legs alone, and by a SAML directory's cross-site POST too.
  expect(kept).toContain('Path=/auth/sso');
  expect(kept).toContain('HttpOnly');
  expect(kept).toContain('SameSite=None');

  const landed = await get('/auth/sso/callback', kept.split(';')[0]);
  expect(landed.status).toBe(303);
  expect(landed.headers.get('location')).toBe(inviteAcceptPath(LINK));
  const cookies = landed.headers.getSetCookie();
  expect(cookies).toContain('session=new');
  expect(cookies.find((line) => line.startsWith('postly_invite='))).toContain('Max-Age=0');
});

unitTest('no cookie, a forged one, or an answer that is not a sign-in moves nothing', async () => {
  const forged = [
    '',
    'postly_invite=//evil.example',
    `postly_invite=${LINK.orgId}.//evil.example`,
    `postly_invite=${LINK.orgId}`,
  ];
  for (const cookie of forged) {
    expect((await get('/auth/sso/callback', cookie)).headers.get('location')).toBe(AFTER_SIGN_IN);
  }
  const second = await get(
    '/auth/sso/callback?to=/auth/mfa',
    `postly_invite=${LINK.orgId}.${LINK.token}`,
  );
  expect(second.headers.get('location')).toBe('/auth/mfa');
});
