/**
 * The emitted worker's cache access, as source: the guard every strategy opens a cache through, the
 * background copy, the offline page read and the sign-out purge.
 *
 * Its own module because `service-worker.ts` is the rest of `sw.js`; it is spliced into the fetch
 * block and reads that block's constants (`PAGES`, `PAGES_PREFIX`, `SCOPE_HEADER`, `STATIC_PAGES`),
 * its `ruleFor`, and `warming` from the activate block. `service-worker-pages.test.ts` runs both modes,
 * `service-worker-last-member.test.ts` two members on one device.
 */

/**
 * What a page posts to the active worker on sign-out — `navigator.serviceWorker.controller
 * ?.postMessage({ type: 'clear-pages' })` — to empty every build's pages cache. The worker answers
 * the posting window with `{ type: 'pages-cleared' }` once they are gone.
 */
export const CLEAR_PAGES_MESSAGE = 'clear-pages';
export const PAGES_CLEARED_MESSAGE = 'pages-cleared';

/** Every build's pages cache starts with this — `cacheNamespace(id, 'pages')` is `x-pages-<id>`. */
export const PAGES_CACHE_PREFIX = 'x-pages-';

/**
 * Documents one pages cache keeps, oldest WRITTEN evicted first (`cache.keys()` order: a `put`
 * re-appends). Unbounded, a build's `x-pages-<id>` grew with every document visited until the next
 * deploy or the browser's quota — and a quota eviction takes the whole origin's storage, precache
 * and outbox included. 50 is a session's worth of offline reading, not an archive.
 */
export const PAGES_CACHE_MAX = 50;

/**
 * What the worker does with a page rendered for someone — `pwa.offline.personalPages`.
 *
 * `'never'`, the default `As of 22.3.3`: not cached, in any cache, under any rule, and a personal
 * route is `network-only`. `'last-member'`: 21.0.0's offline-first mode, kept for an app that
 * declares it — never answered from cache online, kept only in the most recent member's own
 * partition for offline. An app that picks it must clear on sign-out (`clear-pages`, or
 * `Clear-Site-Data: "storage"`): on a shared device the partition is the previous member's data.
 */
export type PersonalPages = 'never' | 'last-member';

/**
 * How long an offline page read waits for a copy still being made. A copy is made of the whole body,
 * and one the network left open ends minutes later or never; what did arrive lands in milliseconds.
 */
const COPY_WAIT_MS = 2_000;

const SHARED = `// A cache copy the strategy does NOT await: handed to the event's waitUntil when there is one, and
// never allowed to reject into nobody — a failed copy costs the copy, not the response.
function later(wait,p){const settled=p.catch(()=>{});if(wait)wait(settled);return settled}
// For copies under way, no longer than an offline reader can be kept waiting.
function soon(copies){return Promise.race([copies,new Promise((r)=>setTimeout(r,${String(COPY_WAIT_MS)}))])}
function isPrivate(r){
  if(r.headers.has(SCOPE_HEADER))return true;
  return /(^|,)\\s*(private|no-store)\\s*(,|$)/i.test(r.headers.get('cache-control')||'')
}
// One page, one key. A closing slash names the same page (its rule takes both), and a STATIC page is
// one document whatever follows the \`?\`: keyed by the whole address, /pricing?utm_source=mail had no
// offline answer with /pricing on the device, and every click id kept a copy of its own.
// The request's own headers stay on the key, so a \`Vary\` is read as it was. Never an asset's.
function pageKey(req){
  const url=new URL(req.url);const rule=ruleFor(url);
  if(!rule||rule.a)return req;
  const path=url.pathname.replace(/\\/$/,'')||'/';
  return new Request(url.origin+path+(STATIC_PAGES.has(rule.p)?'':url.search),{headers:req.headers})
}
async function matchPage(c,req){
  const key=pageKey(req);
  // An asset: its address is its content, so no header picks another copy. A module asks with an
  // Origin, and under \`vary: origin\` a copy this worker fetched itself, without one, was a miss.
  if(key===req)return c.match(req,{ignoreVary:true});
  const hit=await c.match(key);
  if(hit)return hit;
  // As the install stored it: a locale's home is spelled with its slash, /en/.
  const url=new URL(key.url);
  return c.match(new Request(url.origin+url.pathname+'/'+url.search,{headers:req.headers}))
}
// Kept under another address than the one asked for, a redirect's target would stand for the page.
function strayed(req,r){return r.redirected&&pageKey(req).url!==req.url}
// Every cache but the pages cache is GUARDED in both modes: a private response is never stored there.
// A pages cache is capped at PAGES_MAX documents, oldest WRITTEN out first. The precache is what this
// build shipped and is not: a page with a query is a page somebody visited, kept and counted there.
function guarded(c,cn){
  const visited=(req)=>cn===PRECACHE&&new URL(pageKey(req).url).search!=='';
  return{
    match:async(req)=>(await matchPage(c,req))||(visited(req)?matchPage(await caches.open(PAGES),req):undefined),
    put:async(req,r)=>{
      if(isPrivate(r)||strayed(req,r))return;
      // An old pod's page names files this device does not hold: this build's copy is better, and so is
      // the offline page. An asset (the runtime cache) is named by its content, whoever answers it.
      if(cn!==RUNTIME&&!ours(r))return;
      if(visited(req))return putPage(await caches.open(PAGES),req,r);
      return cn===PAGES?putPage(c,req,r):c.put(pageKey(req),plain(r))
    }
  }
}
// keys() is insertion order and a put re-appends, so the head is the page least recently stored.
// One write at a time: a trim reads keys() and deletes by URL, so a refresh landing between the two
// re-appended a page the trim then deleted — the page just written gone, an older one kept.
const PAGES_MAX=${String(PAGES_CACHE_MAX)};
// The body is read before the queue: one that never ends kept every page visited after it out. So
// answers end in any order, and the page kept is the latest ANSWER's: LATEST is which one wrote it.
let paging=Promise.resolve(),answers=0;const LATEST=new Map();
async function putPage(cache,req,r){
  const nth=++answers;
  await r.clone().blob();
  const c=await cache;
  if(!c)return;
  const run=paging.then(()=>putTrim(c,req,r,nth));paging=run.catch(()=>{});return run
}
async function putTrim(c,req,r,nth){
  const key=pageKey(req);
  if(LATEST.get(key.url)>nth)return;
  // plain (the install block's): a redirected copy is a network error to a later navigation.
  await c.put(key,plain(r));
  LATEST.set(key.url,nth);
  const keys=await c.keys();
  if(keys.length>PAGES_MAX)await Promise.all(keys.slice(0,keys.length-PAGES_MAX).map((k)=>c.delete(k)));
}
function fallbackFor(rule,req){return rule.c==='pages'?()=>pageOffline(req):()=>offlineFallback(req)}
// Whose private pages are kept, 'last-member' alone: undefined until this worker has seen an answer,
// null once signed out. Requests are numbered as they are ASKED, which is when the cookie went with
// them, and since is the number the present member is known from.
let member,asks=0,since=0;
// The app's sign-out: every build's pages cache, and every per-member partition.
async function clearPages(){
  member=null;since=++asks;
  const names=await caches.keys();
  await Promise.all(names.filter((n)=>n.startsWith(PAGES_PREFIX)).map((n)=>caches.delete(n)));
}`;

