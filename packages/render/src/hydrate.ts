/**
 * The four hydration strategies, emitted as a per-island directive. `never` emits no
 * script tag and no runtime at all — that is what keeps the `site/` baseline at 0kb.
 * `interaction` replays the event that triggered the load, so a click during the fetch is
 * answered instead of swallowed.
 */

import type { HydrateStrategy } from '@ultimat3/core';
import { escapeHtml, HYDRATE_STRATEGIES } from '@ultimat3/core';
import { escapeJsonContent } from './html';
import { ISLAND_HOLD_ATTRIBUTES, RUNTIME_HOLD } from './island-hold';
import { ISLAND_EDITED_PROPERTY } from './island-mount';

export interface IslandDirective {
  /** Unique per INSTANCE: two of the same island on a page need two prop bags to find. */
  readonly islandId: string;
  /**
   * The client entry this instance came from — the unit a bundle is measured in and a budget
   * counts. Optional only because it arrived after `islandId`; `island()` always sets it.
   */
  readonly moduleId?: string;
  readonly strategy: HydrateStrategy;
  /** Build-id-immutable module URL for this island's chunk. */
  readonly entry: string;
  /** Serialized props; must be JSON. */
  readonly props?: Readonly<Record<string, unknown>>;
  /** Events replayed for `interaction`. */
  readonly events?: readonly string[];
  /** `rootMargin` for `visible`. */
  readonly rootMargin?: string;
  /**
   * The server markup must not paint before the island mounts (`island-hold.ts`, #506): hidden
   * from its first byte, booted at once, revealed by the mount or the cap. Never on `never`.
   */
  readonly hold?: boolean;
}

export const DEFAULT_REPLAY_EVENTS = ['click', 'input', 'change', 'submit', 'keydown'] as const;

/**
 * How long `idle` waits before hydrating anyway. Exported because a second reader exists and it
 * has to agree: `x shot` leaves the page alone for this long before it photographs it, and a
 * settle shorter than this timeout reports an unhydrated page for one that hydrates perfectly.
 * The runtime string below interpolates it — two copies of one number is the drift axiom 2 refuses.
 */
export const IDLE_HYDRATE_TIMEOUT_MS = 2_000;

/**
 * Set by the runtime when the island's `mount()` RESOLVED. `el.__x` is set when `import()` is
 * called, so it answers "the chunk was requested" and nothing more — three facts (declared,
 * importing, running) had two observables between them, and the missing one is the half that gates.
 */
export const ISLAND_MOUNTED_ATTRIBUTE = 'data-x-mounted';

/**
 * Set by the runtime when `mount()` REJECTED, to the error's message, or when the chunk never
 * arrived: to the status the server refused it with (`404`), else to the import's message. A failed
 * island and one still loading are the two states an agent most needs to tell apart, and with a success marker alone
 * they are the same absence.
 */
export const ISLAND_FAILED_ATTRIBUTE = 'data-x-failed';

/**
 * The island's markup wrapper. `never` gets attributes only, so the HTML is inert and the
 * runtime below is never emitted for that island.
 */
export function emitIslandAttributes(directive: IslandDirective): string {
  // `html.ts`'s escaper, not raw interpolation: a `"` in any of these values closes the attribute
  // and the rest of the string is markup. Author-controlled today — which is why it costs nothing
  // to route through the ONE escaper now, rather than after a build id or a prop-derived margin
  // starts carrying something the author did not type.
  const attr = (name: string, value: string): string => `${name}="${escapeHtml(value)}"`;
  const attrs = [
    attr('data-x-island', directive.islandId),
    attr('data-x-hydrate', directive.strategy),
  ];
  if (directive.strategy !== 'never') {
    attrs.push(attr('data-x-entry', directive.entry));
    if (directive.rootMargin !== undefined) {
      attrs.push(attr('data-x-margin', directive.rootMargin));
    }
    if (directive.events !== undefined && directive.events.length > 0) {
      attrs.push(attr('data-x-events', directive.events.join(' ')));
    }
    // A constant, so it needs no escaper — and nothing a caller supplies reaches it.
    if (directive.hold === true) attrs.push(ISLAND_HOLD_ATTRIBUTES);
  }
  return attrs.join(' ');
}

/**
 * Props travel as a typed JSON script tag, never as an attribute (quoting hazards). The body is
 * escaped by `html.ts`'s one JSON escaper — this file had its own partial copy, and a second
 * escaper is how one of them ends up missing a character.
 */
