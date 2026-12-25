// The inline script the harness page runs BEFORE the island's chunk: the sealed network, the
// pinned clock and the readiness signal. A classic `<script>` in `<head>` evaluates before any
// module script, which is the only ordering in which a component's first `fetch` can be caught.
//
// A string and not a module, deliberately: this runs in the browser and the CLI has no bundler in
// the path that serves a page. `@ultimat3/testing`'s `sealNetwork()` patches THIS process's
// `globalThis.fetch` and cannot reach the page's realm.

import { encodeRecordEnvelope, RECORDS_HEADER } from '@ultimat3/core';
import type { IslandRouteStub } from '@ultimat3/testing';

/**
 * Consecutive animation frames with an unchanged activity counter before a page is called ready.
 * QUIET, never zero in flight: a state whose fixture is deliberately `pending` has a request that
 * never settles, so waiting for zero hangs forever — and a fixed sleep photographs whatever a slow
 * machine had painted by then.
 */
export const QUIET_FRAMES = 3;

/** The one global the CLI reads back. Namespaced so an app's own page state can never collide. */
export const HARNESS_GLOBAL = '__xShot';

/**
 * Embedded as a JS string literal, so `<` is escaped: a `</script` anywhere inside a stub body
 * would otherwise end the tag and the rest of the page would be parsed as markup. Escaping the
 * character rather than the sequence is the total form — there is no second spelling of it.
 */
const embed = (value: unknown): string => JSON.stringify(value ?? null).replaceAll('<', '\\u003c');

/**
 * A stub as the page script answers it: `records` becomes the envelope core's own
 * `encodeRecordEnvelope` builds, behind core's own `RECORDS_HEADER` — the server's two halves,
 * never a second spelling of either in the browser string below (#683).
 */
const wireStub = (stub: IslandRouteStub): unknown => {
  const { respond } = stub;
  if (respond.kind !== 'records') return stub;
  return {
    match: stub.match,
    respond: {
      kind: 'json',
      ...(respond.status === undefined ? {} : { status: respond.status }),
      body: encodeRecordEnvelope(respond.data, respond.records, respond.removed),
      headers: { [RECORDS_HEADER]: '1' },
    },
  };
};

export interface HarnessScriptOptions {
  readonly stubs: readonly IslandRouteStub[];
  /** The frozen instant, with an explicit offset — the manifest's `now`. */
  readonly now: string;
  /** The IANA zone every unzoned `Intl.DateTimeFormat` in the page is given. */
  readonly timeZone: string;
  /** The state names an `until`: no frame counts as quiet before the probe says that it holds. */
  readonly waits?: boolean | undefined;
}

/**
 * The seal. Four egress surfaces, and an unmatched request on any of them REJECTS while recording
 * itself: a component whose fetch quietly hangs paints its own loading branch, and the picture then
 * shows a fixture gap dressed up as a real component state.
 *
 * `activity` counts a request STARTING and a request SETTLING, which is what lets readiness be
 * "nothing changed for N frames" rather than "nothing is in flight" — the second is unreachable for
 * a `pending` fixture, which is a state an author declares on purpose.
 */
