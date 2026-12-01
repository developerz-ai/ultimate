/**
 * `sw.js` is emitted from the route table. You never open it — that is this package's
 * whole thesis. Hand-written service workers rot because they encode routing decisions a
 * second time, and the second copy is the one nobody updates.
 *
 * Output is deterministic for identical input: no timestamps, no randomness, sorted
 * everything, so two builds of the same commit produce byte-identical bytes and the SW
 * update check does not fire on a no-op deploy.
 */

import {
  APP_UPDATE_MESSAGE,
  BUILD_ID_HEADER,
  CLIENT_SCOPE_HEADER,
  singleLine,
} from '@ultimat3/core';
import { backgroundSyncSource } from './background-sync';
import type { CapabilityFlags, ResolvedCapabilities } from './capabilities';
import { hasCapability, resolveCapabilities } from './capabilities';
import { SwScopeInvalidError } from './errors';
import type { OfflineConfig } from './offline-fallback';
import { offlineFallbackSource, requireOfflineFallback } from './offline-fallback';
import type { PersonalPages } from './pages-cache-source';
import {
  CLEAR_PAGES_MESSAGE,
  PAGES_CACHE_PREFIX,
  PAGES_CLEARED_MESSAGE,
  pagesCacheSource,
} from './pages-cache-source';
import type { PrecacheAsset, PrecacheManifest } from './precache';
import { buildPrecacheManifest, serializePrecacheManifest } from './precache';
import { precachedAssetSource } from './precached-asset-source';
import type { VapidConfig } from './push';
import { pushSource } from './push';
import type { RouteRule } from './route-rules';
import { assetRules, routeRules } from './route-rules';
import type { PwaRoute } from './strategies';
import { NETWORK_SOURCE, STRATEGY_FN_NAMES, STRATEGY_SOURCE } from './strategies';
import { assertBuildId, cacheNamespace } from './version-skew';

export interface ServiceWorkerConfig {
  readonly scope?: string;
  /** Where `sw.js` is served from. Must be at or above `scope`. */
  readonly swPath?: string;
  readonly offline: Partial<OfflineConfig>;
  readonly capabilities?: CapabilityFlags;
  readonly assets?: readonly PrecacheAsset[];
  /**
   * Forwarded verbatim to `buildPrecacheManifest`, which documents the whole trio: no caller in
   * the framework's build path sets it, so `reason: 'shell'` is reachable only from a hand-built
   * call to this function.
   */
  readonly shellUrl?: string;
  readonly shellRevision?: string;
  readonly shellBytes?: number;
  /**
   * Content hash and byte size of the built offline document, forwarded to
   * `buildPrecacheManifest`. Absent, the entry is stamped with the build id and counted as 0
   * bytes — so the one page an offline navigation depends on is re-downloaded on every deploy,
   * which is what `Precache revision` forbids for every other entry. Unlike the shell trio above,
   * this pair is meant to be fed: the CLI's prerender pass already holds both values.
   */
  readonly offlineFallbackRevision?: string;
  readonly offlineFallbackBytes?: number;
  readonly vapid?: VapidConfig;
  /**
   * Path prefixes of content-addressed assets the precache leaves out (`/islands/`), cached the
   * first time a page asks for one — `cache-first`, runtime cache. See `assetRules`.
   */
  readonly runtimeAssets?: readonly string[];
  /**
   * The URL segments of every non-default routed locale (`['en']` for an `es-co` app). A navigation
   * under `/en/` that finds no network gets `/en` + the offline document when that one is
   * precached, never the default locale's page.
   */
  readonly localePrefixes?: readonly string[];
  readonly precacheWarnBytes?: number;
}

export interface ServiceWorkerOutput {
  readonly source: string;
  readonly precache: PrecacheManifest;
  readonly rules: readonly RouteRule[];
  readonly capabilities: ResolvedCapabilities;
  readonly warnings: readonly string[];
}

/**
 * A SW served from `/js/sw.js` can only control `/js/`. This is the single most common
 * "why is my PWA not working" and it is checkable at build time.
 */
