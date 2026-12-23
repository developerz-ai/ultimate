/**
 * The like control, in the browser: one of the two modules of `/posts/{id}` a browser downloads.
 *
 * It holds nothing of its own. The post is a RECORD in the page's one store, `posts:<id>`:
 * - `useQuery(POST_RECORD_READ, …, { poll })` seeds it — the post as its whole row, adopted from
 *   the answer — and re-reads it once a minute while the tab is shown: the channel is at-most-once,
 *   so a frame the socket missed is repaired by the next read, never left on screen;
 * - `useChannel(ORG_POSTS)` keeps it current — every committed `posts` row of the org lands there,
 *   so a like from another tab or another member moves this count with no refetch;
 * - `useMutation(LIKE_POST)` writes it — the optimistic twin into the store's overlay, the action
 *   over HTTP, the overlay taken back if the server refuses;
 * - `useRecord('posts', postId)` reads it — the same object `likes-badge.island.tsx` reads, which
 *   is the whole of "one record, many places".
 * No socket, queue, store or log is built here: `x build` prepends the bootstrap that installs the
 * page's realtime, and the document names the sync node in its `<head>`.
 *
 * Named for the control rather than for its directory: `[id]` is a route PARAMETER, so
 * `[id].island.tsx` would carry glob metacharacters and reduce to the module id `id`.
 *
 * Plain markup and no `@ultimat3/ui`: the classes come from the `.module.scss` the server shell
 * renders, so the two agree by construction.
 */

import type { JSX } from '@solidjs/web';
import { render } from '@solidjs/web';
import {
  pollEvery,
  useChannel,
  useConnection,
  useMutation,
  useOutbox,
  useQuery,
  useRecord,
} from '@ultimat3/realtime';
import { mountOver } from '@ultimat3/render/client';
import { createSignal, Show } from 'solid-js';
import { type PluralForms, pluralText } from '../../../shared/plural-text';
import { ORG_POSTS, POST_RECORD_READ, type PostRecord } from '../channel-ref';
import { LIKE_POST } from '../like-mutation';
import styles from '../ui/like-button.module.scss';

/** Already translated, on the server: an island's props cross as JSON, so `t()` cannot travel. */
export interface LikeLabels {
  readonly like: string;
  /** Every plural form of `app.post.likes` — the count can be one no string was rendered for. */
  readonly likes: PluralForms;
  readonly queued: string;
  /** The server refused the like — a session that ended in another tab — and took it back. */
  readonly refused?: string;
  /**
   * The sync node's "a new build is live", read off the socket this island already holds. The
   * layout's banner hears the service worker; this is the socket's half, where no extra byte buys it.
   */
  readonly update: string;
  readonly reload: string;
}

export interface LikeIslandProps {
  readonly postId: string;
  /** `postLike` decides on the org, so it rides in the mutator's input and not on the session. */
  readonly orgId: string;
  /** The server's count: what shows until the record lands — never a second source after it. */
  readonly likeCount: number;
  readonly labels: LikeLabels;
}

/** The safety read's period: long enough that the channel, not the poll, is what moves the count. */
const SAFETY_READ_MS = 60_000;

function Like(props: LikeIslandProps): JSX.Element {
  // Called for its effect, the poll that seeds the record — the value is read through `useRecord`.
  // Every hook here releases itself with the component (`RealtimeInstall.cleanup`).
  useQuery<PostRecord>(
    { name: POST_RECORD_READ, entity: 'posts' },
    { orgId: props.orgId, postId: props.postId },
    { poll: pollEvery(SAFETY_READ_MS) },
  );
  const channel = useChannel(ORG_POSTS, { orgId: props.orgId });
  const post = useRecord<PostRecord>('posts', props.postId);
  const like = useMutation(LIKE_POST);
  const outbox = useOutbox();
  const connection = useConnection();
  const [refused, setRefused] = createSignal(false);

  const count = (): number => {
    const state = post();
    return state.status === 'ready' || state.status === 'refreshing'
      ? (state.data?.likeCount ?? props.likeCount)
      : props.likeCount;
  };

  return (
    // `data-channel` is the org channel's state — `live` once its first catch-up read has landed.
    // A test that counts requests waits on it: before then, the fresh seat's one re-read is still
    // owed, and would be counted against whatever the test did next.
    <div class={styles.row} data-channel={channel()}>
      <button
        class={styles.button}
        type="button"
        data-like-button={props.postId}
        onClick={() => {
          // A refusal has already taken its overlay back. A count that did not move says nothing by
          // itself — the person pressed, and nothing happened — so the line below says it.
          void like({ postId: props.postId, orgId: props.orgId }).then(
            () => setRefused(false),
            () => setRefused(true),
          );
        }}
      >
        {props.labels.like}
      </button>

      {/* The record's count: the twin's optimistic +1, the server's answer, another tab's like —
          whichever moved the record last. Phrased by the catalog's own forms (`plural-text.ts`). */}
      <span
        class={styles.count}
        data-role="count"
        data-like-count={count()}
        data-post={props.postId}
      >
        {pluralText(props.labels.likes, count())}
      </span>

      <Show when={connection.updateAvailable !== null}>
        <span role="status" data-role="update-available">
          {props.labels.update}{' '}
          <button type="button" onClick={() => location.reload()}>
            {props.labels.reload}
          </button>
        </span>
      </Show>
      <Show when={refused() && props.labels.refused}>
        {(refusal) => (
          <span role="alert" data-role="refused">
            {refusal()}
          </span>
        )}
      </Show>
      {/* Queued in the page's outbox while the network is gone: information, not an error. */}
      <Show when={outbox.size > 0}>
        <span class={styles.queued} data-role="queued">
          {props.labels.queued}
        </span>
      </Show>
    </div>
  );
}

/**
 * The one export the hydration runtime calls. `mountOver` clears the shell — Solid's `render`
 * APPENDS when the container already has children — and puts it back if the render throws.
 */
export function mount(el: HTMLElement, props: LikeIslandProps): () => void {
  // Returned: the router calls it when it swaps this page out, so every effect this island
  // registered — a socket read, a page-wide hotkey — ends with the page that drew it.
  return mountOver(el, (root) => render(() => <Like {...props} />, root));
}
