/**
 * The invite link is a credential: whoever holds it proves they read the invited inbox. Declared
 * once through `defineMemberInvite`, so hashing at rest, single use, the constant-time compare and
 * the binding to ONE org are the framework's: a link minted for one org redeems in no other.
 */

import type { IssuedVerification, MailSender } from '@ultimat3/auth';
import { defineMemberInvite } from '@ultimat3/auth';
import { send } from '@ultimat3/mail';
import { auth } from '../auth/login';
import type { MemberView } from './entity';
import { inviteUrl } from './invite-link';
import { inviteEmail } from './mail';

/** A week: long enough to survive a holiday, short enough that a stale inbox is not a door. */
export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export const memberInvite = defineMemberInvite({
  template: inviteEmail.id,
  ttlMs: INVITE_TTL_MS,
});

/**
 * Mints the member's single-use token, replacing any earlier one for that org and address, and mails
 * the invite carrying its link, in the member's locale. A re-run (the job retries) mints anew.
 */
export async function mailInvite(member: MemberView, org: string): Promise<IssuedVerification> {
  const { orgId, email, locale } = member;
  let link = '';
  const mail: MailSender = {
    async send(_template, to) {
      await send(inviteEmail, { ...member, org, link }, { to, locale });
    },
  };
  return memberInvite.invite(auth, mail, {
    orgId,
    email,
    locale,
    link: (token) => {
      link = inviteUrl({ orgId, token });
      return link;
    },
  });
}