export function assertScope(swPath: string, scope: string): void {
  // A relative path has no directory to compare, and `''` is a prefix of every scope — so the
  // check passed for exactly the config most likely to be wrong. Refused, not normalised: where
  // the browser would resolve `sw.js` from is the registration call, which this cannot see.
  if (!swPath.startsWith('/')) {
    throw new SwScopeInvalidError(
      `sw.js is served from ${swPath}, which is relative, so the directory it can control is ` +
        `unknown at build time; the configured scope is ${scope}`,
      `generateServiceWorker(routes, { ...config, swPath: '${scope}sw.js' }, buildId)   // an absolute path — this one serves scope ${scope}`,
    );
  }
  const directory = swPath.slice(0, swPath.lastIndexOf('/') + 1);
  if (!scope.startsWith(directory)) {
    throw new SwScopeInvalidError(
      `sw.js is served from ${swPath}, which can only control ${directory}, but the ` +
        `configured scope is ${scope}`,
      `generateServiceWorker(routes, { ...config, swPath: '${scope}sw.js' }, buildId)   // serve it from inside the scope — or scope: '${directory}'`,
    );
  }
}

/** Emit `sw.js`. `routes` are `@ultimat3/render` descriptors, passed as data. */
export function generateServiceWorker(
  routes: readonly PwaRoute[],
  config: ServiceWorkerConfig,
  buildId: string,
): ServiceWorkerOutput {
  assertBuildId(buildId);
  const scope = config.scope ?? '/';
  assertScope(config.swPath ?? `${scope}sw.js`, scope);

  const fallback = requireOfflineFallback(config.offline);
  const capabilities = resolveCapabilities(config.capabilities);
  // The precache below skips a personal page in both modes: fetched anonymously at install, it is a
  // sign-in redirect. `routeRules` decides where `last-member` keeps it instead — the pages facade.
  const rules = [
    ...assetRules(config.runtimeAssets ?? [], scope),
    ...routeRules(routes, fallback.personalPages),
  ];

  const precache = buildPrecacheManifest({
    buildId,
    routes,
    offlineFallbackUrl: fallback.document,
    ...(config.assets === undefined ? {} : { assets: config.assets }),
    ...(config.shellUrl === undefined ? {} : { shellUrl: config.shellUrl }),
    ...(config.shellRevision === undefined ? {} : { shellRevision: config.shellRevision }),
    ...(config.shellBytes === undefined ? {} : { shellBytes: config.shellBytes }),
    // Spread, never assigned: `exactOptionalPropertyTypes` makes an explicit `undefined` a
    // different answer from an absent key, and `?? input.buildId` is what reads it.
    ...(config.offlineFallbackRevision === undefined
      ? {}
      : { offlineFallbackRevision: config.offlineFallbackRevision }),
    ...(config.offlineFallbackBytes === undefined
      ? {}
      : { offlineFallbackBytes: config.offlineFallbackBytes }),
    ...(config.precacheWarnBytes === undefined ? {} : { warnBytes: config.precacheWarnBytes }),
  });

  const usedStrategies = [...new Set(rules.map((rule) => rule.strategy))].sort();
  // This build's caches only: an earlier build's files are the server's to keep (`assets.retain`).
  const retained = [buildId];

  const blocks: string[] = [
    header(buildId),
    constants(buildId, scope, retained, fallback.neverCache),
    `const PRECACHE_MANIFEST=${serializePrecacheManifest(precache)};`,
    precachedAssetSource(precache),
    `const ROUTE_RULES=${serializeRules(rules)};`,
    [NETWORK_SOURCE, ...usedStrategies.map((strategy) => STRATEGY_SOURCE[strategy])].join('\n'),
    offlineFallbackSource(fallback, config.localePrefixes ?? []),
    INSTALL_BLOCK,
    activateBlock(),
    fetchBlock(fallback.personalPages),
    messageBlock(hasCapability(capabilities, 'backgroundSync')),
  ];

  if (hasCapability(capabilities, 'push') && config.vapid !== undefined) {
    blocks.push(pushSource({ badging: hasCapability(capabilities, 'badging') }));
  }
  if (hasCapability(capabilities, 'backgroundSync')) {
    blocks.push(backgroundSyncSource());
  }

  return {
    source: `${blocks.join('\n\n')}\n`,
    precache,
    rules,
    capabilities,
    warnings: precache.warnings,
  };
}

