// The page's framework scripts (plan 101) — the ONE sync worker and the ONE page boot — each
// built as a classic-script browser bundle, named by a hash of its bytes, served `immutable`.
//
// One route serves them in `x dev` and the container. The sync worker is
// `@ultimat3/realtime/sync-worker` (slice 11); the page boot is `@ultimat3/realtime/boot` — the
// disk restore and the outbox, once per page instead of once per island — or `boot-reader`, without
// the outbox (`island-outputs.ts`). A new deploy is a new URL, so an old tab keeps what it started with.

// why: Bun ships no path API; the entry is resolved to a file and named in the cause.

import { dirname, join } from 'node:path';
import type { Route, UltimateRequest } from '@ultimat3/http';
import { applyCacheHeaders, jsonResponse, NO_STORE, textResponse } from '@ultimat3/http';
import { contentHash } from '@ultimat3/render/server';
import { assetRouteMeta } from './asset-route-meta';
import { FrameworkScriptBuildFailedError, type FrameworkScriptKind } from './errors';
import { describeBuildError } from './island-identity';
import { posixRelative } from './posix-path';

/**
 * The ONE prefix every framework-served, content-addressed script lives under — the sync worker,
 * the page boot, the client router — the way Rails serves `/assets/<name>-<sha>`. No live endpoint
 * shares it: the worker lived at `/_x/sync-worker/…`, and an operator's ordinary prefix rule for
 * the socket (`^/_x/sync` → the sync role) sent it to a process that serves only the socket, so
 * no page got its worker and the CDN kept the 404 for hours. `SYNC_PROXY_PATTERN` (`sync-url.ts`)
 * is the socket's whole claim, and `worker-bundle.test.ts` holds the two apart.
 */
export const FRAMEWORK_ASSET_BASE_PATH = '/_x/assets';

/** The sync worker: `<FRAMEWORK_ASSET_BASE_PATH>/sync-worker/<hash>.js`. */
export const SYNC_WORKER_BASE_PATH = `${FRAMEWORK_ASSET_BASE_PATH}/sync-worker`;

/** What an app resolves: realtime's worker entry, from the APP's install, never the CLI's own. */
export const SYNC_WORKER_SPECIFIER = '@ultimat3/realtime/sync-worker';

/** The page boot, one per document that carries a principal scope. */
export const PAGE_BOOT_BASE_PATH = `${FRAMEWORK_ASSET_BASE_PATH}/page-boot`;

/** Realtime's page boot, from the APP's install. */
export const PAGE_BOOT_SPECIFIER = '@ultimat3/realtime/boot';

/** The same boot without the outbox: what the pages of an app that queues no write name. */
export const READER_BOOT_SPECIFIER = '@ultimat3/realtime/boot-reader';

/** The client router, one per document whose surface opted into client navigation. */
export const NAVIGATION_BASE_PATH = `${FRAMEWORK_ASSET_BASE_PATH}/navigation`;

/** Render's client router, from the APP's install — the copy its documents were rendered by. */
export const NAVIGATION_SPECIFIER = '@ultimat3/render/navigation';

/** One framework script: the sync worker or the page boot. */
export interface FrameworkScript {
  /** `<base>/<hash>.js` — what the document names. */
  readonly url: string;
  readonly code: string;
  readonly bytes: number;
}

/** The worker, by the name every caller already uses. */
export type SyncWorkerChunk = FrameworkScript;

export interface BuildSyncWorkerOptions {
  /** An absolute entry path. Absent resolves `SYNC_WORKER_SPECIFIER` from `root`. */
  readonly entry?: string;
}

/**
 * `undefined` when the app cannot resolve realtime's worker: an app with no realtime has no
 * socket to share, and the tab-side host falls back to an in-page engine by design (slice 11's
 * transparent fallback) — absence is an answer, not a failure.
 */
export function buildSyncWorker(
  root: string,
  options: BuildSyncWorkerOptions = {},
): Promise<FrameworkScript | undefined> {
  return buildFrameworkScript(
    root,
    'sync worker',
    SYNC_WORKER_SPECIFIER,
    SYNC_WORKER_BASE_PATH,
    options.entry,
  );
}

/**
 * The page boot, or `undefined` for an app with no realtime (nothing to restore, no outbox). A
 * document then carries no boot script, and `pageRealtime().booted` answers at once.
 */
export function buildPageBoot(
  root: string,
  options: BuildSyncWorkerOptions = {},
): Promise<FrameworkScript | undefined> {
  return buildFrameworkScript(
    root,
    'page boot',
    PAGE_BOOT_SPECIFIER,
    PAGE_BOOT_BASE_PATH,
    options.entry,
  );
}

/** The reader's page boot; `undefined` as `buildPageBoot`, or for a realtime that predates it. */
export function buildReaderBoot(
  root: string,
  options: BuildSyncWorkerOptions = {},
): Promise<FrameworkScript | undefined> {
  return buildFrameworkScript(
    root,
    'page boot',
    READER_BOOT_SPECIFIER,
    PAGE_BOOT_BASE_PATH,
    options.entry,
  );
}

