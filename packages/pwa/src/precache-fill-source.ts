/**
 * The part of the emitted worker that fills the precache: at install, and after a later visit for
 * the entries an install could not have. `service-worker-refill.test.ts` runs the second.
 */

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

/** The first wait between two refills. Each one after it is twice as long, to `REFILL_WAIT_MAX_MS`. */
const REFILL_WAIT_MS = 5 * 60_000;
const REFILL_WAIT_MAX_MS = 24 * 60 * 60_000;

/**
 * `refill()`: `install` runs once per `sw.js`, so an entry an OLD pod answered during a rollout was
 * missing until the next deploy, and the activation had deleted the old build's copy. The offline
 * page is the entry nobody ever asks for online, so a visitor had none.
 *
 * Bounded, because an entry may be missing for good (a 404, a full disk) and each try downloads it
 * again. The wait is written down in the runtime cache: the browser stops an idle worker after
 * seconds, and a wait kept in memory alone would be no wait. Written BEFORE the requests, so a fill
 * the browser cut short counts too, and one whose requests are reset beside a page that is answered.
 * Taken back in one case: no server answered, and the visit was a copy off this device. That is no
 * network, and the first visit with one should not find a wait. This worker still keeps its own.
 */
export function precacheFillSource(): string {
  return `
self.addEventListener('install',(event)=>{
  // Take over as soon as the precache is in: a waiting worker otherwise waits for every tab to close.
  self.skipWaiting();
  event.waitUntil(fill(PRECACHE_MANIFEST));
});
// Mid-rollout an OLD pod may answer: its document is not this build's offline copy. A static host
// stamps nothing, and has one build.
function ours(r){const b=r.headers.get(BUILD_HEADER);return b===null||b===BUILD_ID}
// ONE ENTRY AT A TIME, and a failure costs that entry only. addAll was all-or-nothing: one asset
// answering 404 rejected the install on every deploy, and every visitor stayed on the first worker
// that ever installed. A content-addressed entry (its revision IS its url) that an earlier build's
// cache still holds is copied, not downloaded: a release changes a few files of many. The activation
// deletes that cache, after this. The separator is picked per entry: a url may already carry a query.
// ${PRECACHE_CONCURRENCY} AT A TIME: every entry at once competed with the visitor's first click for the connection.
// Answers whether any server did.
async function earlier(names,url){
  // Of our own precaches alone: what else the origin keeps at this url nobody vouches for.
  for(const n of names){const hit=await (await caches.open(n)).match(new Request(url));if(hit)return hit}
}
async function fill(entries){
  const cache=await caches.open(PRECACHE);
  const older=(await caches.keys()).filter((n)=>n.startsWith(PRECACHE_PREFIX)&&n!==PRECACHE);
  let i=0,answered=false;
  const next=async()=>{
    while(i<entries.length){
      const e=entries[i++];
      try{
        const had=e.revision===e.url&&await earlier(older,e.url);
        if(had){await cache.put(new Request(e.url),had);continue}
        const r=await fetch(new Request(e.url+(e.url.indexOf('?')<0?'?':'&')+'v='+e.revision,{cache:'reload'}));
        answered=true;
        if(r.ok&&ours(r))await cache.put(new Request(e.url),plain(r));
      }catch(err){}
    }
  };
  await Promise.all(Array.from({length:${PRECACHE_CONCURRENCY}},next));
  return answered
}
// The entries the install could not have, after a visit this build answered. The first try is at
// once, the next after ${REFILL_WAIT_MS / 60_000} minutes, then twice as long each time, to a day.
let refillAt=0;
async function refill(online){
  const now=Date.now();
  if(now<refillAt)return;
  refillAt=now+${REFILL_WAIT_MS};
  const have=new Set((await (await caches.open(PRECACHE)).keys()).map((r)=>r.url));
  const missing=PRECACHE_MANIFEST.filter((e)=>!have.has(new Request(e.url).url));
  if(missing.length===0){refillAt=Infinity;return}
  const notes=await caches.open(RUNTIME);const key=new Request(SCOPE+'.precache-refill');
  const write=(at,wait)=>notes.put(key,new Response(JSON.stringify([at,wait])));
  const note=await notes.match(key);
  const [at,wait]=note?JSON.parse(await note.text()):[0,0];
  // A clock set back since is no reason to wait longer.
  if(now>=at&&now<at+wait){refillAt=at+wait;return}
  const following=Math.min(wait*2||${REFILL_WAIT_MS},${REFILL_WAIT_MAX_MS});
  await write(now,following);
  if(await fill(missing)||online)refillAt=now+following;
  else await write(at,wait);
}
// A response that followed a redirect answers a \`follow\` request only, and a navigation's mode is
// \`manual\`: stored as fetched, a precached or warmed document was a network error to the tab that
// navigated to it offline. Stored as a response of its own, with the same body, status and headers.
function plain(r){return r.redirected?new Response(r.body,{status:r.status,statusText:r.statusText,headers:r.headers}):r}`.trim();
}