export function emitIslandProps(directive: IslandDirective): string {
  if (directive.props === undefined || directive.strategy === 'never') return '';
  return (
    // The id goes through the SAME escaper every other attribute in this file does. Safe today —
    // `islandModuleId` reduces to `[a-z0-9-]` — which is exactly why it costs nothing to route it
    // now, rather than after an id starts being derived from something an author did not type.
    `<script type="application/json" data-x-props="${escapeHtml(directive.islandId)}">` +
    `${escapeJsonContent(JSON.stringify(directive.props))}</script>`
  );
}

/** Strategies that need runtime support. `never` is absent by construction. */
export function requiredStrategies(
  directives: readonly IslandDirective[],
): ReadonlySet<Exclude<HydrateStrategy, 'never'>> {
  const set = new Set<Exclude<HydrateStrategy, 'never'>>();
  for (const directive of directives) {
    if (directive.strategy !== 'never') set.add(directive.strategy);
  }
  return set;
}

// `el.__x` holds the boot PROMISE, not a boolean flag: it is still "already booting" for the
// once-only guard, and a second caller now waits for the same mount instead of being handed a
// resolved promise. As a flag, a second click during the chunk's load short-circuited to
// `Promise.resolve()`, and the interaction runtime flushed its replay queue into an island that
// had not mounted — the events went to nothing and the listeners were already removed.
//
// The mount markers are what make the boot promise's OUTCOME readable from the DOM — by `x shot`,
// by an app's own test, by a human in devtools. `el.__x` exists from the moment `import()` is
// called, so it cannot tell a chunk that is still downloading from one whose `mount()` threw.
// The rejection handler rethrows: swallowing it would resolve `el.__x`, and the interaction
// runtime below would then flush its replay queue into an island that never mounted — the bug
// `el.__x`-as-a-promise was introduced to fix, reintroduced one layer further out.
//
// The props are the script INSIDE this wrapper (`render-walk.ts` emits it as a child), never the
// first one in the document carrying the id: an id is `<moduleId>-<instance>` per RENDER, so the
// page under a modal and the modal's document both hold `like-1`, and so does an island carried
// across a swap (`data-x-persist`). A script loose in the document — a hand-assembled page —
// is still read by id, and one that sits in another island's wrapper is that island's.
//
// `el.__r`: the chunk never ARRIVED, so nothing of the island ran and the next `boot` asks again.
// A dropped connection is not the page's end; without it one failed request left the island dead
// until a reload. A visitor asks (a press, a scroll back into view), and the runtime asks by itself:
// an island that draws nothing until it is used, a palette or a toast region, has nothing to press.
// A `mount()` that threw is not run again.
//
// `look` asks for the entry's own answer first, one to three seconds later: an import says only that
// it failed, and a limit says in `retry-after` when it lets go (no header is `null`, a date is `NaN`:
// no wait). The answer decides:
//   nobody, or a 5xx    the server is away, as in a restart: look again, after a pause twice as long,
//                       up to 16 to 48 s. Asked once and no more, an island whose script was on its
//                       way when a deploy began stayed dead behind a server that was back.
//   a refusal (4xx)     import once and leave it: a chunk a deploy took away is a 404 for good. The
//                       failure marker then holds the status, so a stylesheet can tell an island that
//                       is gone from one that is waited for: the banner that offers the reload is an
//                       island too, and a script of its own could be the one that is missing.
//   the file            import; failed all the same, the connection broke again or a chunk it imports
//                       is the one missing (the browser asks for that one again too): three more
//                       looks, which `el.__a` counts.
// `ws` holds who waits for which script, so a list of forty islands is ONE question and one timer,
// however long the server is away. Every pause is random, or all the pages a restart cut off would
// knock together.
//
// Every byte here is on every page with an island, so the text is written short: arrows, spreads and
// `NodeList.forEach`, which a browser that runs `type="module"` has.
//
// `el.__x` resolves to whatever `mount()` returned. An island's `mount` may return `() => void`,
// its disposer (Solid's `render` answers one); the runtime keeps it there and
// `@ultimat3/testing`'s `mountIsland` calls it on dispose. Nothing here ever calls it.
//
// First of all, once per tab: a field that hears a TRUSTED `input` or `change` is marked, and
// `mountOver` carries a marked one alone into the live island. A value the browser restored on Back
// fires neither, and is nobody's edit.
const RUNTIME_PRELUDE = `
self.${ISLAND_EDITED_PROPERTY}||(self.${ISLAND_EDITED_PROPERTY}=1,['input','change'].forEach(n=>addEventListener(n,v=>{if(v.isTrusted)v.target.${ISLAND_EDITED_PROPERTY}=1},true)));
function boot(el){var e=el.getAttribute('data-x-entry');
if(!e)return Promise.resolve();if(el.__x&&!el.__r)return el.__x;el.__r=0;
var p=el.querySelector(':scope>script[data-x-props]');
if(!p&&(p=document.querySelector('script[data-x-props="'+el.getAttribute('data-x-island')+'"]'))&&p.closest('[data-x-island]'))p=0;
p=JSON.parse(p&&p.textContent||'{}');
return el.__x=import(e).then(m=>m.mount(el,p),x=>{el.__r=1;ask(el,e);throw x}).then(
r=>{el.removeAttribute(F);el.setAttribute('${ISLAND_MOUNTED_ATTRIBUTE}','');return r},
x=>{el.setAttribute(F,el.__r&&el.__a>9?el.__a:x&&x.message||'1');throw x})}
var F='${ISLAND_FAILED_ATTRIBUTE}',ws={};
function ask(el,e){el.__a>3||(el.__a=-~el.__a,ws[e]?ws[e].push(el):look(e,1,0,ws[e]=[el]))}
function look(e,w,s,q){setTimeout(()=>{q.some(l=>l.__r)?fetch(e).then(r=>{
s=r.headers.get('retry-after')*1e3||0;if(r.status>499)throw s;
setTimeout(()=>{ws[e]=0;q.forEach(l=>{r.ok||(l.__a=r.status);boot(l).catch(()=>{})})},s)
}).catch(s=>look(e,w<16?w*2:w,+s||0,q)):ws[e]=0},s+w*(1e3+2e3*Math.random()))}
function each(s,f){document.querySelectorAll(s).forEach(el=>el.__v||f(el,el.__v=1))}
`.trim();
// `each` visits an island root ONCE per tab (`el.__v`): the client router (`navigation-swap.ts`)
// re-runs this same runtime over every body it swaps in, and an island it carried across
// (`data-x-persist`) must not get a second `catchUp` — its listeners would replay every later click
// twice. One bootstrap path, safe to run again, instead of a second mount API for the router.
// `boot` rethrows, so every runtime below has to terminate the chain it starts or
// the page reports an unhandled rejection for a failure it already recorded on the element.

