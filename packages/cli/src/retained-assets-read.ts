// The read half of `assets.retain`: an asset route that missed asks the retained disk, and the disk
// answers only a URL a retained build's manifest names — the manifest is the one gate, so no route
// restates a URL shape. Composed over the web boot's routes by `serve-web.ts`; `x dev` never is.

import type { Clock } from '@ultimat3/core';
import {
  failureFields,
  finiteCount,
  outageLog,
  renderThrowable,
  systemClock,
} from '@ultimat3/core';
import type { Route, UltimateRequest } from '@ultimat3/http';
import { objectResponse } from '@ultimat3/http';
import type { StorageObject } from '@ultimat3/storage';
import type { ManifestCache, RetainedScope } from './retained-assets-layout';
import { readManifests, retainedFileKey } from './retained-assets-layout';

/**
 * How often an unnamed URL may make the reader list the manifests again. A new build's pods
 * publish after this one booted, and its URLs must become readable here (a new document reaching
 * an old pod); a URL nobody ever published must not cost a listing per request.
 *
 * Shorter than a new pod takes from its publish to its first request: it publishes, binds, and is
 * probed ready before a balancer sends it anyone. So a page from a new build asks this pod for a
 * file only after a listing older than the publish has run out. At 5 s it had not, and the page
 * drew unstyled. A refresh is one listing: a manifest already read is not read again.
 */
export const RETAINED_REFRESH_MS = 1_000;
/** After a listing that failed, the soonest another is asked for: a disk away is asked once a second. */
const RETRY_MS = 1_000;
/**
 * The longest a URL no known build names may hold its request while the manifests are listed again.
 * The listing goes on without it and its answer is the next request's. Under `slowRequestMs`, so a
 * scanner's guesses are neither slow requests nor lines saying so.
 */
export const RETAINED_MISS_WAIT_MS = 500;
/**
 * The same bound while NOTHING has been read yet. Longer, because a 404 then is a guess: the file
 * may well be retained, and the boot's own listing (`prime`) is usually already answering.
 */
export const RETAINED_FIRST_WAIT_MS = 5_000;

/** What `serve-web.ts` hands the routes: the retained answer for a request, or none. */
export interface RetainedAssets {
  read(request: UltimateRequest): Promise<Response | undefined>;
  /** Read the manifests now, so a cold pod's first request finds them read. Never rejects. */
  prime(): Promise<void>;
}

export interface RetainedAssetsOptions extends RetainedScope {
  readonly clock?: Clock | undefined;
  readonly refreshMs?: number | undefined;
  /** Defaults to `RETAINED_MISS_WAIT_MS`. */
  readonly missWaitMs?: number | undefined;
}

/** Resolves when `work` does, or after `ms`, whichever is first; the loser is left to finish. */
async function atMost(work: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  await Promise.race([work, bound]).finally(() => clearTimeout(timer));
}

/** A body whose first chunk has arrived, or a throw: what was swept since `stat` is a miss. */
async function startedBody(
  body: ReadableStream<Uint8Array>,
): Promise<{ readonly stream: ReadableStream<Uint8Array>; readonly cancel: () => void }> {
  const reader = body.getReader();
  const first = await reader.read();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (first.done) controller.close();
      else controller.enqueue(first.value);
    },
    async pull(controller) {
      const next = await reader.read();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    cancel: (reason) => reader.cancel(reason),
  });
  return { stream, cancel: () => void reader.cancel().catch(() => undefined) };
}

