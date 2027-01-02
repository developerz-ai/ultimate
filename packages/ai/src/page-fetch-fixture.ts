// A browser page over an action's real route, without the browser: `fetch` whose signal ends the
// answer's body too, as a page's does, so the server hears its reader leave. Not shipped.

import type { AnyAction, FetchLike } from '@ultimat3/action';
import { toRoute } from '@ultimat3/action';
import { userActor } from '@ultimat3/core';
import { defineHttpConfig, httpServer } from '@ultimat3/http';

export const PAGE = 'http://dev.test';

export function pageFetch(target: AnyAction): FetchLike {
  const server = httpServer({
    routes: [toRoute(target)],
    config: defineHttpConfig({ rateLimit: { scope: 'process' } }),
    hooks: { authenticate: () => userActor({ id: 'u1' }) },
  });
  return async (url, { signal, ...init }) => {
    const headers = { ...Object.fromEntries(new Headers(init.headers)), origin: PAGE };
    const answer = await server.fetch(new Request(url, { ...init, headers }));
    const through = new TransformStream<Uint8Array, Uint8Array>();
    return new Response(answer.body?.pipeThrough(through, signal ? { signal } : {}), answer);
  };
}

/** The page goes into the browser's back/forward cache: what somebody following a link does to it. */
export const leavePage = (): void => {
  dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }));
};
