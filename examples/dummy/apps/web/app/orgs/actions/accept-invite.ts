// `acceptInvite`, the orgs slice's action — one primitive per file, the layout `x g` writes.
//
// The signed-in account takes the seat the link names. The link is the credential: it is spent only
// under this account's own address, so a forwarded one seats nobody, and the session is rotated,
// because membership is a privilege change.
//
// `t` comes from @ultimat3/action, not @ultimat3/schema: an action file imports one package.

import { tag } from '@postly/db';
import { orgId as toOrgId } from '@postly/domain';
import { action, t } from '@ultimat3/action';
import { verifySession } from '@ultimat3/auth';
import { isSessionRefusal } from '@ultimat3/core';
import { setCookie, useRequestCookie } from '@ultimat3/http';
import { allow } from '@ultimat3/policy';
import { auth } from '../../auth/login';
import { AFTER_SIGN_IN } from '../../auth/sign-in-paths';
import { InviteRefused, MemberElsewhere } from '../errors';
import { joinOrg } from '../seats';

export const acceptInvite = action({
  input: t.object({ orgId: t.uuid, token: t.string.min(1).max(256) }),
  output: t.object({ ok: t.boolean, next: t.string }),
  // Public by declaration: the invited person holds no permission yet. The link authorises, and the
  // handler refuses anybody not signed in before it reads it.
  policy: allow('invite-link'),
  errors: [InviteRefused.code, MemberElsewhere.code, 'X_FORBIDDEN'],
  cache: { invalidates: [tag.member, tag.org] },
  mcp: { expose: false },
  // A refused form lands on its own page, which says who is signed in and what they can do.
  native: { success: (output) => output.next },
  async handle({ input }) {
    const cookie = useRequestCookie(auth.sessions.policy.cookieName) ?? '';
    // Asked of the cookie, not the actor: the development viewer is one with no account to seat. A
    // dead one is what the second half of a double click carries, once the first rotated it.
    const session = await verifySession(auth.sessions, cookie).catch((error: unknown) => {
      throw isSessionRefusal(error) ? new InviteRefused() : error;
    });
    const joined = await joinOrg(auth, {
      orgId: toOrgId(input.orgId),
      token: input.token,
      userId: session.userId,
      session,
    });
    // After the COMMIT: a cookie for a session that was rolled back would sign the person out.
    if (joined?.cookie !== undefined) setCookie(joined.cookie);
    return { ok: true, next: AFTER_SIGN_IN };
  },
});
