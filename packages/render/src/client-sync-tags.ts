/**
 * The page's sync target as `<head>` tags, read by `@ultimat3/realtime`'s tab-side socket host:
 * where the one socket dials, which build the page was rendered by, and which worker script hosts
 * the socket. Principal-free, so a shareable document may carry them — unlike the scope tag.
 */

import {
  CLIENT_BUILD_META,
  CLIENT_OUTBOX_MAX_META,
  CLIENT_OUTBOX_SRC_ATTRIBUTE,
  CLIENT_SYNC_META,
  CLIENT_SYNC_WORKER_META,
} from '@ultimat3/core';
import type { HeadTag } from './head';

export interface ClientSyncHead {
  readonly syncUrl: string;
  readonly buildId: string;
  readonly workerUrl?: string | undefined;
  /** `/_x/assets/page-boot/<hash>.js` — realtime's page boot, when the app has realtime. */
  readonly bootUrl?: string | undefined;
  /** The same boot without the outbox, for an app no island of which reads one. */
  readonly readerBootUrl?: string | undefined;
  /** `realtime.maxQueued`: the page outbox's ceiling, which the boot builds it with. */
  readonly outboxMaxQueued?: number | undefined;
}

export function clientSyncTags(head: ClientSyncHead): readonly HeadTag[] {
  return [
    meta(CLIENT_SYNC_META, head.syncUrl),
    meta(CLIENT_BUILD_META, head.buildId),
    ...(head.workerUrl === undefined ? [] : [meta(CLIENT_SYNC_WORKER_META, head.workerUrl)]),
    ...(head.outboxMaxQueued === undefined
      ? []
      : [meta(CLIENT_OUTBOX_MAX_META, String(head.outboxMaxQueued))]),
  ];
}

const meta = (name: string, content: string): HeadTag => ({
  kind: 'meta',
  key: `meta:${name}`,
  attrs: { name, content },
});

/**
 * The page boot as one deferred classic script: it runs before every island module that follows it
 * in the document, and ONCE per page — the disk restore and the outbox are the page's job, never
 * each island's. Rendered only where there is a principal to restore for (`dev-render.ts`).
 *
 * `queues` is whether any island of the app can queue a write. With none the document names the
 * reader's boot, and on it where the full one is, for a write an earlier build left on the disk.
 */
export function clientBootTags(head: ClientSyncHead, queues = true): readonly HeadTag[] {
  if (head.bootUrl === undefined) return [];
  const src =
    queues || head.readerBootUrl === undefined
      ? { src: head.bootUrl }
      : { src: head.readerBootUrl, [CLIENT_OUTBOX_SRC_ATTRIBUTE]: head.bootUrl };
  return [{ kind: 'script', key: 'script:ultimate-boot', attrs: { ...src, defer: true } }];
}
