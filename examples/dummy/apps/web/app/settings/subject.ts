/**
 * One member's data, declared once: what `exportMember` hands back and what `eraseMember` does to
 * every table holding something of theirs. Every table with a key to `members` needs a line here —
 * add one without it and `x verify` is red naming it (`X_SUBJECT_TABLE_UNDECLARED`).
 *
 * Postly's rules, not the framework's: the member row is anonymized (posts and comments of others
 * hang off it), their published posts stay with the org that owns them, and what is only theirs —
 * likes, comments, reviews, the avatar — goes.
 */

import { driver, members } from '@postly/db';
import { ERASED_MEMBER_NAME, memberId as toMemberId, orgId as toOrgId } from '@postly/domain';
import { defineSubject } from '@ultimat3/jobs';
import { disk, storageSubjectTarget } from '@ultimat3/storage';
import { storedAvatars } from '../orgs/avatar';

export interface MemberSubjectInput {
  readonly orgId: string;
  readonly memberId: string;
}

/** What replaces the address: the shape `member_email_shape` accepts, on a reserved domain. */
export const ERASED_EMAIL = 'erased@postly.invalid';

export const memberSubject = defineSubject<MemberSubjectInput>(members, {
  driver,
  key: (input) => input.memberId,
  tables: {
    members: {
      anonymize: {
        email: ERASED_EMAIL,
        name: ERASED_MEMBER_NAME,
        phone: null,
        // The seat is free, and the account that held it finds no member by it.
        userId: null,
        active: false,
      },
    },
    posts: { retain: 'published work belongs to the org; its author row is anonymized' },
    comments: 'delete',
    likes: 'delete',
    post_reviews: 'delete',
  },
  targets: [
    // Every avatar the member uploaded, and every copy of one.
    storageSubjectTarget(
      () => disk(),
      async ({ row }) => {
        const [orgId, memberId] = [toOrgId(String(row['orgId'])), toMemberId(String(row['id']))];
        return (await storedAvatars(orgId, memberId)).map((entry) => entry.key);
      },
      { name: 'avatars' },
    ),
  ],
});