const sealScript = (stubs: readonly IslandRouteStub[]): string => `
var W=window.${HARNESS_GLOBAL};var STUBS=${embed(stubs.map(wireStub))};
function bump(){W.activity+=1}
function stubFor(method,path){var k=method.toUpperCase()+' '+path;
for(var i=0;i<STUBS.length;i+=1){if(k.indexOf(STUBS[i].match)===0)return STUBS[i].respond}
W.unstubbed.push(k);return null}
// Pathname AND query: the vocabulary says a stub's \`match\` is a PREFIX, so \`'GET /api/quota'\`
// catching \`/api/quota?window=day\` is a property of the key carrying the query, not of the match.
function pathOf(url){try{var u=new URL(url,location.href);return u.pathname+u.search}catch(e){return String(url)}}
function refuse(k){return new Error('x shot: no stub answers '+k+' — declare it in the state\\'s routes')}
function answer(respond,k){
if(respond===null)return Promise.reject(refuse(k));
if(respond.kind==='pending')return new Promise(function(){});
if(respond.kind==='offline')return Promise.reject(new TypeError('x shot: offline fixture for '+k));
var h=Object.assign({'content-type':'application/json'},respond.headers||{});
return Promise.resolve(new Response(JSON.stringify(respond.body===undefined?null:respond.body),
{status:respond.status||200,headers:h}))}
window.fetch=function(input,init){
var url=typeof input==='string'?input:(input&&input.url)||String(input);
var method=(init&&init.method)||(typeof input==='object'&&input&&input.method)||'GET';
var path=pathOf(url);var k=method.toUpperCase()+' '+path;
var respond=stubFor(method,path);bump();
return answer(respond,k).then(function(r){bump();return r},function(e){bump();throw e})};
// A socket or an event stream needs no stub, because a SNAPSHOT of an island does not need a
// LIVE one: every state's fixture already rides \`props\`/\`routes\`, so the component's own
// realtime layer has nothing to tell it that the fetch/XHR seal does not already say. Refusing
// the construction outright — as this did until the defect that made every live island
// unphotographable — fails a component for opening a channel whose data this harness was never
// asked to carry, in EVERY state, because \`mount()\` dials it unconditionally.
//
// So the stand-in is INERT rather than refused: no real dial, no network, no message and no error
// ever delivered. \`close()\`/\`send()\` are no-ops. Recorded on \`W.sockets\`, never on
// \`W.unstubbed\` — a real unanswered fetch still fails the run (the refusal above is unchanged),
// but a socket a component merely opened and heard nothing from is not the same fact as a request
// nobody stubbed, and \`stateShotOk\` must not conflate the two; neither field is hidden from the
// verdict, both ride \`--json\` plainly, so this is not a candidate for \`ISLAND_BLIND_SPOTS\` —
// that list is for a fact a PICTURE cannot show, and a socket's inertness is a fact this JSON
// already states.
//
// \`readyState\` DOES leave CONNECTING, on a zero-delay timer, once: a component whose \`mount()\`
// awaits the socket's own \`open\` before it renders anything — never true of the reference app's
// \`LiveClient\`, whose \`connect()\` registers callbacks and returns, but not a fact this harness
// may assume of every app — would otherwise hang the mount forever, trading one impossible
// \`X_SHOT_ISLAND_UNSTUBBED_REQUEST\` fix for an unreachable \`--settle\` deadline, the same defect
// under a different name. So \`onopen\`/an \`'open'\` listener fires exactly once; \`onmessage\` and
// \`onerror\` never do, because this is a channel that opened and then heard nothing, not one that
// received data no fixture could have supplied.
function inertSocket(kind,url){
W.sockets.push(kind+' '+url);
var listeners={};
var self={
readyState:0,url:String(url),
addEventListener:function(type,fn){(listeners[type]=listeners[type]||[]).push(fn)},
removeEventListener:function(type,fn){var l=listeners[type];if(!l)return;
var i=l.indexOf(fn);if(i>=0)l.splice(i,1)},
dispatchEvent:function(){return true},
send:function(){},
close:function(){},
onopen:null,onmessage:null,onerror:null,onclose:null};
setTimeout(function(){
self.readyState=1;
var ev={type:'open',target:self};
if(typeof self.onopen==='function')self.onopen(ev);
var handlers=listeners['open'];
if(handlers)for(var i=0;i<handlers.length;i+=1)handlers[i](ev)},0);
return self}
window.WebSocket=function(url){return inertSocket('WS',url)};
window.WebSocket.CONNECTING=0;window.WebSocket.OPEN=1;
window.WebSocket.CLOSING=2;window.WebSocket.CLOSED=3;
window.EventSource=function(url){return inertSocket('SSE',url)};
window.EventSource.CONNECTING=0;window.EventSource.OPEN=1;window.EventSource.CLOSED=2;
var RealXHR=window.XMLHttpRequest;
window.XMLHttpRequest=function(){var xhr=new RealXHR();var open=xhr.open;
xhr.open=function(method,url){W.unstubbed.push(String(method).toUpperCase()+' '+pathOf(url));
return open.apply(xhr,arguments)};return xhr};
// Nothing here serves a service worker, and one an earlier page registered would answer requests
// this seal never sees. A no-op registration keeps a component that asks from throwing.
if(navigator.serviceWorker)navigator.serviceWorker.register=function(){return Promise.resolve(undefined)};
`;

