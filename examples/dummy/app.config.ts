/**
 * The one config file. Holds only what cannot be derived from code — everything else
 * (routes, actions, policies, jobs, tags) is generated into `x.manifest.json`.
 *
 * A named export, never a default: the CLI and the runtime both import `config` by name.
 *
 * The env keys the FRAMEWORK reads need no declaration here. A key only Postly reads is declared
 * in `envSchema` below — a read of one it does not name is `X_UNDECLARED_ENV` on the `boundaries`
 * step — and `.env.example` is its projection (`x env example`), never a hand-written twin.
 */

import type { EnvSchema } from '@ultimat3/core';
import { defineConfig, defineEnv, defineMeasurementActor, isLocal } from '@ultimat3/core';

export const envSchema = {
  // Declared for its value in `.env.example`, which `bin/setup` copies to `.env`: the typed
  // client (`apps/web/shared/client.ts`) posts to it and refuses to guess an origin. The default
  // is read by nothing in production: every reader takes `Bun.env`, where a deploy sets its own.
  APP_URL: {
    type: 'url',
    default: 'http://localhost:3000',
    description: 'Public origin. A deploy sets its own; this loopback is for a fresh clone.',
  },
  RESEND_INBOUND_SECRET: {
    type: 'string',
    required: false,
    secret: true,
    description: "The support inbox's Resend webhook signing secret (whsec_…).",
  },
  BILLING_WEBHOOK_SECRET: {
    type: 'string',
    required: false,
    secret: true,
    description:
      'Billing Standard Webhooks signing secrets (whsec_…), comma-separated so a rotation keeps the old one live.',
  },
} satisfies EnvSchema;

/** Validated once, at module scope: a malformed value fails the boot naming every offender. */
export const env = defineEnv(envSchema);

