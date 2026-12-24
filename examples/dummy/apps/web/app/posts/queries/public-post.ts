// `publicPost`, the posts slice's query — one primitive per file, the layout `x g` writes.
//
// `t` comes from @ultimat3/query, not @ultimat3/schema: a query file imports one package.

import { tag } from '@postly/db';
import { publicPostRead } from '@postly/web/shared/policies';
import { from, query, t } from '@ultimat3/query';
import type { PostView } from '../entity';
import * as repo from '../repo';

/**
 * The public blog's reads. Anonymous by policy — `publicPostRead` is written down in
 * `shared/policies.ts` rather than being the absence of a rule. "Published only" is the `where`
 * below, not the policy: a policy owns the yes/no, a query owns the rows. `site/` reaches these
 * through the typed client, never by importing this file.
 */
export const publicPost = query({
  input: t.object({ slug: t.string }),
  policy: publicPostRead,
  cache: { tags: [tag.blog], ttlMs: 3_600_000 },
  mcp: { expose: true, description: 'Read one published post from the public blog' },
  sql: ({ slug }) =>
    from<PostView>('posts', () => repo.publishedBySlug(slug))
      .where({ slug, status: 'published' })
      .orderBy('publishedAt', 'desc')
      .orderBy('id')
      .limit(1),
});