// `idle` hydrates on the browser's schedule, not the visitor's, so its server-rendered controls
// are pressable for the idle wait plus the chunk's download — up to IDLE_HYDRATE_TIMEOUT_MS and
// more. A press in that window reached a node with no handler and was lost, which is every app's
// first click. It catches up exactly as `interaction` does, through the one `catchUp` below; the
// only difference left between the two is that `idle` also boots when the browser goes idle.
const RUNTIME_IDLE = `
each('[data-x-hydrate="idle"]',el=>{
var go=catchUp(el);
self.requestIdleCallback?requestIdleCallback(go,{timeout:${IDLE_HYDRATE_TIMEOUT_MS}}):setTimeout(go,1)})
`.trim();

// Watched until the boot is over, not until it starts: a chunk that never arrived (`el.__r`) is asked
// for again when the island comes back into view, or on a press while it stays in view.
const RUNTIME_VISIBLE = `
each('[data-x-hydrate="visible"]',el=>{
var go=()=>boot(el).then(end,end),end=()=>el.__r?el.addEventListener('click',go,{once:true}):io.disconnect(),
io=new IntersectionObserver(es=>es.forEach(en=>en.isIntersecting&&go()),{rootMargin:el.getAttribute('data-x-margin')||'200px'});
io.observe(el)})
`.trim();

