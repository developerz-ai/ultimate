// The two GET routes that serve what `sw-artifacts.ts` built, and the cache policy each one needs.
// Split from the emitter because mounting is HTTP and generation is a build: `prerender.ts` writes
// both artifacts as files and mounts nothing, and it must not have to import a route table to do it.

import type { Route, UltimateRequest } from '@ultimat3/http';
import { assetRouteMeta } from './asset-route-meta';
import { revalidatedResponse } from './revalidated-response';
import type { ServiceWorkerArtifacts } from './sw-artifacts';
import { SERVICE_WORKER_PATH, SW_REGISTER_PATH, SW_SCOPE } from './sw-artifacts';

const SCRIPT_TYPE = 'text/javascript; charset=utf-8';

/** `/sw.js` and `/x-sw-register.js`, mounted by `x dev` and by the container alike. */
export const serviceWorkerRoutes = (artifacts: ServiceWorkerArtifacts): readonly Route[] => [
  {
    method: 'GET',
    path: SERVICE_WORKER_PATH,
    meta: assetRouteMeta({ name: 'pwa.serviceWorker', auth: 'public' }),
    // Kept and never used unasked: the browser fetches it to decide whether an update exists, in the
    // `no-cache` mode, so a 304 stands for its copy, which then equals the worker that runs. A cache
    // that answered old bytes unasked would pin every client to the deploy that shipped them.
    handler: (request: UltimateRequest) =>
      revalidatedResponse(request, artifacts.source, SCRIPT_TYPE, {
        // Without it the browser refuses to let a worker served from `/` control `/`, which
        // is the failure `assertScope` cannot see: the scope a REGISTRATION asks for has to be
        // allowed by the script's own response, not only by its path.
        'service-worker-allowed': SW_SCOPE,
      }),
  },
  {
    method: 'GET',
    path: SW_REGISTER_PATH,
    meta: assetRouteMeta({ name: 'pwa.serviceWorkerRegister', auth: 'public' }),
    // Revalidated on every load, never an hour (22.3.2). The URL carries no content hash — it is
    // named by every document, so hashing it would re-render them all for a four-line script — and
    // at `max-age=3600` a changed register script reached a returning visitor up to an hour late.
    // A strong ETag makes the check a 304. Still an EXTERNAL script: see `SW_REGISTER_PATH`.
    handler: (request: UltimateRequest) =>
      revalidatedResponse(request, artifacts.register, SCRIPT_TYPE),
  },
];
