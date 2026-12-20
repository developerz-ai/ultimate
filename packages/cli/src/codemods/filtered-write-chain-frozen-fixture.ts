// FROZEN at v31.63.2: the `updateWhere`/`deleteWhere` calls the tracked apps held before major 32,
// cut from the files named on each — the filtered-write-chain codemod's input. Test support, never
// rendered from today's sources.

/** `dummy/social-media-clone/apps/web/app/friends/repo.ts`, its import and `removeBlock`. */
export const FROZEN_FRIENDS_REPO = `import { type Block, db, type Friendship, type User } from '@social-media-clone/db';

/**
 * Lift a block. \`deleteWhere\` is the only way to remove a composite-key row — \`Table.delete(id)\`
 * cannot name one — and it answers with a count rather than throwing, so "there was no block"
 * reaches the service as \`0\` and not as an error about a row nobody asked to exist.
 */
export const removeBlock = (blockerId: string, blockedId: string): Promise<number> =>
  db.blocks.deleteWhere({ blockerId, blockedId });
`;

/** `examples/dummy/apps/web/app/posts/repo.ts`, `deleteLike`. */
export const FROZEN_POSTS_REPO = `/** \`deleteWhere\`, because \`likes\` has a composite key and one id cannot name the row. */
export const deleteLike = async (
  orgId: OrgId,
  postId: PostId,
  memberId: MemberId,
): Promise<{ deleted: boolean }> => ({
  deleted: (await db.likes.deleteWhere({ orgId, postId, memberId })) > 0,
});
`;

/** `examples/dummy/apps/web/app/posts/repo.test.ts`: a call Biome had already broken over lines. */
export const FROZEN_POSTS_REPO_TEST = `    await db.comments.updateWhere(
      { orgId: at.orgId, postId: id, body: String(body) },
      { createdAt: new Date(\`2026-04-\${String(day)}T00:00:00Z\`) },
    );
`;

/** `dummy/social-media-clone/packages/db/src/postgres.test.ts`: a filter held in a variable. */
export const FROZEN_POSTGRES_TEST = `  const key = { conversationId: conversation.id, userId: member.id };
  await db.participants.updateWhere(key, { lastReadAt: new Date('2026-08-11T12:00:00Z') });
`;