function header(buildId: string): string {
  // `x build`, `As of 2026-08-27`, and it took until then to become true. This said
  // `generateServiceWorker(routes, config, buildId) from @ultimat3/pwa` — the CALL rather than a
  // command — because nothing in the tree called it: `x build` emitted no service worker, so the
  // line would have sent whoever found this file in a diff to a command that left it exactly as
  // they found it. `packages/cli/src/sw-artifacts.ts` is the caller now (#390), and `x build`
  // regenerates this file the way the comment always meant to say.
  // The build id is data inside a generated line comment: a raw line terminator or terminal
  // control would end the comment and become worker syntax. `singleLine` is core's one escaper.
  return `// GENERATED by @ultimat3/pwa from the route table — do not edit.
// build: ${singleLine(buildId)}
// regenerate: x build`;
}

function constants(
  buildId: string,
  scope: string,
  retained: readonly string[],
  neverCache: readonly string[],
): string {
  return `
const BUILD_ID=${JSON.stringify(buildId)};
const SCOPE=${JSON.stringify(scope)};
const PRECACHE=${JSON.stringify(cacheNamespace(buildId, 'precache'))};
const RUNTIME=${JSON.stringify(cacheNamespace(buildId, 'runtime'))};
const PAGES=${JSON.stringify(cacheNamespace(buildId, 'pages'))};
const PAGES_PREFIX=${JSON.stringify(PAGES_CACHE_PREFIX)};
const RETAINED=${JSON.stringify(retainedCaches(retained))};
const NEVER_CACHE=${JSON.stringify(neverCache)};
const BUILD_HEADER=${JSON.stringify(BUILD_ID_HEADER)};
const SCOPE_HEADER=${JSON.stringify(CLIENT_SCOPE_HEADER)};
let SKEWED=false;`.trim();
}

function retainedCaches(buildIds: readonly string[]): readonly string[] {
  return buildIds.flatMap((id) => [
    cacheNamespace(id, 'precache'),
    cacheNamespace(id, 'runtime'),
    cacheNamespace(id, 'pages'),
  ]);
}

function serializeRules(rules: readonly RouteRule[]): string {
  const rows = rules.map(
    (rule) =>
      `{"p":${JSON.stringify(rule.pattern)},"s":${JSON.stringify(STRATEGY_FN_NAMES[rule.strategy])},` +
      `"c":${JSON.stringify(rule.cache)}${rule.asset === true ? ',"a":1' : ''}}`,
  );
  return `[${rows.join(',')}]`;
}

/**
 * The revision addresses the **fetch**, never the **key**. Every strategy looks an entry up with
 * `caches.match(req)` on the bare URL — `ignoreSearch` defaults to `false` — so an entry left
 * keyed under `?v=<revision>` is a permanent miss: offline serves the fallback document instead
 * of the page that was precached, and online every precached byte is downloaded a second time.
 * Each entry is fetched and stored on its own, `As of 22.3.4`: `addAll`'s all-or-nothing was meant
 * to stop a half-populated precache from activating, and instead one 404 blocked every install
 * of every deploy (one adopter, 22.3.2) — a stuck worker is worse than a missing offline copy.
 *
 * The separator in front of `v=` is chosen per entry, because `PrecacheAsset.url` is public API
 * and a bundler emits a query of its own: a fixed `?` built `...?locale=en?v=<rev>`, and a single
 * non-200 for it cost that entry its offline copy.
 *
 * `skipWaiting()` FIRST, `As of 22.3.2`: a new worker activates as soon as its precache is filled,
 * never "once every tab of the origin is closed", which for a returning visitor was days. Nothing
 * else could do it — no page ever posted `skip-waiting` — and it has to be the worker's own call,
 * because the one that must converge is a browser still running a 22.3.1 worker and that release's
 * register script, neither of which will ever ask. Safe for a tab open across the release: this
 * worker routes documents only (content-hashed chunks come from the network and the HTTP cache,
 * never from a cache it deletes on activate), and it never reloads a page — the tab's NEXT
 * navigation is answered network-first by the new worker.
 *
 * The fill is THROTTLED to `PRECACHE_CONCURRENCY` requests in flight: `Promise.all` over every
 * entry opened them all at once (72 entries, 2.9 MB on one adopter's app), on the visitor's first
 * visit, against the same connection their first click needs. Nothing waits on the fill but the
 * worker's own activation, so slower is free.
 */
