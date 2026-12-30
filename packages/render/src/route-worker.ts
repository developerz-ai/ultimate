/**
 * `defineRoute({ workerStrategy })`: when the service worker answers a page from the copy it keeps.
 * `offline` says whether there is a copy and when it is fetched; without this key only a visitor
 * with no network ever sees it. The routes it may not be declared on are the ones a kept copy is
 * wrong for, and each is refused here, naming the edit.
 */

import { renderCauseValue } from '@ultimat3/core';
import { RouteModeInvalidError } from './errors';
import type { RouteConfig } from './route';

/**
 * `'cache-first'`: the kept copy is the answer, at once, on any network, and the network is asked
 * only while there is none. For a page that is the same for everybody until the next release: the
 * copies are one build's, so a deploy is picked up with its new worker, on the visit after the one
 * that found it. `'stale-while-revalidate'`: the kept copy at once, and a new one fetched behind it
 * for the next visit. The other two of the worker's strategies are not spelled here: the network
 * first is what a page does undeclared, and never keeping one is `offline: 'network-only'`.
 */
export type WorkerStrategy = 'cache-first' | 'stale-while-revalidate';

export const WORKER_STRATEGIES: readonly WorkerStrategy[] = [
  'cache-first',
  'stale-while-revalidate',
];

type WorkerShape = Pick<RouteConfig, 'workerStrategy' | 'offline' | 'render' | 'policy' | 'cache'>;

/**
 * The document is rendered FOR someone: a `policy`, a `stream` (always `private, no-store`), or a
 * declared `cache` of `no-store` / `private`. See `RouteDescriptor.personal`.
 */
export function isPersonal(config: Pick<RouteConfig, 'policy' | 'render' | 'cache'>): boolean {
  if (config.policy !== undefined || config.render === 'stream') return true;
  const cache = config.cache;
  if (cache === undefined) return false;
  return cache === 'no-store' || cache.mode === 'no-store' || cache.mode === 'private';
}

/** Called by `defineRoute`, once the mode itself is known to be one. */
export function assertWorkerStrategy(config: WorkerShape): void {
  const declared = config.workerStrategy;
  if (declared === undefined) return;
  if (!WORKER_STRATEGIES.includes(declared)) {
    throw new RouteModeInvalidError(
      `workerStrategy: ${renderCauseValue(declared)} is not one of ${WORKER_STRATEGIES.join(', ')} — a page that declares none is answered by the network first, and one never to be kept declares offline: 'network-only'`,
      "workerStrategy: 'cache-first'   // or 'stale-while-revalidate' — or delete the key: the network first",
    );
  }
  if (config.offline === 'network-only') {
    throw new RouteModeInvalidError(
      `workerStrategy: '${declared}' answers from the copy the service worker keeps, and offline: 'network-only' keeps none`,
      "offline: 'precache'   // or 'runtime' — or delete workerStrategy",
    );
  }
  if (isPersonal(config)) {
    throw new RouteModeInvalidError(
      `workerStrategy: '${declared}' on a page rendered for one visitor (a policy, render: 'stream', or a private cache): its copy would be answered before the server is asked who is there`,
      "render: 'ssr'   // with no policy and no private cache: one document for everybody, an island reading what is the visitor's own — or delete workerStrategy",
    );
  }
  if (declared === 'cache-first' && config.render === 'isr') {
    throw new RouteModeInvalidError(
      "workerStrategy: 'cache-first' never asks for the page again until the next release, so nothing `revalidate` renews on an isr page would reach a visitor who has a copy",
      "workerStrategy: 'stale-while-revalidate'   // the copy at once, and the renewed page on the next visit",
    );
  }
}
