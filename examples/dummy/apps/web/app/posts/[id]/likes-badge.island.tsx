/**
 * The post's like count in its header — the SECOND island on `/posts/{id}` showing the same record.
 *
 * It reads `posts:<id>` out of the page's one store and nothing else: no read, no channel, no
 * socket. The like control below it seeds and subscribes that record, so a click there, a like in
 * another tab, or the overlay a refused write takes back all move this number too, with no message
 * between the two islands — they hold one object, not two copies. That is plan 101's "one record,
 * many places", and `useRecord` alone is why this chunk ships none of the connection lifecycle.
 */

import type { JSX } from '@solidjs/web';
import { render } from '@solidjs/web';
import { type CatalogSubset, subsetTranslator } from '@ultimat3/i18n/subset';
import { useRecord } from '@ultimat3/realtime';
import { mountOver } from '@ultimat3/render/client';
import { onCleanup } from 'solid-js';
import type { PostRecord } from '../channel-ref';

export interface LikesBadgeProps {
  readonly postId: string;
  /** The server's count: what shows until the record lands. */
  readonly likeCount: number;
  /** `app.post.likes` and its plural forms: the count can be one the server never rendered. */
  readonly likes: CatalogSubset;
}

function LikesBadge(props: LikesBadgeProps): JSX.Element {
  const t = subsetTranslator(props.likes);
  const post = useRecord<PostRecord>('posts', props.postId);
  onCleanup(post.release);
  const count = (): number => {
    const state = post();
    return state.status === 'ready' || state.status === 'refreshing'
      ? (state.data?.likeCount ?? props.likeCount)
      : props.likeCount;
  };
  return (
    <span data-role="likes-badge" data-like-count={count()} data-post={props.postId}>
      {t('app.post.likes', { count: count() })}
    </span>
  );
}

export function mount(el: HTMLElement, props: LikesBadgeProps): () => void {
  // Returned: the router calls it when it swaps this page out, so every effect this island
  // registered — a socket read, a page-wide hotkey — ends with the page that drew it.
  return mountOver(el, (root) => render(() => <LikesBadge {...props} />, root));
}
