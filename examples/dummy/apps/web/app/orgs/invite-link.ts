/**
 * Where an invite is given and taken, and the way back to it through a sign-in. It builds nothing
 * and reads no database: `runtime.ts` reaches it through `../auth/sign-in-routes.ts`.
 */

import { deleteCookie, setCookie, type UltimateRequest } from '@ultimat3/http';
import { appOrigin } from '../../shared/app-origin';
import { AFTER_SIGN_IN } from '../auth/sign-in-paths';

/** The roster: who holds a seat, who was asked, and the form that asks. */
export const INVITES_PATH = '/orgs/invites';
/** Where the mailed link lands. */
export const INVITE_ACCEPT_PATH = `${INVITES_PATH}/accept`;

/** What the mailed link carries: accepting needs both. */
export interface InviteLink {
  readonly orgId: string;
  readonly token: string;
}

const ORG_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const TOKEN = /^[\w-]{1,256}$/;

/** The pair as a link of ours carries it, or `null`: both values come from a URL or a cookie. */
const inviteLinkOf = (orgId: string | null, token: string | null): InviteLink | null =>
  orgId !== null && token !== null && ORG_ID.test(orgId) && TOKEN.test(token)
    ? { orgId, token }
    : null;

/** The link a request for the accept page names. */
export const readInviteLink = (url: string): InviteLink | null => {
  const query = new URL(url).searchParams;
  return inviteLinkOf(query.get('orgId'), query.get('token'));
};

export const inviteAcceptPath = ({ orgId, token }: InviteLink): string =>
  `${INVITE_ACCEPT_PATH}?${new URLSearchParams({ orgId, token })}`;

/** Absolute, because a mail client follows nothing else (`safeMailHref` turns a path into `#`). */
export const inviteUrl = (link: InviteLink): string =>
  new URL(inviteAcceptPath(link), appOrigin()).href;

/**
 * The invite somebody was reading when they went to sign in. Sent to the sign-in legs alone, and
 * `SameSite=None` because a SAML directory answers with a cross-site POST.
 */
const RETURN_COOKIE = 'postly_invite';
const RETURN_SCOPE = { path: '/auth/sso', sameSite: 'None' } as const;
const RETURN_SECONDS = 15 * 60;

export const rememberInvite = ({ orgId, token }: InviteLink): void =>
  setCookie(RETURN_COOKIE, `${orgId}.${token}`, { ...RETURN_SCOPE, maxAge: RETURN_SECONDS });

/**
 * A finished sign-in's answer, sent back to the invite it began on. The path is this file's and the
 * two values are checked, so nothing a caller writes picks the page: there is still no `?next=`.
 */
export const returnToInvite = (request: UltimateRequest, answer: Response): Response => {
  const [orgId = '', token = ''] = (request.cookie(RETURN_COOKIE) ?? '').split('.');
  const link = inviteLinkOf(orgId, token);
  if (link === null || answer.headers.get('location') !== AFTER_SIGN_IN) return answer;
  deleteCookie(RETURN_COOKIE, RETURN_SCOPE);
  const headers = new Headers(answer.headers);
  headers.set('location', inviteAcceptPath(link));
  return new Response(null, { status: answer.status, headers });
};