export const config = defineConfig({
  name: 'postly',
  // Where a browser refused a page is sent. Postly keeps no password, so its sign-in "page" is the
  // provider's: GitHub's, or on a fresh clone the development issuer's (`dev-sign-in.ts`), which
  // mounts in development and test alone. Without it a visitor whose session ended was shown a 401
  // whose "Sign in" went to the marketing page.
  auth: { signInPath: isLocal() ? '/auth/sso/dev' : '/auth/sso/github' },
  // No locales here: they are the catalogs' (`defineCatalogs` in `packages/i18n/src/index.ts`). No
  // zone or currency default either — every format call names its zone, every `Money` its currency.

  // The pool is sized by `DATABASE_POOL_MAX`, not here — `config.database.poolSize` was read by
  // nothing and was deleted `As of 2026-08`. The sizing argument still holds and still applies:
  // the pool is per PROCESS and one image runs one ROLE per process, so a web replica and a
  // worker never share one in production. The binding case is `x dev`, which runs every role in
  // ONE process: 12 = jobs.concurrency (8) + the queue poller + 3 left for HTTP, where 10 would
  // leave requests queueing behind a full digest run. Keep `replicas x 12` under the server's
  // `max_connections`.

  // The rung names are the ladder's own (`CACHE_TIERS`), and `isr` was never one of them: it is
  // a RenderMode, and the routes that want it declare `render: 'isr'`.
  //
  // No `redis` rung, deliberately, `As of 2026-08-23`. This app has never had a Redis — there is no
  // `.env` here, only `.env.example` — and since 9.0.0 the ladder IS this declaration: naming a rung
  // the environment cannot supply refuses the boot rather than quietly building a shorter ladder.
  // It used to name one and silently get two rungs, which is exactly the drift that made
  // `cache.tiers` worth reading in the first place. Add `redis` back the same commit you add a
  // `REDIS_URL`.
  cache: { tiers: ['request-memo', 'lru'] },

  jobs: { queues: ['default', 'mail', 'digest'], concurrency: 8 },

  // The bus is not config (31.0.0): NATS_URL unset is the in-process bus this app's own gate boots
  // (`x dev`, `apps/web/server.ts` under e2e). To run more than one node, set the same NATS_URL on
  // web, sync and the replicator. There is no `tier:` key: nothing ever read it.
  realtime: { enabled: true },

  pwa: {
    enabled: true,
    // The document an offline navigation gets when the cache has no answer. Required once
    // `enabled` is true: an installable app that shows the browser's error page offline is the
    // failure the block exists to prevent. `personalPages: 'last-member'`: the feed is offline-first
    // (a like taken offline survives a reload), so the most recent member's own copy is kept —
    // and sign-out's `Clear-Site-Data: "cache", "storage"` (`signOutHeaders`) is what empties it.
    offline: { fallback: '/offline', personalPages: 'last-member' },
    backgroundSync: true,
    // Web Push: a comment on your post reaches every browser you subscribed from the settings page
    // (`commentPosted`'s push channel). The key PAIR is never here — `x vapid create` seals it, and
    // `x dev` and the tests sign with the framework's published development pair until then.
    push: true,
    vapid: { subject: 'mailto:ops@postly.example' },
    name: 'Ultimate Dummy',
    colors: {
      light: { themeColor: '#1b1f3b', backgroundColor: '#ffffff' },
      dark: { themeColor: '#1b1f3b', backgroundColor: '#0b0d1a' },
    },
  },

  ai: { mcp: { expose: true } },

  // The authed app moves between its pages without a full load: the router fetches the next
  // server-rendered document and swaps it in, keeping the socket and the page store alive. `site/`
  // is not listed, so the marketing pages stay 0kb of JS. Sign-out still reloads: its 303 lands on
  // a document rendered for nobody, and a new principal is always a full navigation.
  navigation: { client: ['app'] },

  // A new visitor's `app/` pages render in their own zone from the second page on: each `app/`
  // document carries a 153 B script writing `x_timezone_detected` from the browser's `Intl` zone,
  // ranked below a saved member zone and the zone cookie a picker writes. `site/` never carries it.
  time: { detect: true },

  // A browser failure on an `app/` page — a window error, an unhandled rejection, an island whose
  // `mount()` threw — reaches the same `ErrorReporter` a server failure does, as `source: 'browser'`.
  // Signed-in members only (`anonymous` stays false) at 30 reports a minute each; `site/` pages
  // never carry the script, so the marketing pages stay 0kb of JS.
  //
  // `vitals`: real-user timings (LCP, CLS, INP, FCP, TTFB) from one view in ten, one anonymous
  // beacon on hide, landing as `web_vital_seconds` / `web_vital_cls` by route PATTERN. `app/` only
  // (the default), so the marketing pages still ship no byte of it; charged to each app route's
  // budget as served.
  clientErrors: { enabled: true, vitals: { enabled: true } },

  // A 5xx from an action or a query keeps a replayable bundle in `x_failures` — the input with its
  // `.sensitive()` and secret-named fields masked, the actor, the flags it evaluated and the rows
  // it read — so `x repro <requestId> --write --verify` turns it into a failing test. Retention is
  // the app's: a `failurePurgeTarget(store, { keepMs })` in a `purge()` sweep.
  failureCapture: { enabled: true },
});

/**
 * Who `x build`'s budget pass renders `app/` as. Those routes read the request's member and org
 * (`useActor()`), and the framework's default measurement actor is a `service` with neither, so
 * /posts/new and /settings refused with X_ACTOR_UNRESOLVED and were never weighed. The demo owner
 * is a declared viewer — no row has to exist — and it is loaded lazily: `demo-actor.ts` imports
 * this file, and a static import back would be a cycle.
 */
defineMeasurementActor(async () => {
  const { DEFAULT_DEMO_MEMBER, demoActorFor } = await import('./apps/web/app/auth/demo-actor');
  return demoActorFor(DEFAULT_DEMO_MEMBER);
});
