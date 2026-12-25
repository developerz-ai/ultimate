// `postBySlug`, the posts slice's query — one primitive per file, the layout `x g` writes.
//
// `t` comes from @ultimat3/query, not @ultimat3/schema: a query file imports one package.

import { tag } from '@postly/db';
import { orgId as toOrgId } from '@postly/domain';
import { from, query, t } from '@ultimat3/query';
import type { PostView } from '../entity';
import { feedRead } from '../policy';
import * as repo from '../repo';

/** The signed-in read of a published post by slug — same row, tenant-scoped, different policy. */
export const postBySlug = query({
  input: t.object({ orgId: t.uuid, slug: t.string }),
  policy: feedRead,
  // One post or 404. The 404 is held for 5 s, not the row's 5 min: a slug asked for just before its
  // post lands — a link shared the moment it is published — is "absent" for seconds, never minutes.
  single: true,
  cache: { tags: [tag.post], ttlMs: 300_000, negativeTtlMs: 5_000 },
  mcp: { expose: true, description: 'Read one published post by slug' },
  sql: ({ orgId, slug }) =>
    from<PostView>('posts', () => repo.publishedBySlugInOrg(toOrgId(orgId), slug))
      .where({ orgId, slug, status: 'published' })
      .orderBy('publishedAt', 'desc')
      .orderBy('id')
      .limit(1),
});
