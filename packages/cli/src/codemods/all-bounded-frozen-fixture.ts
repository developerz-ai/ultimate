// FROZEN at v31.63.2: `.all()` reads as that release's sources wrote them — the `repo-unbounded`
// guard's own failing case, the scaffold's and the backfill template's reads (`${feature.plural}`
// as `posts`), the guard's `// why:` exemption and a bounded page from the demo app. Test support.

/** `templates/guard-repo-unbounded-test.ts`: the read the guard refused, a returned ordered list. */
export const FROZEN_UNBOUNDED_LIST = `// the typed handle, imported from this app db package
export const mine = (orgId: string) =>
  db.posts
    .where({ orgId })
    .orderBy('id')
    .all();
`;

/** `templates/shapes/blog-slice.ts:218` and `templates/backfill.ts:184`: rows a caller walks. */
export const FROZEN_WALKED_READS = `export async function slugs(): Promise<readonly string[]> {
  const rows = await db.posts.orderBy('slug').all();
  return rows.map((row) => row.slug);
}

export const titles = (orgId: OrgId) =>
  inOrg(orgId, async () => (await db.posts.all()).map((row) => row.title));

export const visible = (orgId: OrgId) =>
  asViewer(() => db.posts.where({ orgId }).orderBy('title').all());
`;

/** The guard's `// why:` exemption, and `dummy/social-media-clone`'s `friends/repo.ts` `inbox`. */
export const FROZEN_BOUNDED_READS = `export const plans = () =>
  // why: at most the four plans the catalog seeds
  db.plans.all();

export const inbox = (userId: string): Promise<readonly Friendship[]> =>
  db.friendships.where({ addresseeId: userId }).orderBy('createdAt', 'desc').limit(PAGE).all();
`;