/**
 * The clock, pinned in both halves. A harness that freezes the INSTANT and leaves the zone ambient
 * renders `12:00` on one machine and `14:00` on the next, and the review diff then reports a
 * component change that never happened — so the zone is filled in for every `Intl.DateTimeFormat`
 * built without one, and the instant replaces the argumentless `new Date()`.
 *
 * `toLocaleString` on a Date is NOT covered: it reaches the engine's own Intl and not this global.
 * The framework's rule is that no date is formatted without an explicit `timeZone`, so a component
 * obeying it is pinned; one that does not is a blind spot the verdict names rather than hides.
 */
const clockScript = (now: string, timeZone: string): string => `
var FIXED=${embed(Date.parse(now))};var ZONE=${embed(timeZone)};
class ShotDate extends Date{constructor(){if(arguments.length===0)super(FIXED);else super(...arguments)}
static now(){return FIXED}}
window.Date=ShotDate;
var RealDTF=Intl.DateTimeFormat;
function zoned(options){return options&&options.timeZone?options:Object.assign({},options,{timeZone:ZONE})}
function ShotDTF(locales,options){return new RealDTF(locales,zoned(options))}
ShotDTF.prototype=RealDTF.prototype;
ShotDTF.supportedLocalesOf=RealDTF.supportedLocalesOf.bind(RealDTF);
Intl.DateTimeFormat=ShotDTF;
`;

/**
 * Ready is quiet, not idle. Fonts first — a picture taken mid-swap photographs the fallback face —
 * then `QUIET_FRAMES` consecutive frames in which nothing started and nothing settled, counted only
 * once the island has MOUNTED or FAILED (#474): an `idle` island mounts in idle time, after frames
 * that were quiet only because nothing had started yet. A page with no island host is not waited on.
 *
 * Two more things are waited for after the mount (#1883): the state's `until`, because a timer is
 * not activity, and any font still loading, because one only the component's own text asks for
 * starts after the first wait. Either one coming back takes `ready` back. A failed mount waits for
 * neither.
 */
const readyScript = `
var last=-1;var still=0;
function answered(){var h=document.querySelector("[data-x-island]");
if(!h||h.hasAttribute("data-x-failed"))return true;
return h.hasAttribute("data-x-mounted")&&W.reached&&!(document.fonts&&document.fonts.status==="loading")}
function waiting(){if(answered())return false;still=0;W.ready=false;return true}
W.reach=function(yes){W.reached=yes;waiting()};
function tick(){var seen=W.activity;
if(!waiting()){if(seen===last)still+=1;else still=0}
last=seen;if(still>=${QUIET_FRAMES})W.ready=true;
requestAnimationFrame(tick)}
(document.fonts?document.fonts.ready:Promise.resolve()).then(function(){requestAnimationFrame(tick)});
`;

/** The whole prelude, in the one order that works: state, seal, clock, then the readiness watch. */
export function harnessScript(options: HarnessScriptOptions): string {
  return [
    `window.${HARNESS_GLOBAL}={harness:true,activity:0,ready:false,reached:${options.waits !== true},unstubbed:[],sockets:[]};`,
    sealScript(options.stubs),
    clockScript(options.now, options.timeZone),
    readyScript,
  ].join('\n');
}

/**
 * What the CLI evaluates before every capture, as one expression — `CdpPageLike.evaluate` takes
 * the string form only. Every clause is a fact a picture cannot carry: a host that never attached,
 * a mount that rejected, a box of zero pixels, a box holding nothing, a request nobody stubbed.
 *
 * `selector` is the crop target the manifest declared; the island's own host element when absent.
 */
/**
 * What an island shows OUTSIDE its own box while a state is open: a combobox's listbox, a menu, a
 * popover or a dialog — often portalled to `<body>`, so no descendant walk would find it. The crop
 * is the union of the target's box and every visible match, so an `open` state photographs open.
 * `:popover-open` is last and dropped on an engine that cannot parse it.
 */
export const POPUP_SELECTOR =
  '[role=listbox],[role=menu],[role=dialog],[role=alertdialog],[role=tooltip],dialog[open],:popover-open';

