// What a page needs to reach the sync node, composed ONCE for `x dev` and the container alike: the
// worker bundle and the page boot with their routes, the head a document carries (`ultimate-sync`,
// `ultimate-build`, `ultimate-sync-worker`, the boot script), and the persisted record types a
// private document names. One call from both boots, so the two cannot serve different targets.

import type { RealtimeConfig } from '@ultimat3/core';
import { persistedRecordTypes } from '@ultimat3/entity';
import type { Route } from '@ultimat3/http';
import type { ClientSyncHead } from '@ultimat3/render';
import { syncUrlFrom } from './sync-url';
import {
  buildPageBoot,
  buildReaderBoot,
  buildSyncWorker,
  type FrameworkScript,
  pageBootRoutes,
  syncWorkerRoutes,
} from './worker-bundle';

export interface PageSync {
  readonly routes: readonly Route[];
  /** The scripts those routes serve. */
  readonly scripts: readonly FrameworkScript[];
  /**
   * Those of them the app's documents name, for the service worker to precache beside the islands:
   * of the two page boots, the one for an app whose islands queue writes (`queues`) or do not.
   */
  readonly precached: (queues: boolean) => readonly FrameworkScript[];
  /**
   * `undefined` when `realtime.enabled` is false: no node is started (`role-realtime.ts`), so a
   * document naming one would hand the page runtime a target nothing serves.
   */
  readonly head: ClientSyncHead | undefined;
  /**
   * The record types the app persists, read per render off the entity registry — the app's modules
   * register their entities during boot, so a value captured here could predate them.
   */
  readonly persisted: () => readonly string[];
}

const isBuilt = (script: FrameworkScript | undefined): script is FrameworkScript =>
  script !== undefined;

/**
 * Built at boot and never on the watcher tick: the worker is framework code, not the app's, and a
 * worker that changes under tabs already running it is exactly what a byte-addressed URL exists
 * to keep from happening mid-session.
 */
export async function pageSync(
  root: string,
  env: Readonly<Record<string, string | undefined>>,
  buildId: string,
  realtime: Pick<RealtimeConfig, 'enabled' | 'maxQueued'>,
): Promise<PageSync> {
  // Off: no `ultimate-sync`, no worker, no boot script — the boot is the outbox and the disk
  // restore, which exist to feed the socket. Checked before either build, which would be wasted.
  if (!realtime.enabled) {
    return {
      routes: [],
      scripts: [],
      precached: () => [],
      head: undefined,
      persisted: persistedRecordTypes,
    };
  }
  const syncUrl = syncUrlFrom(env);
  const [worker, boot, reader] = await Promise.all([
    buildSyncWorker(root),
    buildPageBoot(root),
    buildReaderBoot(root),
  ]);
  return {
    routes: [
      ...syncWorkerRoutes(() => worker),
      ...pageBootRoutes(
        () => boot,
        () => reader,
      ),
    ],
    scripts: [worker, boot, reader].filter(isBuilt),
    precached: (queues) => [worker, queues ? boot : (reader ?? boot)].filter(isBuilt),
    head: {
      syncUrl,
      buildId,
      ...(worker === undefined ? {} : { workerUrl: worker.url }),
      ...(boot === undefined ? {} : { bootUrl: boot.url }),
      ...(reader === undefined ? {} : { readerBootUrl: reader.url }),
      // The page outbox's ceiling: the boot builds the outbox, and reads it off the document.
      ...(realtime.maxQueued === undefined ? {} : { outboxMaxQueued: realtime.maxQueued }),
    },
    persisted: persistedRecordTypes,
  };
}
