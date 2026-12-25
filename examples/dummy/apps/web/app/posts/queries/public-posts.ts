// `publicPosts`, the posts slice's query — one primitive per file, the layout `x g` writes.
//
// `t` comes from @ultimat3/query, not @ultimat3/schema: a query file imports one package.

import { tag } from '@postly/db';
import { publicPostRead } from '@postly/web/shared/policies';
import { from, query, t } from '@ultimat3/query';
import type { PostSummary } from '../entity';
import * as repo from '../repo';

/**
 * The public blog index. A `PostSummary`, not a slug: the index renders the same `<PostCard>` the
 * org feed does, and a card needs a title, an excerpt and a byline. `publicPostSlugs` is
 * another read — the prerender enumeration — because a URL list and a page of cards are two reads
 * with two cache lifetimes, not one read used twice.
 */
export const publicPosts = query({
  input: t.object({ limit: t.number.int().min(1).max(50).default(20) }),
  policy: publicPostRead,
  cache: { tags: [tag.blog], ttlMs: 3_600_000 },
  mcp: { expose: true, description: 'List the published posts on the public blog' },
  sql: ({ limit }) =>
    from<PostSummary>('posts', () => repo.publishedPage(limit))
      .where({ status: 'published' })
      .orderBy('publishedAt', 'desc')
      .orderBy('id')
      .limit(limit),
});