export const readinessProbe = (selector: string, reached?: boolean): string =>
  `(function(){var W=window.${HARNESS_GLOBAL}||{};` +
  // A page served by an `x dev` older than `until` has no `reach`: `settleReadiness` alone waits.
  (reached === undefined ? '' : `if(W.reach)W.reach(${reached});`) +
  'var host=document.querySelector("[data-x-island]");' +
  `var box=document.querySelector(${JSON.stringify(selector)})||host;` +
  'var r=box?box.getBoundingClientRect():{width:0,height:0,x:0,y:0};' +
  // The frame: the box grown to every open popup the page shows, in the same viewport coordinates.
  'var fl=r.x,ft=r.y,fr=r.x+r.width,fb=r.y+r.height,ps=[];' +
  `try{ps=document.querySelectorAll(${JSON.stringify(POPUP_SELECTOR)})}` +
  `catch(e){ps=document.querySelectorAll(${JSON.stringify(POPUP_SELECTOR.replace(',:popover-open', ''))})}` +
  'for(var i=0;box&&i<ps.length;i++){var s=getComputedStyle(ps[i]);' +
  'if(s.display==="none"||s.visibility==="hidden")continue;var q=ps[i].getBoundingClientRect();' +
  'if(q.width===0||q.height===0)continue;fl=Math.min(fl,q.x);ft=Math.min(ft,q.y);' +
  'fr=Math.max(fr,q.x+q.width);fb=Math.max(fb,q.y+q.height)}' +
  'return{harness:W.harness===true,ready:W.ready===true,' +
  'unstubbed:(W.unstubbed||[]).slice(),' +
  // Recorded beside `unstubbed`, never merged into it: a socket a component opened and never
  // heard back from is not the same fact as a request nobody stubbed, and `stateShotOk` reads
  // neither — a component may legitimately hold an open, silent channel in a state that is
  // otherwise clean.
  'sockets:(W.sockets||[]).slice(),' +
  'attached:host!==null&&document.body.contains(host),' +
  'mounted:host!==null&&host.hasAttribute("data-x-mounted"),' +
  'failed:host&&host.hasAttribute("data-x-failed")?host.getAttribute("data-x-failed"):null,' +
  // Children OR text: a component that renders one text node has painted, and one that mounted
  // and rendered nothing is the silence a non-zero box would otherwise read as success.
  'filled:box?(box.children.length>0||(box.textContent||"").trim().length>0):false,' +
  'box:{x:Math.round(r.x),y:Math.round(r.y),width:Math.round(r.width),height:Math.round(r.height)},' +
  'frame:{x:Math.round(fl),y:Math.round(ft),width:Math.round(fr-fl),height:Math.round(fb-ft)},' +
  // The box is VIEWPORT coordinates — what `getBoundingClientRect()` answers — and a capture clip
  // is PAGE coordinates. They agree only while the page is at the origin, which is the one case a
  // harness happens to be in and is not a rule anything enforces: a state whose component sits
  // below the fold scrolls, and a clip taken from the raw rect then crops the wrong band with
  // nothing to report it. The offset is returned rather than added here so `box` keeps meaning
  // exactly what the verdict already publishes.
  'scroll:{x:Math.round(window.scrollX||0),y:Math.round(window.scrollY||0)},' +
  // Content wider or taller than the box it sits in. The same round trip the readiness answer
  // already costs, because a second probe would be a second moment — and a fact measured after the
  // shutter is a fact about a different page. RECORDED, never gating: `stateShotOk` reads neither.
  'overflow:{x:box?box.scrollWidth>box.clientWidth:false,y:box?box.scrollHeight>box.clientHeight:false},' +
  // The document's own extent, which is what a crop margin is clamped against. Read here rather
  // than assumed from the viewport: the page is what a capture clip's coordinates are in, and a
  // margin running off it asks for a rectangle no content is at.
  'page:{width:Math.round(document.documentElement.scrollWidth),' +
  'height:Math.round(document.documentElement.scrollHeight)}};})()';

/**
 * A state's `until`, asked from outside: evaluated by the page itself it would need `eval`, which
 * the page's content policy reports. `true` and `false` come back as they are and anything else as
 * its text, so a refusal can say that the expression answered an element and not `true`.
 */
export const untilExpression = (until: string): string =>
  `(function(){var v=(\n${until}\n);return v===true||v===false?v:String(v).slice(0,80)})()`;