// Event replay: the listener is registered before the chunk exists, records the event that
// woke the island, and re-dispatches it once mounted. Without this, the first click on a
// cold island is silently lost — the failure users read as "the button does nothing".
//
// `aim` is WHERE it is re-dispatched, and it is not `ev.target`. An island's `mount` opens with
// `el.textContent = ''` — the documented idiom, and what `settings`, `feed` and `like` all do — so
// by the time the replay runs, the node the visitor actually pressed has been detached and a
// `dispatchEvent` on it reaches nothing: "the button does nothing on the first press, and works on
// the second", which is indistinguishable from a slow network and is never reported as a bug.
//
// The runtime CAN tell the two mounts apart, per event, and that is what makes a repair possible
// instead of a refusal: `el.contains(ev.target)` after the mount answers "did this mount keep the
// node I caught the event on". Kept → replay there, which is what a takeover-style island
// (`contact-sales.island.tsx` attaches to the server's own form) needs.
//
// Replaced → the honest target is where the event would land NOW, so a pointer event is
// hit-tested again with `elementFromPoint`. That is the same answer the browser would have given
// had the visitor pressed a moment later, and it reaches a fresh descendant's own handler —
// dispatching at the island ROOT does not, because Solid's delegated listener sits on `document`
// and walks UP from the target (`@solidjs/web`'s `eventHandler`), so a handler on a child of the
// root is never visited. The root is the last resort, not the repair: it is where an event with no
// coordinates goes (a `keydown` has no `clientX`), and where a hit landing outside this island goes
// — synthesizing a click on an element the visitor never pressed is worse than losing the replay.
// `typeof` and not `ev.clientX||ev.clientY`, because (0, 0) is a coordinate — but not when
// `ev.detail` is 0: a keyboard-activated or scripted `click()` fires at (0, 0) and names no point,
// so hit-testing the page's corner found nothing of the island and the press went to the root.
//
// Between the hit test and the root sits the STRUCTURAL answer: `path` records, when the event is
// caught, the child-element indices from the root to the target plus the target's tag, and `aim`
// walks the same indices in the mounted tree. Same tag at the same place is the island's own render
// of the control that was pressed — which is what a keyboard press, a `keydown`, and a hit landing
// on a sticky header all lack otherwise. A different tag there is a different control and falls
// through to the root, for the stranger rule above.
//
// `off` is BOTH arms of the `then`, and the rejection arm is the reason it is a named function.
// `boot` rethrows on purpose (see the prelude), so `el.__x` holds a rejected promise from the
// first failed mount onward — and a `.then` with no rejection handler makes a fresh rejected
// promise out of it on EVERY event, i.e. one unhandled rejection per user click, forever. The
// queue was the second half: nothing ever set `done`, so the listeners stayed attached and `q`
// grew by one retained `Event` — each holding a live `target` — per click, for an island that
// will never mount. A chunk that never arrived (`el.__r`) empties the queue and keeps the listeners:
// the press that gets it is the one replayed, never the ones the visitor had given up on.
// Swallowing here loses no signal: the DOM already carries the failure as
// `data-x-failed`, which is the documented observable.
//
// `catchUp(el)` attaches the capture listeners and answers `go`, the one boot-then-flush both
// strategies call: a caught event calls it, and `idle` calls it again from its idle callback. Every
// `go` chains on the same `el.__x`, and the first flush empties `q` and sets `done`, so however many
// ran, each caught event is replayed exactly once and an untouched island still lets go of its
// listeners at mount — a listener left behind would replay every later click a second time.
// An island something ELSE booted (a held island: `island-hold.ts` boots it at once) had no flush
// to let go in, so `on` checks the mount marker — set in the same `.then` that settles `el.__x` —
// and detaches instead of queueing: the press reaches its target natively, once.
const RUNTIME_CATCH_UP = `
function path(el,t){var p=[t&&t.tagName];
for(;t&&t!=el&&t.parentNode;t=t.parentNode)p.unshift([...t.parentNode.children].indexOf(t));
return t==el?p:null}
function aim(el,ev,p){var t=ev.target;if(t&&el.contains(t))return t;
var x=ev.clientX,h=x!=null&&ev.detail!=0?document.elementFromPoint(x,ev.clientY):null;
if(h&&el.contains(h))return h;
for(var n=el,i=0;p&&n&&i<p.length-1;i++)n=n.children[p[i]];
return p&&n&&n.tagName==p[p.length-1]?n:el}
function catchUp(el){var evs=(el.getAttribute('data-x-events')||'click').split(' '),q=[],done,
off=()=>{done=1;evs.forEach(n=>el.removeEventListener(n,on,1));q=[]},
go=()=>{boot(el).then(()=>{var r=q;off();
r.forEach(([ev,p])=>aim(el,ev,p).dispatchEvent(new ev.constructor(ev.type,ev)))},()=>{el.__r?q=[]:off()})},
on=ev=>{if(done||el.getAttribute('${ISLAND_MOUNTED_ATTRIBUTE}')!=null)return off();
q.push([ev,path(el,ev.target)]);go()};
evs.forEach(n=>el.addEventListener(n,on,1));return go}
`.trim();

