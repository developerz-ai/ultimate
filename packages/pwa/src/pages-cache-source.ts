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
// No header of the request's is on it: a cache keeps copies apart by the headers their \`Vary\` names, and
// with none on any key a put takes the place of the copy before. Never an asset's.
function pageKey(req){
  const url=new URL(req.url);const rule=ruleFor(url);
  if(!rule||rule.a)return req;
  const path=url.pathname.replace(/\\/$/,'')||'/';
  return new Request(url.origin+path+(STATIC_PAGES.has(rule.p)?'':url.search))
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
  return c.match(new Request(url.origin+url.pathname+'/'+url.search))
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
      if(cn===RUNTIME)return c.put(req,plain(r));
      return cn===PRECACHE&&!visited(req)?putPage(c,req,r,asked,true):putPage(await opened(),req,r,asked)
    }
  }
}
// keys() is insertion order and a put re-appends, so the head is the page least recently stored.
// One write at a time: a trim reads keys() and deletes by URL, so a refresh landing between the two
// re-appended a page the trim then deleted — the page just written gone, an older one kept.
const PAGES_MAX=${String(PAGES_CACHE_MAX)};
// The body is read before the queue: one that never ends kept every page visited after it out. So
// copies end in any order, and a page has ONE, the latest ANSWER's. COPIES is those under way, in the
// order of their answers, and no other: one that lands takes out the earlier ones of its page.
let paging=Promise.resolve();const COPIES=new Set();
async function putPage(cache,req,r,asked,shipped){
  const copy={key:pageKey(req),r,asked,shipped};COPIES.add(copy);
  try{
    await r.clone().blob();
    const c=await cache;
    if(!c)return;
    const run=paging.then(()=>putTrim(c,copy));paging=run.catch(()=>{});await run
  }finally{COPIES.delete(copy)}
}
// The same page in the same cache: a member's own is told by its scope.
const pageOf=({key,r})=>key.url+' '+r.headers.get(SCOPE_HEADER);
async function putTrim(c,copy){
  if(!COPIES.has(copy)||copy.asked<cleared)return;
  // One step, in which the copy before goes as this one is there: with no room for it, that one stays.
  // plain (the install block's): a redirected copy is a network error to a later navigation.
  await c.put(copy.key,plain(copy.r));
  for(const old of COPIES){if(old===copy)break;if(pageOf(old)===pageOf(copy))COPIES.delete(old)}
  if(copy.shipped)return;
  const keys=await c.keys();
  if(keys.length>PAGES_MAX)await Promise.all(keys.slice(0,keys.length-PAGES_MAX).map((k)=>c.delete(k)));
}
function fallbackFor(rule,req){return rule.c==='pages'?()=>pageOffline(req):()=>offlineFallback(req)}
// Requests are numbered as they are ASKED, which is when the cookie went with them. No page asked for
// before the last sign-out, cleared, is kept, whoever is signed in by the time it is answered.
let asks=0,cleared=0;
// Every build's pages cache, and every per-member partition. The browser may take its time: a page
// asked for since the sign-out goes into a cache opened after it, never into one on its way out. Two
// sign-outs at once end one after the other, and clearing is the end of the last.
let clearing=Promise.resolve();
// Over when every deletion is, refused or not; then a refusal is passed on.
async function remove(names){
  for(const d of await Promise.allSettled(names.map((n)=>caches.delete(n))))if(d.status==='rejected')throw d.reason
}
const opened=()=>clearing.then(()=>caches.open(PAGES));
function dropPages(before){
  const first=clearing,dropped=(async()=>{
    await first;await before;
    const names=await caches.keys();
    await remove(names.filter((n)=>n.startsWith(PAGES_PREFIX)))
  })();
  clearing=dropped.catch(()=>{});return dropped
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
// while online — and is kept only in its principal's own partition, which offline alone reads.
// One principal's ANSWER wipes every other partition. clear-pages empties them.
function openCache(cn){return cn===PAGES?Promise.resolve(pagesCache()):caches.open(cn).then((c)=>guarded(c,cn))}
function pagesCache(){const asked=++asks;return{
  match:async(req)=>matchPage(await caches.open(PAGES),req),
  put:async(req,r)=>{
    // Whose it is, before whether it is kept: a copy that fails, or is not made, says it as well.
    const theirs=present(r.headers.get(SCOPE_HEADER),asked);
    if(!strayed(req,r)&&ours(r)){
      if(!isPrivate(r))return putPage(await opened(),req,r,asked);
      // Its own event waits for it, or the browser may stop the worker with the copy half made. No other
      // request does: a private document is usually a stream, and one may never end. The offline read
      // waits for those in KEEPING.
      if(theirs){
        const after=clearing,own=theirs.then((n)=>n&&after.then(()=>caches.open(n)));
        const copy=putPage(own,req,r,asked).catch(()=>{}).then(()=>KEEPING.delete(copy));KEEPING.add(copy);
        return Promise.all([own,copy])
      }
    }
    await theirs
  }
}}
const KEEPING=new Set();
// Whose private pages are kept: undefined until this worker knows, null once signed out. since is the
// request the present member is known from, home the name of the cache of their pages, as a promise.
let member,since=0,home,failed=false;
// The browser stops an idle worker after seconds, so that name stands in the runtime cache as well,
// which no sign-out empties. Known to nobody, the pages are nobody's.
const WHOSE=SCOPE+'.last-member';
async function noted(){
  try{const r=await(await caches.open(RUNTIME)).match(WHOSE);return r?await r.text():''}catch(e){return''}
}
// Answers the name once it is written down, else '': pages of a member the next worker could not know
// are nobody's in this one too. The note that stands there goes, and the member's next answer tries again.
async function note(name){
  try{await(await caches.open(RUNTIME)).put(WHOSE,new Response(name));return name}catch(e){failed=true}
  try{await(await caches.open(RUNTIME)).delete(WHOSE)}catch(e){}
  return''
}
// On its own, whatever became of the note: each of the two alone keeps the pages of before unread.
async function sweep(name){
  try{
    const names=await caches.keys();
    await remove(names.filter((n)=>n.startsWith(PAGES+'~')&&n!==name))
  }catch(e){failed=true}
}
// The device changes hands, ONCE for every answer that says so, and one change after the other. The
// name is new each time, also for a member who was here before: the browser may keep a cache it was
// told to delete, and nobody is shown one of an earlier time. What failed is done again with the
// member's next answer; a worker just started goes on with the cache that is noted, if it is theirs.
function arrive(scope){
  const before=home;member=scope;failed=false;
  return home=(async()=>{
    const prior=before?await before:await noted();
    const own=PAGES+'~'+scope;
    // The note first: the browser may refuse to delete, or stop this worker before it has.
    const name=scope&&prior.slice(0,prior.lastIndexOf('~'))===own?prior:
      await note(scope?own+'~'+Math.random():'');
    await sweep(name);
    return name
  })()
}
// Null for an answer that names nobody, and for one asked before the present member's: whoever it
// names has left. Else the name of that member's cache, once the others are gone. A copy still under
// way into one of those ends in nothing.
function present(scope,asked){
  if(scope===null||scope!==member&&asked<since)return null;
  if(scope!==member||failed)arrive(scope);
  since=Math.max(since,asked);
  return home
}
// Every answer the worker hears says who is there: a page never stored, a refusal and a failure too.
// What the browser fetches past the worker says nothing: a POST, a script's request to an api, a path
// under NEVER_CACHE. A navigation it preloaded is heard, wherever it goes.
function whose(event){
  const asked=++asks;
  return(res)=>{
    const theirs=FROM_NETWORK.has(res)&&present(res.headers.get(SCOPE_HEADER),asked);
    if(theirs)event.waitUntil(theirs);
    return res
  }
}
// The app's sign-out.
function clearPages(){
  since=cleared=++asks;
  return dropPages(arrive(null))
}
/** Offline only: the shared copy, then the most recent member's own copy, then the offline document. */
async function pageOffline(req){
  await soon(warming.then(()=>Promise.all(KEEPING)));
  const shared=await matchPage(await caches.open(PAGES),req);
  if(shared)return shared;
  // A worker just started has the note alone, and writes it again before it goes by it: on a disk that
  // takes nothing now, the note may be of a member who has left.
  if(!home)home=noted().then((n)=>n&&note(n));
  const at=home,name=await at;
  const hit=name&&await matchPage(await caches.open(name),req);
  // The device may have changed hands while the page was looked up.
  return hit&&at===home?hit:offlineFallback(req)
}`;

export const pagesCacheSource = (mode: PersonalPages): string =>
  `${mode === 'last-member' ? LAST_MEMBER : NEVER}\n${SHARED}`;
