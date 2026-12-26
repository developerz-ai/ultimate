/**
 * The emitted worker's cache access, as source: the guard every strategy opens a cache through, the
 * background copy, the offline page read and the sign-out purge.
 *
 * Its own module because `service-worker.ts` is the rest of `sw.js`; it is spliced into the fetch
 * block and reads that block's constants (`PAGES`, `PAGES_PREFIX`, `SCOPE_HEADER`, `STATIC_PAGES`),
 * its `ruleFor`, and `warming` from the activate block. `service-worker-pages.test.ts` runs both modes,
 * `service-worker-copy-order.test.ts` the copies that end out of turn, `service-worker-last-member.test.ts`
 * two members on one device, `service-worker-member-note.test.ts` the same past the end of a worker, and
 * `service-worker-member-told.test.ts` which answers say whose the device is.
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
// The latest ANSWER of those that match. A copy is written when its body has ended, so the order in the
// cache is another one, and two copies can answer one request: one of them varies by less.
const ANSWERED='x-ultimate-answered';
function newest(found){return[...found].sort((a,b)=>a.headers.get(ANSWERED)-b.headers.get(ANSWERED)).pop()}
async function matchPage(c,req){
  const key=pageKey(req);
  // An asset: its address is its content, so no header picks another copy. A module asks with an
  // Origin, and under \`vary: origin\` a copy this worker fetched itself, without one, was a miss.
  if(key===req)return c.match(req,{ignoreVary:true});
  const hit=newest(await c.matchAll(key));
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
  const asked=++asks;
  const visited=(req)=>cn===PRECACHE&&new URL(pageKey(req).url).search!=='';
  return{
    match:async(req)=>(await matchPage(c,req))||(visited(req)?matchPage(await caches.open(PAGES),req):undefined),
    put:async(req,r)=>{
      if(isPrivate(r)||strayed(req,r))return;
      // An old pod's page names files this device does not hold: this build's copy is better, and so is
      // the offline page. An asset (the runtime cache) is named by its content, whoever answers it.
      if(cn!==RUNTIME&&!ours(r))return;
      if(visited(req))return putPage(await caches.open(PAGES),req,r,asked);
      return cn===PAGES?putPage(c,req,r,asked):c.put(pageKey(req),plain(r))
    }
  }
}
// keys() is insertion order and a put re-appends, so the head is the page least recently stored.
// One write at a time: a trim reads keys() and deletes by URL, so a refresh landing between the two
// re-appended a page the trim then deleted — the page just written gone, an older one kept.
const PAGES_MAX=${String(PAGES_CACHE_MAX)};
// The body is read before the queue: one that never ends kept every page visited after it out. So
// copies end in any order, and the page kept is the latest ANSWER's. COPIES is those under way, in
// the order of their answers, and no other: one that lands takes out the earlier ones it replaces.
let paging=Promise.resolve();const COPIES=new Set();
async function putPage(cache,req,r,asked){
  const copy={key:pageKey(req),r,asked,at:++asks};COPIES.add(copy);
  try{
    await r.clone().blob();
    const c=await cache;
    if(!c)return;
    const run=paging.then(()=>putTrim(c,copy));paging=run.catch(()=>{});await run
  }finally{COPIES.delete(copy)}
}
// As a put does: the same page in the same cache (a member's own is told by its scope), asked with
// the same headers, as far as the later answer's Vary names them.
function replaces({key,r},old){
  return key.url===old.key.url&&r.headers.get(SCOPE_HEADER)===old.r.headers.get(SCOPE_HEADER)&&
    ((r.headers.get('vary')||'').match(/[^\\s,]+/g)||[]).every((n)=>key.headers.get(n)===old.key.headers.get(n))
}
async function putTrim(c,copy){
  if(!COPIES.has(copy)||copy.asked<cleared)return;
  // A response of its own, as plain makes one: a redirected copy is a network error to a navigation.
  const{r}=copy;const headers=new Headers(r.headers);headers.set(ANSWERED,copy.at);
  await c.put(copy.key,new Response(r.body,{status:r.status,statusText:r.statusText,headers}));
  for(const old of COPIES){if(old===copy)break;if(replaces(copy,old))COPIES.delete(old)}
  const keys=await c.keys();
  if(keys.length>PAGES_MAX)await Promise.all(keys.slice(0,keys.length-PAGES_MAX).map((k)=>c.delete(k)));
}
function fallbackFor(rule,req){return rule.c==='pages'?()=>pageOffline(req):()=>offlineFallback(req)}
// Requests are numbered as they are ASKED, which is when the cookie went with them. No page asked for
// before the last sign-out, cleared, is kept, whoever is signed in by the time it is answered. From the
// clock on, so that the next worker's numbers are later than those this one leaves in the cache.
let asks=Date.now(),cleared=0;
// Every build's pages cache, and every per-member partition.
async function dropPages(){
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
}
// The app's sign-out.
function clearPages(){cleared=++asks;return dropPages()}`;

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
      if(!isPrivate(r))return putPage(await caches.open(PAGES),req,r,asked);
      // Its own event waits for it, or the browser may stop the worker with the copy half made. No other
      // request does: a private document is usually a stream, and one may never end. The offline read
      // waits for those in KEEPING.
      if(own){
        const copy=putPage(own,req,r,asked).catch(()=>{}).then(()=>KEEPING.delete(copy));KEEPING.add(copy);
        return Promise.all([own,copy])
      }
    }
    await own
  }
}}
const KEEPING=new Set();
// Whose private pages are kept: undefined until this worker knows, null once signed out. since is
// the request the present member is known from, changes how often the device has changed hands.
let member,since=0,changes=0;
const mine=(n)=>!!member&&n===PAGES+'~'+member;
// The browser stops an idle worker after seconds, and may keep a partition it was told to delete. So
// whose the device is stands in the runtime cache as well, which no sign-out empties: noted is what
// it says there. One write at a time, each of whoever it is by then, so the last member's is last.
// With no room for the new name the old one goes: known to nobody, the pages are nobody's.
const WHOSE=SCOPE+'.last-member';
let noting=Promise.resolve(),noted;
function noteMember(){
  return noting=noting.then(async()=>{
    if(noted===member)return;
    const c=await caches.open(RUNTIME);const now=member;
    try{await c.put(WHOSE,new Response(now||''));noted=now}catch(e){noted=undefined;await c.delete(WHOSE)}
  }).catch(()=>{})
}
// For a worker just started. An answer or a sign-out heard meanwhile is newer than the note.
async function recallMember(){
  if(member!==undefined)return;
  try{
    const r=await(await caches.open(RUNTIME)).match(WHOSE);const was=r&&await r.text();
    if(was&&member===undefined)member=noted=was
  }catch(e){}
}
// Null for an answer that names nobody, and for one asked before the present member's: whoever it
// names has left. Else that member's partition, once the others are gone. A copy still under way
// into one of those holds a cache without a name, and ends in nothing.
function partitionOf(scope,asked){
  if(scope===null||scope!==member&&asked<since)return null;
  if(scope!==member)changes++;
  member=scope;since=Math.max(since,asked);
  return(async()=>{
    // First: the browser may refuse to delete, or stop this worker before it has.
    await noteMember();
    const names=await caches.keys();
    await Promise.all(names.filter((n)=>n.startsWith(PAGES+'~')&&!mine(n)).map((n)=>caches.delete(n)));
    return member===scope?caches.open(PAGES+'~'+scope):null
  })()
}
// Every answer the worker hears says who is there: a page never stored, a refusal and a failure too.
// What the browser fetches past the worker says nothing: a POST, an api, a path under NEVER_CACHE it
// did not preload.
function whose(event){
  const asked=++asks;
  return(res)=>{
    const own=FROM_NETWORK.has(res)&&partitionOf(res.headers.get(SCOPE_HEADER),asked);
    if(own)event.waitUntil(own.catch(()=>{}));
    return res
  }
}
// The app's sign-out.
async function clearPages(){
  member=null;changes++;since=cleared=++asks;
  await noteMember();
  await dropPages()
}
/** Offline only: the shared copy, then the most recent member's own copy, then the offline document. */
async function pageOffline(req){
  await soon(warming.then(()=>Promise.all(KEEPING)));
  const shared=await matchPage(await caches.open(PAGES),req);
  if(shared)return shared;
  await recallMember();
  const at=changes;
  for(const n of await caches.keys()){
    if(!mine(n))continue;
    const hit=await matchPage(await caches.open(n),req);
    // The device may have changed hands while the page was looked up, and be the same member's again.
    if(hit&&at===changes)return hit;
  }
  return offlineFallback(req)
}`;

export const pagesCacheSource = (mode: PersonalPages): string =>
  `${mode === 'last-member' ? LAST_MEMBER : NEVER}\n${SHARED}`;
