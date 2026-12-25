// `postRecord`, the posts slice's query — one primitive per file, the layout `x g` writes.
//
// `t` comes from @ultimat3/query, not @ultimat3/schema: a query file imports one package.

import { memberOf, NotAMember } from '@postly/core';
import { type Post, posts } from '@postly/db';
import { type MemberId, orgId as toOrgId, postId as toPostId } from '@postly/domain';
import { from, query, t } from '@ultimat3/query';
import { postRead } from '../policy';
import * as repo from '../repo';

/**
 * The member reading, for a read whose answer is theirs alone. `postRead` has already required a
 * membership, so `null` is broken wiring — refused the way `ctx.posts` refuses it, never read as
 * "likes nothing".
 */
const readerOf = (actor: Parameters<typeof memberOf>[0]): MemberId => {
  const member = memberOf(actor);
  if (member === null) throw new NotAMember(actor?.id ?? '');
  return member.memberId;
};

/**
 * One post as its whole ROW, the record `useRecord('posts', id)` reads — how the like islands on
 * `/posts/{id}` seed the store before a channel frame has anything to say about it. The row carries
 * the reader's own `likedByMe` beside its columns (`repo.recordById`): the like twin reads it, and
 * without it a member's repeat like painted +1 and dropped back. `from<Post>` and not the wider
 * row: `rows:` is the entity's schema, and the flag is not one of its columns.
 */
export const postRecord = query({
  input: t.object({ orgId: t.uuid, postId: t.uuid }),
  policy: postRead,
  rows: posts.$schema,
  // The like island re-reads this on every load of `/posts/{id}` and once a minute after: an
  // unchanged post is a bodiless 304 off the browser's own cache, so `useQuery` needs no code.
  etag: true,
  sql: ({ orgId, postId }, ctx) =>
    from<Post>('posts', () =>
      repo.recordById(toOrgId(orgId), toPostId(postId), readerOf(ctx.actor)),
    )
      .where({ orgId, id: postId })
      .orderBy('id')
      .limit(1),
});