export function retainedAssets(options: RetainedAssetsOptions): RetainedAssets {
  const clock = options.clock ?? systemClock;
  const refreshMs = finiteCount(
    'retainedAssets',
    'refreshMs',
    options.refreshMs ?? RETAINED_REFRESH_MS,
  );
  const missWaitMs = finiteCount(
    'retainedAssets',
    'missWaitMs',
    options.missWaitMs ?? RETAINED_MISS_WAIT_MS,
    1,
  );
  const seen: ManifestCache = new Map();
  const outage = outageLog({ event: 'assets.retain_list_failed', level: 'warn' });
  const unread = outageLog({ event: 'assets.retain_read_failed', level: 'warn' });
  /** `undefined` until a listing has answered: unknown, which is not "nothing is retained". */
  let named: ReadonlySet<string> | undefined;
  let nextAt = Number.NEGATIVE_INFINITY;
  let refreshing: Promise<void> | undefined;

  /**
   * One listing at a time, whoever asks. Never rejects: a failure is said here, once. `holdMs` is
   * how long its answer stands for a URL it does not name.
   */
  const refresh = (holdMs = refreshMs): Promise<void> => {
    refreshing ??= (async () => {
      const startedAt = clock.now().getTime();
      try {
        const manifests = await readManifests(options, seen);
        // A manifest that does not parse leaves the last good set: never serve on a guess.
        if (manifests !== undefined) {
          named = new Set(manifests.flatMap(({ manifest }) => manifest.urls));
        }
        nextAt = startedAt + holdMs;
        outage.recovered();
      } catch (error) {
        nextAt = clock.now().getTime() + Math.min(RETRY_MS, refreshMs);
        outage.failed(failureFields(error));
      }
    })().finally(() => {
      refreshing = undefined;
    });
    return refreshing;
  };

  const isNamed = async (pathname: string): Promise<boolean> => {
    if (named?.has(pathname) === true) return true;
    // `nextAt` moves only once a listing has ANSWERED, so a request beside one in flight joins it:
    // moved when it was asked for, five of six chunks wanted at once on a cold pod were 404s.
    if (clock.now().getTime() < nextAt) return false;
    await atMost(refresh(), named === undefined ? RETAINED_FIRST_WAIT_MS : missWaitMs);
    return named?.has(pathname) === true;
  };

  return {
    // It answers what the disk held at boot and says nothing of a build published since: no hold, so
    // the first URL it does not name lists again.
    prime: () => refresh(0),
    async read(request: UltimateRequest): Promise<Response | undefined> {
      const { pathname } = request;
      try {
        if (!(await isNamed(pathname))) return undefined;
        const key = retainedFileKey(options.prefix, pathname);
        const object: StorageObject | undefined = await options.disk.stat(key);
        if (object === undefined) return undefined;
        const body = await startedBody(await options.disk.stream(key));
        let sent = false;
        const response = await objectResponse(
          request,
          {
            object,
            open: (range) => {
              if (range === undefined) {
                sent = true;
                return body.stream;
              }
              return options.disk.streamRange(key, [range.start, range.end]);
            },
          },
          // `{}`, not the stored-object sandbox: these are the app's own scripts and stylesheets,
          // and an `attachment` disposition would make a browser refuse to run them.
          { cache: { mode: 'immutable' }, headers: {} },
        );
        if (!sent) body.cancel();
        unread.recovered();
        return response;
      } catch (error) {
        // A disk that cannot answer is a miss: the route's own 404 is still true for this process.
        // On failures 1, 2, 4, 8, …: a disk that is away fails every chunk of every open tab.
        unread.failed({ pathname, cause: renderThrowable(error) });
        return undefined;
      }
    },
  };
}

/**
 * Every `GET` route tagged `assets` asks `retained` when it would answer 404. Over the composed
 * table rather than inside each factory, so the routes `x dev` mounts are byte-for-byte the
 * container's and no factory gains a second way to answer.
 */
export function withRetainedAssets(
  routes: readonly Route[],
  retained: RetainedAssets | undefined,
): readonly Route[] {
  if (retained === undefined) return routes;
  return routes.map((route) =>
    route.method !== 'GET' || !(route.meta?.tags ?? []).includes('assets')
      ? route
      : {
          ...route,
          handler: async (request, ctx) => {
            const answer = await route.handler(request, ctx);
            if (answer.status !== 404) return answer;
            return (await retained.read(request)) ?? answer;
          },
        },
  );
}
