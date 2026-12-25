// `movePostStatus`, the posts slice's transition (a mutator) — one primitive per file, the layout `x g` writes.
//
// `t` comes from @ultimat3/action, not @ultimat3/schema: a mutator file imports one package.

import { posts } from '@postly/db';
import { POST_STATUSES, postId as toPostId } from '@postly/domain';
import { transition } from '@ultimat3/action';
import { postSchedule } from '../policy';
import { postStatus } from '../repo';

/** The states a caller may move a post between here — every one except `published` (`publishPost`, `withdrawPost`). */
const SCHEDULABLE = POST_STATUSES.filter((status) => status !== 'published') as [
  'draft' | 'scheduled',
  ...('draft' | 'scheduled')[],
];

/**
 * Scheduling a draft, or taking it back — `transition()` over `posts.status`'s declared machine, so
 * a move is ONE compare-and-set statement: `from` rides in the UPDATE's predicate, and two editors
 * moving one post at once leave one winner and one `X_STATE_CONFLICT` naming the state it is in.
 *
 * `states` lists the two this mutator may name, a SUBSET of the machine: `published` is reached only
 * by `publishPost`, which stamps `publishedAt` in the same write, so asking for it here is
 * `X_INPUT_INVALID` before any statement. Optimistic like every mutator — the twin moves the
 * record's `status` at once — and `server-wins`, which the factory fixes: the server is the half
 * that refuses a move.
 */
export const movePostStatus = transition({
  table: () => postStatus,
  column: 'status',
  states: SCHEDULABLE,
  localTable: 'posts',
  output: posts.$view(['id', 'orgId', 'status', 'updatedAt']),
  // Loaded BEFORE the guard, as `publishPost` loads its row: `postSchedule` decides on authorship.
  row: ({ input, ctx }) => ctx.posts.authorship(toPostId(input.id)),
  policy: postSchedule,
});