const RUNTIME_INTERACTION = `
each('[data-x-hydrate="interaction"]',catchUp)
`.trim();

const RUNTIME_PARTS: Readonly<Record<Exclude<HydrateStrategy, 'never'>, string>> = Object.assign(
  Object.create(null),
  {
    idle: RUNTIME_IDLE,
    visible: RUNTIME_VISIBLE,
    interaction: RUNTIME_INTERACTION,
  } satisfies Readonly<Record<Exclude<HydrateStrategy, 'never'>, string>>,
);

/**
 * Emission order, and the order the subsets below are enumerated in. Derived from core's one
 * declaration of the vocabulary, never restated: a second literal of this set is what
 * `bun run render-modes` refuses, and it refuses it on the MEMBERS, not on the name.
 */
const RUNTIME_ORDER: readonly Exclude<HydrateStrategy, 'never'>[] = HYDRATE_STRATEGIES.filter(
  (strategy): strategy is Exclude<HydrateStrategy, 'never'> => strategy !== 'never',
);

/**
 * The TEXT of the runtime script for exactly these strategies — the body a CSP `script-src` hash
 * is taken over. Split out of `hydrateRuntime` so the served document and the policy that admits
 * it read one function: a second copy of this concatenation is a hash that stops matching the
 * moment the runtime changes, and the failure it produces is an island that never boots on a page
 * that otherwise looks correct.
 */
const runtimeBody = (
  needed: ReadonlySet<Exclude<HydrateStrategy, 'never'>>,
  held: boolean,
): string =>
  [
    RUNTIME_PRELUDE,
    // Right after the prelude: no strategy part below that throws can strand a held island.
    ...(held ? [RUNTIME_HOLD] : []),
    // Emitted once for whichever of the two catch-up strategies the page uses; a `visible`-only
    // page never pays for it.
    ...(needed.has('idle') || needed.has('interaction') ? [RUNTIME_CATCH_UP] : []),
    ...RUNTIME_ORDER.filter((strategy) => needed.has(strategy)).map(
      (strategy) => RUNTIME_PARTS[strategy],
    ),
  ]
    // Broken into lines for whoever reads this file: every line ends where none is needed.
    .map((part) => part.replaceAll('\n', ''))
    .join('\n');

/** Whether any island the runtime boots is held — a `never` island boots nothing to reveal it. */
const holds = (directives: readonly IslandDirective[]): boolean =>
  directives.some((directive) => directive.hold === true && directive.strategy !== 'never');

/**
 * Every body `hydrateRuntime` can emit: one per non-empty subset of the three strategies, with and
 * without a held island — fourteen in all, deterministic. A policy that admits inline script by HASH has to enumerate them before the
 * socket opens — the alternative is a per-response nonce, which a `render: 'static'` page (a file
 * on disk) can never receive. Enumerated rather than derived from the route table because the
 * runtime is a function of the SET a document needs, and a table read at boot cannot answer for
 * a document assembled later.
 */
export const HYDRATE_RUNTIME_BODIES: readonly string[] = [false, true].flatMap((held) =>
  Array.from({ length: 2 ** RUNTIME_ORDER.length - 1 }, (_unused, index) =>
    runtimeBody(new Set(RUNTIME_ORDER.filter((_s, bit) => (((index + 1) >> bit) & 1) === 1)), held),
  ),
);

export interface HydrateRuntimeOptions {
  /**
   * Run as soon as the script is parsed. An inline module is otherwise deferred until parsing ends,
   * and a document with a `<Hole>` open is still parsing: its shell's islands would stay dead until
   * the slowest hole closes. The body, so its CSP hash, is the same either way.
   */
  readonly async?: boolean;
}

/**
 * Emit only the runtime the page's islands actually use. A page of `never` islands gets
 * the empty string — an unused strategy must not cost a byte.
 */
export function hydrateRuntime(
  directives: readonly IslandDirective[],
  options: HydrateRuntimeOptions = {},
): string {
  const needed = requiredStrategies(directives);
  if (needed.size === 0) return '';
  const tag = options.async === true ? '<script type="module" async>' : '<script type="module">';
  return `${tag}${runtimeBody(needed, holds(directives))}</script>`;
}

/** Rough emitted size of the hydration runtime for a page, for the budget check. */
export function hydrateRuntimeBytes(directives: readonly IslandDirective[]): number {
  return new TextEncoder().encode(hydrateRuntime(directives)).byteLength;
}