export const PRECACHE_CONCURRENCY = 4;

const INSTALL_BLOCK = `
self.addEventListener('install',(event)=>{
  // Take over as soon as the precache is in: a waiting worker otherwise waits for every tab to close.
  self.skipWaiting();
  event.waitUntil((async()=>{
    const cache=await caches.open(PRECACHE);
    // ONE ENTRY AT A TIME, and a failure costs that entry only. addAll was all-or-nothing: one
    // asset answering 404 rejected the install on every deploy, and every visitor stayed on the
    // first worker that ever installed. A missing entry is fetched from the network when asked for.
    // Revision is a content hash: unchanged assets are not re-downloaded across deploys.
    // The separator is picked per entry: a precache URL may already carry a query.
    // ${PRECACHE_CONCURRENCY} AT A TIME: every entry at once competed with the visitor's first click for the connection.
    let i=0;
    const next=async()=>{
      while(i<PRECACHE_MANIFEST.length){
        const e=PRECACHE_MANIFEST[i++];
        try{
          const r=await fetch(new Request(e.url+(e.url.indexOf('?')<0?'?':'&')+'v='+e.revision,{cache:'reload'}));
          // Mid-rollout an OLD pod may answer: its document is not this build's offline copy.
          const b=r.headers.get(BUILD_HEADER);
          if(r.ok&&(b===null||b===BUILD_ID))await cache.put(new Request(e.url),plain(r));
        }catch(err){}
      }
    };
    await Promise.all(Array.from({length:${PRECACHE_CONCURRENCY}},next));
  })());
});
// A response that followed a redirect answers a \`follow\` request only, and a navigation's mode is
// \`manual\`: stored as fetched, a precached or warmed document was a network error to the tab that
// navigated to it offline. Stored as a response of its own, with the same body, status and headers.
function plain(r){return r.redirected?new Response(r.body,{status:r.status,statusText:r.statusText,headers:r.headers}):r}`.trim();

function activateBlock(): string {
  return `
self.addEventListener('activate',(event)=>{
  event.waitUntil((async()=>{
    // Every other build's caches go: a tab open across a release gets earlier chunks from the
    // server's assets.retain window, never from a cache this worker keeps.
    const names=await caches.keys();
    await Promise.all(names.filter((n)=>n.startsWith('x-')&&RETAINED.indexOf(n)===-1)
      .map((n)=>caches.delete(n)));
    await self.clients.claim();
    // Navigation preload: the browser sends a navigation's request WHILE this worker boots, and
    // the fetch handler answers from it (net) — start-up is off every navigation's critical path.
    try{if(self.registration&&self.registration.navigationPreload)await self.registration.navigationPreload.enable()}catch(e){}
    const cs=await self.clients.matchAll({type:'window'});
    for(const c of cs)c.postMessage({type:${JSON.stringify(APP_UPDATE_MESSAGE)},to:BUILD_ID});
    // NOT part of this waitUntil: a fetch event waits for the worker to finish ACTIVATING, so a
    // warm-up that copies a streamed page's whole body in here held every request of the tab it
    // just claimed — /feed's own reads included — until that body had ended. Kicked off, never
    // awaited; the one reader that needs it done, the offline page read, waits for it.
    warming=Promise.all(cs.map((c)=>warm(c.url))).catch(()=>{});
  })());
});
let warming=Promise.resolve();
// The page that installed this worker loaded BEFORE the worker controlled it, so no strategy ever
// saw it and a runtime-cached route was unavailable offline until a second online visit. Now that
// the worker controls the window, its URL is run through its own route's strategy — the same rule
// that caches every later visit, never a second one. Best effort: a failure costs the warm-up only.
async function warm(href){
  if(typeof href!=='string')return;
  const url=new URL(href);
  if(url.origin!==self.location.origin||NEVER_CACHE.some((p)=>url.pathname.startsWith(p)))return;
  const rule=ruleFor(url);
  if(!rule||rule.c!=='pages')return;
  const fn=STRATEGIES[rule.s];
  if(!fn)return;
  const req=new Request(url.href,{headers:withBuild(new Headers())});
  const copies=[];
  // The plain offline document, never pageOffline: that one waits for THIS warm-up to finish.
  try{await fn(req,cacheName(rule.c),()=>offlineFallback(req),(p)=>copies.push(p))}catch(e){}
  await Promise.all(copies);
}`.trim();
}