/**
 * The client router (`navigation: { client }` in `app.config.ts`), or `undefined` when the app's
 * render predates it. Built only when a surface opted in — see `pageNavigation`.
 */
export function buildNavigationScript(
  root: string,
  options: BuildSyncWorkerOptions = {},
): Promise<FrameworkScript | undefined> {
  return buildFrameworkScript(
    root,
    'client router',
    NAVIGATION_SPECIFIER,
    NAVIGATION_BASE_PATH,
    options.entry,
  );
}

async function buildFrameworkScript(
  root: string,
  what: FrameworkScriptKind,
  specifier: string,
  basePath: string,
  explicit: string | undefined,
): Promise<FrameworkScript | undefined> {
  const entry = explicit ?? resolveEntry(root, specifier);
  if (entry === undefined) return undefined;
  const label = posixRelative(root, entry);
  let built: Awaited<ReturnType<typeof Bun.build>>;
  try {
    built = await Bun.build({
      entrypoints: [entry],
      target: 'browser',
      // A CLASSIC script: `new SharedWorker(url, { name })` with no `type: 'module'` runs it, and a
      // `<script defer>` runs it before any island module that follows it in the document.
      format: 'iife',
      splitting: false,
      minify: true,
      // `island-bundle.ts`'s reason, verbatim: a chunk is only ever built to be shipped.
      define: { 'process.env.NODE_ENV': '"production"' },
    });
  } catch (error) {
    throw new FrameworkScriptBuildFailedError({
      what,
      entry: label,
      logs: describeBuildError(error),
    });
  }
  const output = built.outputs.find((artifact) => artifact.kind === 'entry-point');
  if (!built.success || output === undefined) {
    throw new FrameworkScriptBuildFailedError({
      what,
      entry: label,
      logs: built.logs.map((log) => String(log)).join('; '),
    });
  }
  const code = await output.text();
  return {
    // Named by its bytes (#1075): served `immutable`, so the name must change whenever they do.
    url: `${basePath}/${contentHash(code)}.js`,
    code,
    bytes: new TextEncoder().encode(code).byteLength,
  };
}

/**
 * The app's realtime, from the root or — in a workspace app, where `@ultimat3/realtime` is a
 * dependency of `apps/<app>` and not of the root (`examples/dummy`) — from the first app that has
 * it: where its islands resolve it, which is the copy the scripts must match. Resolving from the
 * root alone built no worker and no boot for such an app, silently.
 */
function resolveEntry(root: string, specifier: string): string | undefined {
  for (const dir of [root, ...appDirs(root)]) {
    try {
      return Bun.resolveSync(specifier, dir);
    } catch {
      // Not installed here, or a realtime that predates the export: try the next app.
    }
  }
  return undefined;
}

function appDirs(root: string): readonly string[] {
  const glob = new Bun.Glob('apps/*/package.json');
  return [...glob.scanSync({ cwd: root, onlyFiles: true })]
    .sort()
    .map((file) => join(root, dirname(file)));
}

/** The script a build produced, read per request so `x dev` and the container share one route. */
export type SyncWorkerSource = () => FrameworkScript | undefined;

export function syncWorkerRoutes(source: SyncWorkerSource): readonly Route[] {
  return [scriptRoute(SYNC_WORKER_BASE_PATH, 'assets.sync-worker', 'sync worker', source)];
}

/** Both boots under one path, each at the URL of its bytes. */
export function pageBootRoutes(...sources: readonly SyncWorkerSource[]): readonly Route[] {
  return [scriptRoute(PAGE_BOOT_BASE_PATH, 'assets.page-boot', 'page boot', ...sources)];
}

export function navigationRoutes(source: SyncWorkerSource): readonly Route[] {
  return [scriptRoute(NAVIGATION_BASE_PATH, 'assets.navigation', 'client router', source)];
}

function scriptRoute(
  basePath: string,
  name: string,
  what: string,
  ...sources: readonly SyncWorkerSource[]
): Route {
  return {
    method: 'GET',
    path: `${basePath}/:file`,
    meta: assetRouteMeta({ name, auth: 'public' }),
    handler: (request: UltimateRequest): Response => {
      const script = sources
        .map((source) => source())
        .find((built) => built?.url === request.pathname);
      if (script === undefined) {
        const missing = jsonResponse(
          {
            ok: false,
            error: {
              code: 'X_ROUTE_NOT_FOUND',
              cause: `no ${what} is built at ${request.pathname} — the document that named it was rendered against another build`,
              fix: `location.reload()   // in the browser — this process serves only the ${what} it built`,
            },
          },
          { status: 404 },
        );
        // `no-store`, said here and not left to the pipeline: a miss on a content-addressed URL
        // must never be pinned by a CDN or a proxy (`island-routes.ts`' rule).
        return applyCacheHeaders(missing, NO_STORE);
      }
      return applyCacheHeaders(
        // `textResponse` for the length it declares: `compress` reads nothing undeclared.
        textResponse(script.code, { headers: { 'content-type': 'text/javascript' } }),
        { mode: 'immutable' },
      );
    },
  };
}
