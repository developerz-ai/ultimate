// `postReview`, the posts slice's query — one primitive per file, the layout `x g` writes.
//
// `t` comes from @ultimat3/query, not @ultimat3/schema: a query file imports one package.

import { orgId as toOrgId, postId as toPostId } from '@postly/domain';
import { from, query, t } from '@ultimat3/query';
import type { ReviewView } from '../entity';
import { postRead } from '../policy';
import * as repo from '../repo';

/**
 * A post's latest review — what `keepDraftReview` kept, which is the only place a queued
 * `reviewDraftLater` run's verdict lands. Not cached: a review that just landed has to be the one
 * read back, and a tag for it would be a second invalidation to keep in step with the upsert.
 */
export const postReview = query({
  input: t.object({ orgId: t.uuid, postId: t.uuid }),
  policy: postRead,
  mcp: { expose: true, description: 'Read the latest review of a post' },
  sql: ({ orgId, postId }) =>
    from<ReviewView>('post_reviews', () => repo.reviewRows(toOrgId(orgId), toPostId(postId)))
      .where({ orgId, postId })
      .orderBy('postId')
      .limit(1),
});
