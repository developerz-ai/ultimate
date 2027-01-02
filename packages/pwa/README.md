# 📲 @ultimat3/pwa

**You never open `sw.js`.** It is emitted from the route table. That is this package's
whole thesis: a hand-written service worker encodes routing decisions a second time, and
the second copy is the one nobody updates.

`bun add @ultimat3/pwa` · guide: [PWA And Offline](https://github.com/developerz-ai/ultimate/wiki/PWA-And-Offline)

```ts
import { generateServiceWorker, type PwaRoute } from '@ultimat3/pwa';

declare const routes: readonly PwaRoute[];   // `x build` derives these from the route table
declare const config: Parameters<typeof generateServiceWorker>[1];
declare const buildId: string;

const { source, precache, warnings } = generateServiceWorker(routes, config, buildId);
```

## Browser entry: `@ultimat3/pwa/client`

`As of 26.1.0`. Everything a page or an island calls comes from **`@ultimat3/pwa/client`**, never
from `@ultimat3/pwa`: the barrel reaches the icon pipeline (core's image transform, Node-only), the
service-worker generator and the push sender, and an island importing it does not build.

```ts
import {
  detectSkew,
  installController,
  MIN_ENGAGEMENT_MS,
  subscribeToPush,
} from '@ultimat3/pwa/client';
import { APP_UPDATE_MESSAGE, CLIENT_BUILD_META } from '@ultimat3/core/page';
```

| Need | From `@ultimat3/pwa/client` |
|---|---|
| the install prompt, never on first paint | `installController` (+ `InstallOptions`, `InstallHost`, `InstallController`, `InstallOutcome`, `BeforeInstallPromptEventLike`, `ReadSignal`), `iosInstallGuidance` (+ `IosGuidance`), `MIN_ENGAGEMENT_MS` (30 000 — the default `minEngagementMs`) |
| "a new version is live" | `AppUpdateAvailable` (the worker's message), `detectSkew` (+ `SkewState`). The message's `type` value is core's `APP_UPDATE_MESSAGE`, from `@ultimat3/core/page` — one name, one home |
| Web Push | `subscribeToPush`, `unsubscribeFromPush`, `pushPermission`, `browserPushHost`, `PUSH_KEY_META` (+ their types) |

Its graph is three modules of this package plus `@ultimat3/core/page`; `client-bundle.test.ts`
bundles it for the browser and refuses a fourth, an image module or a `node:` import. The server
barrel keeps exporting the same names for server code and tests.

## Render mode → runtime strategy

| Render mode | Strategy | Why |
|---|---|---|
| `static` | network-first | the document names this deploy's hashed assets; the precache is the offline copy |
| `isr` | network-first | the server's ISR cache is already the stale one; a browser copy only delays a deploy |
| `stream` | network-first | the shell names this deploy's chunks; the cache is the offline copy |
| `ssr` | network-first | freshness is the point; cache is the offline safety net |

Every rule is a document, so every mode is network-first (22.3.2): `static` was cache-first and
`isr`/`stream` stale-while-revalidate, and an online visitor got the previous deploy's HTML until a
hard reload. `offline: 'precache'` still precaches — for offline. The worker enables navigation
preload on `activate` and answers a navigation from `event.preloadResponse`, and fills its precache
`PRECACHE_CONCURRENCY` entries at a time. An entry the install could not have (an old pod answered
mid-rollout, or nobody did) is asked for again after a later visit this build answered: at once, then
after 5 minutes, then twice as long each time, to a day. The worker calls `skipWaiting()`
in `install`, so a deploy takes over without every tab closing; it never reloads a page.

Overrides: `offline: 'network-only'` forces `network-only`; a per-route `strategy` wins over
everything. `api/` routes get no cache rule at all.

A route's `strategy` is what it declares as `workerStrategy` (`defineRoute`). A page with
`cache-first` or `stale-while-revalidate` is answered from its copy at once, on any network
(`As of 2026-12`). The browser's own request behind it is still listened to, which is how a new
release is noticed, and the client router's `refresh()` asks the network first: it gets the copy only
where the network does not answer.

| `offline` | Meaning |
|---|---|
| `precache` | fetched at install, keyed by content hash |
| `runtime` | cached on first visit under the render-mode strategy |
| `network-only` | the worker keeps no copy, and asks past the browser's own cache. Only a route whose `cache` sets `maxAgeSeconds` may still be answered by the browser for that long |

A `static` page is kept under its path: `/pricing/` and `/pricing?utm_source=mail` are answered
offline by the copy of `/pricing`, and no click id is a copy of its own. Any other page may read its
query and is kept with it. The precache holds what this build shipped; a page kept because somebody
visited it, a query of a precached `isr` page included, is one of the `PAGES_CACHE_MAX` (50). A page
an earlier build answered while a deploy rolls out is shown and never kept: offline it would ask for
files this build's worker does not hold.

## Version skew — the thing that actually breaks PWAs

A client loaded build A hours ago. Build B deletes A's chunks. The next lazy import 404s
and the app dies with a blank screen and no error anyone can act on.

| Mechanism | Rule |
|---|---|
| Build id | immutable per deploy, derived from the commit sha; `X_BUILD_ID_MISSING` if absent |
| Client → server | every SW-proxied request carries `x-ultimate-build` — `@ultimat3/core`'s `BUILD_ID_HEADER` |
| Retention | the server's, not this package's: `assets: { retain: { disk, builds } }` in `app.config.ts` keeps earlier builds' hashed files served. `retentionPlan` was removed in 30.0.0 |
| Stale client | gets `AppUpdateAvailable`, never a 404 |
| Forced reload | none. This package never navigates a client — the app decides what to do with the message |
| Preview deploys | cache names are `x-<kind>-<buildId>`, so a branch build cannot poison production |

```ts
// The generated worker posts this to every page it controls, on activation — and this is the
// whole message, which `version-skew.test.ts` holds the interface to.
// { type: 'AppUpdateAvailable', to: BUILD_ID }
// It is posted once. A banner that mounts later asks, after its listener is there, and is answered
// with the same message, `to` being the build the server answered with last:
// navigator.serviceWorker?.controller?.postMessage({ type: APP_UPDATE_MESSAGE });
import { detectSkew } from '@ultimat3/pwa/client';

declare const message: { readonly to: string };
declare const clientBuildId: string;

detectSkew(clientBuildId, message.to); // 'current' | 'stale' | 'unknown'
```

`unknown` means no id was sent — a first load or a crawler — and is never treated as stale.

## The offline fallback is mandatory in the type

```
X_PWA_NO_OFFLINE_FALLBACK: no offline fallback route
  cause: app.config.ts has no `offline` block, so an offline navigation would show the browser's error page
  fix:   set pwa: { offline: { fallback: '/offline' } } in app.config.ts, then create the route it names: x g route offline --surface site
```

`requireOfflineFallback(config)` runs inside `generateServiceWorker`, so the build fails
before an un-shippable PWA exists. `pwa.offline.image` and `pwa.offline.font` are the
placeholders a failed image or font request gets — each served only from the precache.

## Capabilities are opt-in, and gate bytes

| Capability | Manifest member | SW code |
|---|---|---|
| `push` | — | `push` + `notificationclick` listeners; a tap opens a same-origin URL only. Emitted only when a `vapid` key comes with it — the web role passes `installedVapid()` |
| `backgroundSync` | — | `sync` listener that tells every open tab to drain realtime's outbox (`OUTBOX_DRAIN_MESSAGE`) |
| `badging` | — | `navigator.setAppBadge` after a push |
| `shareTarget` | `share_target` | — |
| `fileHandlers` | `file_handlers` | — |
| `protocolHandlers` | `protocol_handlers` | — |

A disabled capability emits neither the manifest member nor the SW code. An unused
capability ships zero bytes and asks for zero permissions.

Three of the six are manifest-only, and the `—` in their SW column is load-bearing: the OS hands a
share, a file or a protocol URL to a route the app already serves, so there is no worker branch to
gate. `CAPABILITY_SW_MARKERS` is checked against the emitted `sw.js` in both directions, so a claim
here that the generator does not honour is a failing test rather than an installed app announcing a
capability nothing implements.

## Web Push

`pwa: { push: true, vapid: { subject: 'mailto:ops@example.com' } }` in `app.config.ts`, and the rest
is wiring the framework does: the boot resolves the VAPID pair from the environment and installs the
runtime, the worker carries the handlers, every page carries `<meta name="x-push-key">`. RFC 8291
encryption and RFC 8292 (ES256) signing, on WebCrypto — no dependency.

```ts
// apps/web/app/push/actions.ts — two real actions: route, OpenAPI, typed client, contract tests.
import { pushSubscribe, pushUnsubscribe } from '@ultimat3/pwa';

export const subscribePush = pushSubscribe({ permission: 'push:subscribe' });
export const unsubscribePush = pushUnsubscribe({ permission: 'push:subscribe' });
```

```ts
// an island, on a click — the browser entry, `@ultimat3/pwa/client`.
import { subscribeToPush } from '@ultimat3/pwa/client';

declare const client: { subscribePush(input: unknown): Promise<unknown> };

const outcome = await subscribeToPush({ save: client.subscribePush });
// { status: 'subscribed', endpoint } | { status: 'denied' } | { status: 'unsupported' } | { status: 'unconfigured' }
```

```ts
// a notifier — every device of the recipient, each in the locale it subscribed with.
import { pushChannel } from '@ultimat3/notify';
import { webPush } from '@ultimat3/pwa';

export const channel = pushChannel<{ postId: string }>({
  pusher: webPush(),
  message: ({ event }) => ({
    titleKey: 'push.comment.title',
    bodyKey: 'push.comment.body',
    url: `/posts/${event.params.postId}`,
    tag: `post:${event.params.postId}`,
  }),
});
```

| Piece | Rule |
|---|---|
| Keys | `ULTIMATE_VAPID_PUBLIC_KEY` + `ULTIMATE_VAPID_PRIVATE_KEY`, env only. `x vapid create` seals both in one write; locally, neither set signs with `DEV_VAPID_KEYS`, which a deployed boot refuses (`X_PWA_VAPID_KEY_MISSING`). Two halves that do not sign for each other: `X_PWA_VAPID_KEY_INVALID`, at boot |
| Subscriptions | `x_push_subscriptions`, applied by the boot; keyed by endpoint, held by `ctx.actor.id`, with the locale and zone they subscribed in. Another actor's save of a held endpoint is `X_PWA_PUSH_ENDPOINT_HELD` (409), the holder's is an update; `subscribeToPush` answers that refusal by replacing the browser's subscription once. The default store joins the open transaction. An agent never subscribes |
| Strings | catalog keys (`titleKey`, `bodyKey`, `actions[].titleKey`), rendered per subscription locale through `@ultimat3/i18n`'s `translatorFor` |
| Size | one 4096-byte record: 3993 bytes of notification (`X_PWA_PUSH_PAYLOAD_TOO_LARGE`). Send a path, never the content |
| Travel | `ttlSeconds` (default 86 400), `urgency`, `topic` — RFC 8030 headers; the topic is any string, sent as 32 URL-safe characters of its SHA-256 |
| 201 / 404, 410 / 429, 5xx / 400, 401, 403, 413 | delivered / subscription deleted / `X_PWA_PUSH_FAILED` after settlement / `X_PWA_PUSH_REJECTED`, logged and counted. A permanent refusal keeps the subscription, including on 401/403: the server's token can be at fault (`As of 2026-11`) |
| Key rotation | `subscribeToPush` compares a browser's existing subscription with the page's `x-push-key`; one made with another key is unsubscribed and replaced, never re-saved |
| Endpoints | dialled only on a push service: `https:`, and a host that is one of `PUSH_SERVICE_HOSTS` (FCM, Mozilla, Apple, WNS) or `pwa.vapid.pushHosts`, or a subdomain of one on a dot boundary — checked when stored and before every send (`assertPushEndpoint`), never by where the name resolves, since the endpoint came from a request body (`X_PWA_PUSH_HOST_UNLISTED`; a stored one is deleted unsent). One POST waits at most `PUSH_SEND_TIMEOUT_MS` (30 s); a caller's abort is rethrown as is, never the retryable class |
| `renotify` | dropped, with a warning, without a `tag` — at both ends |

Direct callers can keep retry state for one notification to one actor. Keep the returned
capability URLs in trusted state, not in logs or errors. An interrupted or unanswered POST may
already have been accepted.

```ts
import { type PushNotification, pushToActor } from '@ultimat3/pwa';

function pushAttempts(actorId: string, notification: PushNotification) {
  let onlyEndpoints: readonly string[] | undefined;
  // Call again only if the app's retry policy permits it, with a fresh deadline.
  return () => pushToActor(actorId, notification, AbortSignal.timeout(10_000), {
    onlyEndpoints,
    onRetryEndpoints(endpoints) {
      onlyEndpoints = endpoints;
    },
  });
}
```

A store of your own implements `PushSubscriptionStore` from `@ultimat3/pwa/adapter` (types only,
with `PushSubscriptionRecord`) and is handed to the boot as `pushSubscriptionStore: myStore()` in
`apps/web/runtime.ts`; the suite is `@ultimat3/testing/conformance`'s
`pushSubscriptionStoreConformance`.

## Error classes

Every error class `src/index.ts` exports, for `instanceof` inside one process. Across a wire or
a job boundary the class is gone and the `code` is what survives — match on that.

| Class | Code | Declared in |
|---|---|---|
| `PwaIconMissingError` | `X_PWA_ICON_MISSING` | `src/errors.ts` |
| `PwaStrategyExhaustedError` | `X_PWA_STRATEGY_EXHAUSTED` | `src/errors.ts` |

## Public API

| Export | Owns |
|---|---|
| `generateServiceWorker` | `sw.js` from the route table; deterministic for identical input |
| `strategyFor`, `MODE_STRATEGY`, `cacheFirst`, … | the four strategies + the mapping table; a `personal` route is `network-only`. Each answers what its emitted `sw.js` twin answers: the cache copy goes to `env.wait` and is never awaited (a failed copy costs the copy, not the response), and an exhausted strategy with no fallback rejects — `staleWhileRevalidate` with `X_PWA_STRATEGY_EXHAUSTED` |
| `routeRules`, `assetRules` | the worker's rule list: routes most specific first, runtime asset prefixes (`/islands/`, `/styles/`) ahead of them. `routeRules(routes, personalPages)` — `'last-member'` gives a personal page a `pages` rule; a pattern matches the browser's percent-encoded pathname, and a catch-all its bare prefix |
| `CLEAR_PAGES_MESSAGE` | `{ type: 'clear-pages' }` — post it to the worker on sign-out; it empties every pages cache and answers `{ type: 'pages-cleared' }` |
| `buildPrecacheManifest` | precache entries (url + content-hash revision), size warnings |
| `buildId`, `detectSkew` | version skew (`detectSkew` also on `./client`) |
| `generateWebManifest` | the manifest + `theme-color` metas for both schemes, from a `WebManifestInput`. Called by `@ultimat3/cli` (`pwa-artifacts.ts`) `As of 2026-08-27`, so `x dev`, the container and the static export all emit `manifest.webmanifest` |
| `planIcons`, `requireSourceIcon` | icons and splashes from one source |
| `manifestIcons(own, generated)` | the manifest's `icons`: a purpose the app drew itself (`pwa.icons`) is its own whole, any other is generated. Icons of the app's own that leave the manifest without a 192 and a 512 px `any` one are `X_PWA_ICON_MISSING`: no browser would offer to install it. With none of its own nothing is checked here |
| `BuiltinImagePipeline` | renders that plan: one square PNG per entry, deterministic |
| `requireOfflineFallback` | the mandatory offline route |
| `backgroundSyncSource`, `registerBackgroundSyncSource` | the Background Sync trigger. No retry policy: the handler rejects and the PLATFORM reschedules it |
| `renderPushPayload`, `pushSource`, `subscribeSource` | Web Push, per-locale bodies. The emitted `subscribePush` reuses a browser's existing subscription unless it was made with another server key, which it unsubscribes and replaces — `subscribeToPush`'s rule |
| `pushSubscribe`, `pushUnsubscribe` | factories over `action`: store / forget this browser's subscription for `ctx.actor`, with the sign-in that made it (`sessionId`, from `ctx.actor.sessionId`) |
| `webPush`, `pushToActor`, `PushToActorOptions` | up to eight sends per call. Direct callers can pass a fourth argument: `onlyEndpoints` omitted selects all current rows for the actor; `[]` selects none. `onRetryEndpoints` replaces the selection once after settlement, even on cancellation, with retryable deliveries, render failures, unexpected send failures and unconfirmed cancelled endpoints, in endpoint order. Success still answers `PushReport`, including `removedEndpoints`; deletes run in endpoint order after sends settle (`removeExact` as read, or `remove(endpoint, actorId)`). Notify's `webPush()` still retries the whole delivery |
| `installWebPush`, `installedVapid`, `webPushRuntime`, `resetWebPush` | the runtime the boot installs (store, signer, transport, translator). It also registers on `@ultimat3/auth`'s `onSessionEvent`: a session's end removes its devices and its holder's sessionless rows before the session goes, a rotation moves them, and a device of a sign-in that came after an end of every session stays; the release stops it |
| `memoryPushSubscriptionStore`, `postgresPushSubscriptionStore` | where subscriptions live; `x_push_subscriptions` DDL is `@ultimat3/pwa/schema` |
| `resolveVapidKeys`, `generateVapidKeys`, `assertVapidPair`, `DEV_VAPID_KEYS` | the key pair: from env, minted, checked, and the published development one |
| `@ultimat3/pwa/client` | THE browser entry — [Browser entry](#browser-entry-ultimat3pwaclient) |
| `installController`, `iosInstallGuidance`, `MIN_ENGAGEMENT_MS` | install prompt, never on first paint (also on `./client`). An iPad sends a Mac's user agent and is told from one by its touch points: `navigator.maxTouchPoints`, or `InstallHost.maxTouchPoints` / the third argument |
| `PwaStrategyExhaustedError`, `PwaIconMissingError` | the two classes an app's own code can catch; every other code is matched by `code` |
| `@ultimat3/pwa/adapter` | the `pushSubscriptionStore` port: `PushSubscriptionStore` (its optional `removeExact` deletes a row only as the sender read it; `removeForSession` and `moveSession` serve a sign-in's end in one statement, else `listFor` and `remove` do), `PushSessionEnd`, `PushSubscriptionRef`, `PushSubscriptionRecord`, `PushSubscriptionKeys`, `PostgresPushSubscriptionStoreOptions`, `VapidSigner` |

## Notes

- **Theme colours come from the design tokens for both schemes.** The manifest spec carries
  one `theme_color`, so the dark value is emitted as a media-scoped
  `<meta name="theme-color">` — otherwise an installed dark app launches with a light status
  bar every time. The shape is `@ultimat3/core`'s `PwaColors`, which is what an app writes in
  `app.config.ts` as `pwa.colors`; this package declared its own identical `ThemeTokens` until
  2026-08-27, with nothing asserting the two agreed.
- **`WebManifestInput` is not the `pwa` block of `app.config.ts`.** It was called `PwaConfig` and
  said it was, while `@ultimat3/core` exported a different type of that name that really is the
  block. An app writes `name` and `colors`; every other member is a caller's.
- **The service worker has a build behind it, `As of 2026-08`.** `generateServiceWorker` — and
  through it `buildPrecacheManifest`, `offlineFallbackSource`, `backgroundSyncSource` and
  `pushSource` — is called by `packages/cli/src/sw-artifacts.ts`, so `x dev`, the container and the
  static export all emit `sw.js` and `x-sw-register.js`
  ([#390](https://github.com/developerz-ai/ultimate/issues/390)). It landed a release after the
  manifest half because a bad `sw.js` is sticky: it waited on a real browser check
  (`packages/cli/e2e/service-worker.e2e.test.ts`), which the tree could not run until #400.
- **Precache revisions are content hashes, never the build id.** Keying on the build id
  re-downloads every asset on every deploy.
- **The mutation queue lives in `@ultimat3/realtime`, not here** (SRP). This package owns
  only the Background Sync trigger that tells the open tabs to drain it.
- **Push bodies are rendered server-side per subscriber locale**, from the locale stored on
  the subscription. A notification in the wrong language is a real bug, and the sending
  server has no request context to infer one from.
- **Icons come from one source image.** `X_PWA_ICON_MISSING` names the file to add;
  `BuiltinImagePipeline` renders the whole matrix from it through `@ultimat3/core`'s image
  pipeline — no `sharp`, no vendor image CDN, no native build step. Every output is a square
  PNG, because `type: 'image/png'` is what the manifest declares. A maskable icon's artwork
  lands exactly inside `maskableSafeZone(size)`; the ring around it is `background`, which is
  hex or `transparent` (there are no named colours). Same bytes in, same bytes out.
- **Every HTML sink goes through one escaper.** `appleTouchLinks` and `renderThemeColorMeta`
  interpolate app configuration into attributes, so both run it through `escapeHtml` from
  `@ultimat3/core` — the framework's one HTML character table (`@ultimat3/render`'s `html.ts` is
  tier 4, sideways, and re-exports the same function). Never a second escaper here.
- **A precache URL may already carry a query.** `PrecacheAsset.url` is public API and bundlers emit
  `?v=<hash>` of their own, so the install block picks `?` or `&` per entry. A fixed `?` produced
  `...?locale=en?v=<rev>`, and because `cache.addAll` is all-or-nothing a single non-200 there means
  the worker never installs at all.
- **Route data arrives as data.** `@ultimat3/render` and `@ultimat3/pwa` are both tier 4, so
  `PwaRoute` is a structural view of `RouteDescriptor`, never an import.