/**
 * The status `@ultimat3/http` answers a stale build id with. Declared here as a number rather
 * than imported: tier-4 packages do not import each other, and the wire status is the contract
 * between them — `X_BUILD_SKEW` maps to 409 in `packages/http/src/error-map.ts`.
 */
const SKEW_STATUS = 409;

/**
 * The fetch block, plus the one escape from a deadlock the skew guard can otherwise create.
 *
 * The guard is sound in both halves and lethal together: this worker stamps its own `BUILD_ID`
 * on every request it proxies, and a server on a newer build answers that with a 409 whose body
 * is a refusal page rather than the app. The refusal page is not the app, so nothing in it posts
 * `skip-waiting`; the replacement worker stays `installed` and waiting, because a waiting worker
 * activates only once every client is released; and a reload re-enters the same worker, which
 * stamps the same id and earns the same 409. Measured on a dev restart: `waiting: "installed"`,
 * `active: "activated"`, and every navigation 409 until the registration was cleared by hand —
 * while the error's own advice was "reload the page".
 *
 * `healSkew` breaks it at the only point still under this worker's control: having been told it
 * is stale, it stops stamping, re-issues the request untagged so the document actually loads, and
 * tells every window an update is waiting. Skew detection is not lost — it has already fired, and
 * its whole purpose is to get the client onto the new build, which is what the app now does.
 *
 * Still needed after the install block's `skipWaiting()` (22.3.2): that removes the WAITING half,
 * but the server can roll forward before the browser has fetched the new `sw.js` at all, and a
 * worker from before 22.3.2 is the one answering in between.
 */