const NEVER = `// A private response (\`private\`/\`no-store\`, or carrying the scope header) is never stored,
// whatever the rule. 21.0.0 kept one per member for offline, and after sign-out an offline
// navigation on a shared device answered the previous member's data. \`no-store\` means what it says.
function openCache(cn){return caches.open(cn).then((c)=>guarded(c,cn))}
/** Offline only: the shared copy (a warm-up may have landed it late), then the offline document. */
async function pageOffline(req){
  await soon(warming);
  const shared=await matchPage(await caches.open(PAGES),req);
  if(shared)return shared;
  return offlineFallback(req)
}`;

const LAST_MEMBER = `// personalPages: 'last-member'. The pages cache is a FACADE: a shareable document is stored and
// read as before; a private one is never read from here — so no strategy answers it from cache
// while online — and is kept only in its principal's own partition, PAGES~<scope>, which offline
// alone reads. One principal's ANSWER wipes every other partition. clear-pages empties them.
function openCache(cn){return cn===PAGES?Promise.resolve(pagesCache()):caches.open(cn).then((c)=>guarded(c,cn))}
function pagesCache(){const asked=++asks;return{
  match:async(req)=>matchPage(await caches.open(PAGES),req),
  put:async(req,r)=>{
    // Whose it is, before whether it is kept: a copy that fails, or is not made, says it as well.
    const own=partitionOf(r.headers.get(SCOPE_HEADER),asked);
    if(!strayed(req,r)&&ours(r)){
      if(!isPrivate(r))return putPage(await caches.open(PAGES),req,r);
      // In the background, each on its own: a private document is usually a stream, and one that
      // never ends would keep the next out. The offline read waits for them.
      if(own){const copy=putPage(own,req,r).catch(()=>{});keeping=Promise.all([keeping,copy]).then(()=>{})}
    }
    await own
  }
}}
let keeping=Promise.resolve();
const another=(n)=>n.startsWith(PAGES+'~')&&member!==undefined&&n!==PAGES+'~'+member;
// Null for an answer that names nobody, and for one asked before the present member's: whoever it
// names has left. Else that member's partition, once the others are gone. A copy still under way
// into one of those holds a cache without a name, and ends in nothing.
function partitionOf(scope,asked){
  if(scope===null||scope!==member&&asked<since)return null;
  member=scope;since=Math.max(since,asked);
  return(async()=>{
    const names=await caches.keys();
    await Promise.all(names.filter(another).map((n)=>caches.delete(n)));
    return member===scope?caches.open(PAGES+'~'+scope):null
  })()
}
/** Offline only: the shared copy, then the most recent member's own copy, then the offline document. */
async function pageOffline(req){
  await soon(warming.then(()=>keeping));
  const shared=await matchPage(await caches.open(PAGES),req);
  if(shared)return shared;
  for(const n of await caches.keys()){
    if(!n.startsWith(PAGES+'~')||another(n))continue;
    const hit=await matchPage(await caches.open(n),req);
    // Asked again: whose the device is may have changed while the page was looked up.
    if(hit&&!another(n))return hit;
  }
  return offlineFallback(req)
}`;

export const pagesCacheSource = (mode: PersonalPages): string =>
  `${mode === 'last-member' ? LAST_MEMBER : NEVER}\n${SHARED}`;