function fetchBlock(personalPages: PersonalPages): string {
  return `
function ruleFor(url){
  for(const r of ROUTE_RULES){if(new RegExp(r.p).test(url.pathname))return r}
  return null
}
function cacheName(kind){return kind==='precache'?PRECACHE:kind==='pages'?PAGES:RUNTIME}
${pagesCacheSource(personalPages)}
const STRATEGIES={cacheFirst:typeof cacheFirst==='function'?cacheFirst:null,
  networkFirst:typeof networkFirst==='function'?networkFirst:null,
  staleWhileRevalidate:typeof staleWhileRevalidate==='function'?staleWhileRevalidate:null,
  networkOnly:typeof networkOnly==='function'?networkOnly:null};
self.addEventListener('fetch',(event)=>{
  const req=event.request;
  if(req.method!=='GET')return;
  const url=new URL(req.url);
  if(url.origin!==self.location.origin)return;
  if(NEVER_CACHE.some((p)=>url.pathname.startsWith(p)))return passThrough(event);
  // Ahead of every rule: the install block filled the precache for exactly these requests.
  const asset=PRECACHED_ASSETS.get(url.href);
  if(asset!==undefined)return event.respondWith(precachedAsset(req,asset));
  const rule=ruleFor(url);
  if(!rule)return passThrough(event);
  const fn=STRATEGIES[rule.s];
  if(!fn)return passThrough(event);
  // Every proxied DOCUMENT carries the client's build id so the server can detect skew. An asset
  // goes as the browser asked: a no-cors request's headers cannot be extended.
  const tagged=rule.a?req:new Request(req,{headers:withBuild(req.headers)});
  // A navigation's preload is the browser's own request, so it carries no build id: skew is read
  // off the ANSWER instead (seenBuild), which is the new build's document in one round trip.
  const pre=req.mode==='navigate'&&event.preloadResponse?Promise.resolve(event.preloadResponse).then((r)=>{if(r)seenBuild(r);return r}):undefined;
  event.respondWith(fn(tagged,cacheName(rule.c),fallbackFor(rule,req),(p)=>event.waitUntil(p),pre).then((res)=>healSkew(req,res)));
});
// Preload is on for EVERY navigation, so one this worker has no rule for was preloaded too. Left
// unanswered, the browser cancels that preload and requests the URL again: the server sees it
// twice, and a one-time OAuth callback exchanges its code twice — the second exchange fails the
// sign-in. Answer from the preload (net: an empty or failed one is the single fetch instead).
function passThrough(event){
  if(event.request.mode!=='navigate'||!event.preloadResponse)return;
  event.respondWith(net(event.request,event.preloadResponse));
}
function seenBuild(res){
  const server=res.headers.get(BUILD_HEADER);
  if(SKEWED||server===null||server===BUILD_ID)return;
  SKEWED=true;
  self.clients.matchAll({type:'window'}).then((cs)=>{for(const c of cs)c.postMessage({type:${JSON.stringify(APP_UPDATE_MESSAGE)},to:server})}).catch(()=>{});
}
function withBuild(headers){
  const h=new Headers(headers);
  // Once the server has told this worker it is stale, stamping the id again only earns
  // another refusal. See healSkew below.
  if(!SKEWED)h.set(BUILD_HEADER,BUILD_ID);
  return h
}
async function healSkew(req,res){
  if(SKEWED||res.status!==${SKEW_STATUS})return res;
  const server=res.headers.get(BUILD_HEADER);
  if(server===null||server===BUILD_ID)return res;
  // This worker is provably the old build, and it cannot activate its own replacement: a
  // waiting worker takes over only when every client is released, and the refusal page is
  // what the client is now holding, so the app that would post skip-waiting never runs.
  // Answering the request for real is what breaks that loop.
  SKEWED=true;
  const cs=await self.clients.matchAll({type:'window'});
  for(const c of cs)c.postMessage({type:${JSON.stringify(APP_UPDATE_MESSAGE)},to:server});
  return fetch(new Request(req,{headers:withBuild(req.headers)}));
}`.trim();
}

/**
 * The window → worker channel. `flush-outbox` is here and not in `backgroundSyncSource` because
 * the page is what sends it: `registerOutboxSync` falls back to an `online` listener posting this
 * message wherever `registration.sync` is absent — Safari and Firefox — and with no branch for it
 * the offline mutation queue was never drained on exactly the browsers the fallback exists for.
 * Silent, too: no rejection, no request, no log. The worker answers it by telling EVERY open tab
 * to drain (`drainOutbox`), because the outbox lives in the pages, not here.
 *
 * Gated on the capability, because `drainOutbox` is only emitted with `backgroundSyncSource`. An
 * unconditional branch would answer the message with a `ReferenceError` inside `waitUntil`, which
 * the page that sent it cannot catch, in every app that leaves `backgroundSync` off.
 */
function messageBlock(backgroundSync: boolean): string {
  const flush = backgroundSync
    ? "\n  if(d.type==='flush-outbox')event.waitUntil(drainOutbox());"
    : '';
  return `
self.addEventListener('message',(event)=>{
  const d=event.data||{};
  if(d.type==='skip-waiting')self.skipWaiting();
  if(d.type==='build-id')event.source&&event.source.postMessage({type:'build-id',buildId:BUILD_ID});
  if(d.type===${JSON.stringify(CLEAR_PAGES_MESSAGE)})event.waitUntil(clearPages().then(()=>event.source&&event.source.postMessage({type:${JSON.stringify(PAGES_CLEARED_MESSAGE)}})));${flush}
});`.trim();
}
