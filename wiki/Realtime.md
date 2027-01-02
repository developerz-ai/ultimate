# Realtime

Three tiers, one ladder. Same mutator shape at every rung — climbing is a config change, never a rewrite.

`As of 2026-08`. Stable API — semver from here ([Upgrading](Upgrading)). Tiers 1–2 ship. Tier 3 (local-first) has **not shipped**, `As of 2026-08`.

## Two entries: `.` is the browser's, `./server` is the node's

`@ultimat3/realtime` ships **two** entry points, and which one a name lives in is a mechanical fact
rather than a convention — the barrels are disjoint, and a test asserts it.

| Entry | Holds | Reaches |
|---|---|---|
| `@ultimat3/realtime` | `useQuery`, `useRecord`, `useMutation`, `useConnection`, `installRealtime`, `hasPageSocket`, `hasSyncTarget`, `RecordStore`, `channel()` and `topic()`, the offline queue, the wire protocol, cursors | an island, a browser bundle |
| `@ultimat3/realtime/server` | `syncNode`, `ChannelHub`, `SocketRegistry`, `LiveQueryRegistry`, `NatsTransport`, `openNatsClient`, the replicator, the change feed, pg replication | a `sync` node, a worker, `server.ts` |

```ts
import { useQuery } from '@ultimat3/realtime';             // island
import { syncNode } from '@ultimat3/realtime/server'; // sync node
```

A server render is not a missing install. With no DOM, every read hook answers `pending` with no subscription, and `useMutation()` refuses with `X_LIVE_SERVER_RENDER`. `hasPageSocket()` answers `false` there, every time, so it is **not** a guard that makes a page-body read safe: a browser-only read in code no island imports is `X_LIVE_ROUTE_NO_ISLAND` at the `budgets` step, `hasPageSocket()` included. In a **browser**, a hook in a bundle that never called `installRealtime()` is `X_REALTIME_UNINSTALLED`. To ask, before any hook ran, whether a live hook could reach a sync node at all, call `hasSyncTarget()`: `true` when `installRealtime` was given a target or the document carries `<meta name="ultimate-sync">`; asking dials nothing. A page without one would answer `useChannel` with `X_SYNC_UNCONFIGURED`, so an island renders its static fallback instead. An events-only channel names no read: `channelRef('typing', { params: ['orgId'] })`.

A file that needs both writes both imports. **Nothing was deleted in the split** — if an import
stops resolving after upgrading to 8.0.0, the name moved to `./server`.

Why it is two entries and not one: a single barrel carried `useLive` beside `openNatsClient`, so
`bun build --target=browser` on an entry importing *only* the hook failed with *"Browser build
cannot require() Node.js builtin: `stream/web`"*, out of `nats` — the island this page tells you to
write could not be bundled at all. The package's `sideEffects` array is what lets the bundler shake
the bus out; the split is what makes "the client entry cannot reach the bus" something a build
cannot quietly undo, since a namespace import or an `export *` defeats tree-shaking.

## The ladder

| Tier | Name | You write | Server owns | Client owns | Cost |
|---|---|---|---|---|---|
| 1 | **Channels** | `channel('org-feed', { params, policy, catchUp, records?, events? })`, then `useChannel(decl, params)` | truth + fanout | subscription | ~0 — pubsub over WS |
| 2 | **Live queries** | `query({ live: true, sql })` | truth + change detection | a reactive result set | one replication slot, a matcher, and a read per window a change moves |
| 3 | **Local-first** | the same `mutator`, plus `entity(name, { persist: true })`, see [below](#tier-3-shipped-in-2100) | truth + rebase | a durable local store, offline writes | IndexedDB + the one outbox |

Tier 1 for presence, typing indicators, toasts, cursors. Tier 2 for "the list updates when someone else edits". Tier 3 for offline-capable apps.

**Row 3 is on the entity, not the query.** `persist: true` is an `entity()` option in 21.0.0, read by realtime's IndexedDB persister and one outbox. Read the row's own section before writing anything against it.

**Tier 1's `events` are at-most-once, by construction; its `records` frames are repaired.** A dropped `events` frame is counted and logged, never resent. A dropped `records` frame is marked on the server, which sends the socket a `replay-gap` frame once it drains, and the client re-runs the channel's `catchUp` read (21.0.0; [below](#why-delivery-needs-its-own-counter)). State that must arrive belongs on a live query or a `records` channel; ephemera belong on `events`.

Tier 2 covers what people almost always mean by "make it realtime": the list updates without a refresh, and my own click feels instant. It delivers both with **no client database, no client schema versioning, no conflict-resolution UX, and no offline-write semantics to design**. Tier 3 buys exactly one additional property — writes that survive being offline — and costs a durable local store, a rebase log, client migrations, and a conflict story per mutator. Charging every app for that is how realtime frameworks become slow frameworks.

## Same mutator at every rung

```ts
// mutator (action + optimistic local twin)
import { mutator, t } from '@ultimat3/action';
import { can } from '@ultimat3/policy';

declare module '@ultimat3/core' {
  interface CtxServices {
    readonly posts: {
      publish(id: string): Promise<{ id: string; orgId: string; title: string }>;
      like(id: string): Promise<{ likeCount: number; likedByMe: boolean }>;
      body(id: string): Promise<string>;
    };
  }
}
declare module '@ultimat3/action' {
  interface LocalTables {
    posts: { likedByMe: boolean; likeCount: number };
  }
}

export const likePost = mutator({
  input:  t.object({ postId: t.uuid }),
  output: t.object({ likeCount: t.number, likedByMe: t.boolean }),
  policy: can('post:like'),
  // REQUIRED (`X_MUTATOR_NOT_IDEMPOTENT`): a replay under the same Idempotency-Key answers the
  // first result instead of running `server` again.
  idempotent: true,
  // Convergent, not incremental: `local` replays on every rebase, so applying it N times has to
  // equal applying it once — `likedByMe` is what makes the second application a no-op.
  local(tx, { postId }) {
    tx.posts.update(postId, (p) =>
      p.likedByMe ? {} : { likedByMe: true, likeCount: p.likeCount + 1 });
  },
  async server(ctx, { postId }) { return ctx.posts.like(postId); },
  conflict: 'server-wins', // | 'last-write-wins' | custom(merge)
});
```

| Tier | What `local` does | What `server` does |
|---|---|---|
| 1 | not called | runs, publishes an event |
| 2 | applies to the page's record-store **overlay** immediately, visible in every island; dropped when the HTTP answer's records land, or on refusal | runs as an HTTP `POST` to the action's path, with an idempotency key; its records flow back into the store |
| 3 | applies to the overlay, and when the network takes nothing the write is queued in the page's outbox (the call resolves `undefined`) with the overlay kept on screen | runs on replay, over HTTP with the same idempotency key |

**A mutation the server *refuses* is rolled back, not retried.** The optimistic write goes, and so does every write made after it — undone newest first, then replayed without it, which is sound only because `local` is pure. The refused intent is dropped from the rebase log: a denial is a decision about that intent, and retrying it would put the write the server refused back on the screen. A refused key stays in the queue as `failed` for the UI to render (`useRefusedWrites()`), and re-issuing the same idempotency key is treated as a **new** intent with a new sequence at the back of the queue, not a collapse onto the denial.

`local` is a pure function of `(tx, input)`, therefore replayable. Hence the rule: **no I/O, no `Date.now()`, no `Math.random()` inside `local`.** Same input, same patch, every replay.

## The fluent surface

`interface Mutator extends Action` — a mutator **is** an action, so every action member is already on it (`likePost.openapi()`, `.client({ baseUrl })`, `.job()`, `.contract()`, `.as()`, `.describe()`, `.named()`, and the lifted `.input` `.output` `.policy` `.mcp`). The three names it was authored with — `.local`, `.server`, `.conflict` — project unchanged, plus a brand and its own descriptor. Both halves are reached through the mutator itself, `likePost.local(tx, input)`, never a declaration object. A mutator has no `.def`.

| Member | Is | Rule |
|---|---|---|
| `.local(tx, input)` | the optimistic twin | runs against the local store, synchronously, no I/O, returns `void`. Takes **already-parsed** input — nothing re-parses on this half |
| `.server(ctx, input)` | the authoritative half | takes **raw** input, like the callable and `.as()`, because this is where parsing happens |
| `.conflict` | the rebase strategy, lifted | `'server-wins'` \| `'last-write-wins'` \| `custom(merge)` — the declared value verbatim, merge function included |
| `.isMutator` | the brand | always `true`; `isMutator(value)` is the guard |
| `.describeMutator()` | the manifest row | the action descriptor plus `kind: 'mutator'` and the **resolved** strategy name — `custom(merge)` describes as `'custom'` |
| `.describe()` | the action descriptor | still reports `kind: 'action'`, with `mutator: true` — that flag is what puts the `mutator` count in `x.manifest.json`. `describeMutator()` is the one that says `kind: 'mutator'`, plus the resolved strategy |

**`.server()` routes through the action's own callable, never the declared `server`.** It calls `base(input, { ctx })`, and that callable *is* `invoke` — so the authoritative half cannot skip the input parse, the policy or the output parse. Reaching the declaration from there would be a second execution path, which is the one thing `@ultimat3/action` exists to prevent. Hence the guarantee this page rests on: the offline/realtime half of a mutator gets exactly the same actor gate → parse → policy → handle → parse core as an HTTP call, an MCP tool call and a job run, because it **is** that call. A denied `.server()` never reaches the declared half, and neither does one whose input fails the schema — `X_UNAUTHENTICATED`, `X_FORBIDDEN` and `X_INPUT_INVALID` come back from the same core that serves the HTTP route.

The parsed-vs-raw asymmetry between `.local()` and `.server()` is deliberate, not an inconsistency. `local` replays on every rebase and must stay a pure function of `(tx, input)` — no I/O, no clock, no randomness — so re-parsing on each replay would be wasted work on input that was already validated once.

`.local()` is the name. No alias: the old `.applyLocal` is gone, not deprecated.

`.named()` rewraps rather than dropping the twin — a renamed mutator keeps both halves, its `conflict`, and every inherited action member.

## A queued write the server refuses

`As of 2026-12`. **A queued write is saved once, or the person is told that it was not, or that it may have been.** Every queued write waits for the one in front of it, so an answer that will never change must not hold the front.

| The answer to a replay | The write |
|---|---|
| a 4xx refusal, unless a row below names its code; a `409` that is a decision (a duplicate row, a state that moved on, your own code) | leaves the front at once, as refused |
| a session that is not the write's owner: `409 X_REPLAY_PRINCIPAL_MISMATCH`, or, for a write queued signed in, `401` `X_SESSION_EXPIRED` or `X_UNAUTHENTICATED` | waits for its owner. A session that expired drops nothing: the next replay under the owner's session sends it |
| a failure the server replays under the key (`X_IDEMPOTENCY_REPLAYED_FAILURE`, or any answer carrying `x-ultimate-replayed: 1`) | refused at once: the key's outcome is recorded and is repeated for 24 h |
| turned away before it ran: a `429`, the app's own answer with `Retry-After`, `X_BUILD_SKEW` (the reload), a session that is not the write's owner (the sign-in) | waits, for as long as it lasts |
| nobody can say whether it ran: no answer within 60 s, a proxy's own `5xx` (with `Retry-After` too) or `408`, any other coded 5xx, `X_IDEMPOTENCY_CONFLICT` while the first attempt runs, `X_IDEMPOTENCY_RESERVATION_LOST` | waits up to 22 h from the first time it was sent, then is refused with `mayHaveLanded` and never sent again. The server remembers the key for 24 h: past it, a replay could run a write that was committed, and a page's clock may be off by an hour or two. A server killed on the write is given up on when its lease ends (75 s by default), and answers the row above |
| a `2xx` that is not the app's: a maintenance or sign-in page, in HTML, in JSON or empty | the same, with one console warning when the wait begins. While the app itself answers beside it (a CDN that turns this write's `404` into its index page), refused with `mayHaveLanded` at the second ask. So is a yes in JSON or empty with no header of the app's, where a firewall also stops the question below |
| `X_IDEMPOTENT_REPLAY_REDACTED` | landed: the first attempt succeeded, only its answer cannot be shown again |

**A write that waits is asked about again by the page itself**, with no new write, reconnect or reload: after up to 15 s, then twice as long each time up to 5 min, and never before the answer's `Retry-After` has passed. Every open tab keeps the time for the write in front and one of them asks, so a tab that closes takes nothing with it; a pass that gets through goes on with the rest. After a day of waiting on one write (time the tab was awake) the timer stops, the write stays queued, and the next write, reconnect or reload asks. No timer where asking cannot help: `X_BUILD_SKEW` (the reload), a session that is not the write's owner (the sign-in), a browser that says it is offline (`online`).

**How the page knows the app's `2xx` from a stranger's.** A keyed answer carries `x-ultimate-replayed`, and that is the app's word. Where a page cannot see it (a proxy strips the headers it does not know, a cross-origin API does not expose them, a service worker makes the answer anew), the outbox sends the same address a body that is not JSON: every action refuses it by code, in the body, and runs nothing, while a stranger says yes to that too. That is one more request per queued write there; none anywhere else, and none after an answer that carries `x-ultimate-build`. An answer with no `url` (your own transport, a `fetch` double in a test) is taken at its word. A browser test that plays the server for a **queued** write (`route.fulfill`, a mock service worker) sends `x-ultimate-replayed: 0`, as the server does.

**Queue a `mutator()`, never an action that is not `idempotent`.** The server keeps no key for that one, so a queued write whose answer was lost runs again when it is asked about, as it has since 21.0.0. An answer that arrived is never asked about again.

Order holds: the writes behind a refused one are sent in order, and each is the server's to judge. One that needed the refused write is refused in its turn and reported the same way.

A refused write is never dropped in silence. It is one console warning, one more in `useMutationQueue().failed`, and it stays on disk, input and error, until the page dismisses it:

**`write.mayHaveLanded` is `true` when nobody can say whether it was saved**: the server was killed while it handled the write, or failed on it with a 5xx; or an answer was lost, and 22 h have passed or the next one was a no (a write that landed can be what makes its own replay refused: a member who has left may not leave). It may have been committed first, and `error.cause` does not say so (production masks the cause of a 5xx). Tell the person to look before they send it again, or the write is there twice. Absent, nothing was saved. An online write is never queued for a 5xx: `mutate` rejects, and `mayHaveLanded(error)` from `@ultimat3/realtime` answers the same question about what it rejected with: a 5xx, a proxy's `408`, a 2xx nobody can read, no answer on a page with no outbox, or an answer lost and then a queue that would not take the write (a full disk, `X_OFFLINE_QUEUE_FULL`, `X_OFFLINE_QUEUE_ABANDONED`).

```tsx
import { type RefusedWrite, useRefusedWrites } from '@ultimat3/realtime';
import { Button } from '@ultimat3/ui';
import { For } from 'solid-js';

interface Words {
  /** "This was not saved." */
  readonly refused: string;
  /** "This may have been saved. Look for it before you send it again." */
  readonly inDoubt: string;
  readonly sendAgain: string;
  readonly dismiss: string;
}

// In an island. `t()` for the words; `send` is your mutation: (write) => addNote(write.input).
export function UnsavedWrites(props: {
  readonly words: Words;
  readonly send: (write: RefusedWrite) => Promise<unknown>;
}) {
  const refused = useRefusedWrites();
  const sendAgain = async (write: RefusedWrite): Promise<void> => {
    await props.send(write);
    await refused.dismiss(write.key);
  };
  return (
    <For each={refused.writes}>
      {(write) => (
        <p>
          {write.mayHaveLanded === true ? props.words.inDoubt : props.words.refused} {write.name}
          <Button onClick={() => void sendAgain(write)}>{props.words.sendAgain}</Button>
          <Button onClick={() => void refused.dismiss(write.key)}>{props.words.dismiss}</Button>
        </p>
      )}
    </For>
  );
}
```

Sending it again calls the mutator with `write.input`: a new write, under a new key.

## Tier 3 shipped in 21.0.0

Opt-in per entity, and shipped in 21.0.0 (`CHANGELOG.md`). The 20.x shape (`store`, `queue` and `log` on
`LiveClientOptions`, `MemoryLocalStore`, a `createOpfsLocalStore()` that threw
`X_NOT_IMPLEMENTED`) is deleted with `LiveClient`. What replaces it:

| Piece | 21.0.0 |
|---|---|
| what persists | `entity(name, { persist: true })`, default `false`. The server renders the persisted record types into a private document's `<meta name="ultimate-persist">` (`packages/cli/src/page-sync.ts`, `persistedRecordTypes`) |
| where | IndexedDB, every entry keyed `[scope, type, key]`. Scope is `p:<principal>` or `anon`; an unscoped page persists nothing |
| what is written | synced rows only, never an overlay. Debounced 250 ms, flushed on `pagehide` and when the page is hidden |
| boot | the rows are restored **before** the socket connects, as provisional records; the first server row for a key wins outright |
| an answer that did not carry every row the overlay wrote | the overlay stays for those rows until a server row for them arrives, capped at 10 s (`DEFAULT_AWAIT_SERVER_MS`), after which server truth stands |
| a write with no response | only `X_CLIENT_TRANSPORT_FAILED` with `meta.failure: 'network'`: `useMutation` queues it in the page's one outbox under its idempotency key, keeps its overlay on screen, and resolves `undefined`. `'status'` rejects and drops the overlay; `'body'` (a 2xx that was not JSON, which may have landed) rejects and keeps the overlay until the next server row |
| two online calls of one mutator | sent in call order (**31.14.0**): one lane per mutator **name**, page-wide, so the next POST starts when the previous one settled — answered, queued or refused. Each overlay still paints at once; only the network leg waits. Before, a like then an unlike were POSTed together and could commit in either order. Different mutators never wait on each other. A write made while the browser is known offline never joins the lane: it reaches the outbox at once, so a POST hanging on a half-open socket cannot hold it off the disk. An online write that waited `LANE_WAIT_MS` (10 s) behind the previous one goes to the outbox under its key, and the writes after it queue behind it |
| replay | in order, over HTTP, each write with its original idempotency key: whenever the page socket (re)connects, on `online`, on the service worker's `OUTBOX_DRAIN_MESSAGE` ([PWA and offline](PWA-And-Offline)), and [by itself](#a-queued-write-the-server-refuses) while writes wait. A failure that may pass stops the pass, and nothing overtakes it; a refusal is final, rolls back its overlay and the pass goes on ([which is which](#a-queued-write-the-server-refuses)). **At least once**: an entry leaves the disk when its ack is written, so a 2xx that reached a document already being replaced is sent again by the next one, under the same key — answered from the action's idempotency store (a `mutator()` is `idempotent: true` or it does not declare), never applied twice. That it was sent is on the disk before the POST leaves, so a page that dies with a write on the wire does not send it again after the server's day. A `409 X_IDEMPOTENCY_CONFLICT` for a first attempt still running stays queued and is asked again |
| whose session a replay runs under | **31.47.0**: each replay names its queue's principal in `x-ultimate-replay-scope`: `p:<principal>`, or `anon`; an unscoped page sends no header. The action route compares it with the session's scope before reading the body (`packages/action/src/replay-scope.ts`). Any other session, signed in or anonymous, is `409 X_REPLAY_PRINCIPAL_MISMATCH` and the handler does not run. The entry stays `pending` with its overlay, the pass stops so nothing overtakes it, and a later replay under the owner's session sends it. A signed-in queue treats a `401` `X_UNAUTHENTICATED` or `X_SESSION_EXPIRED` the same way. A request without the header, which is every ordinary call, is not checked. The scope id is keyed by `SESSION_SECRET` (32+ characters); unset, each process mints its own key, so a replay reaching another process than the one that rendered the page is refused |
| a write queued offline | flushes the persisted records it touched first, so a reload inside the 250 ms persist debounce keeps the row the write changed. No replay runs while `navigator.onLine` is `false` (`page-outbox.ts`) |
| a principal change | **within one page** (`rescope()`): the previous principal's rows and queue are wiped, and writes still queued are lost, deliberately. A replay on the wire at that moment is abandoned before its next write: nothing queued by one principal is sent under the next one's session. A write being queued at that moment is refused — `mutate` rejects with `X_OFFLINE_QUEUE_ABANDONED` and its optimistic twin is taken back. **A sign-out that navigates** to a new document (the reference app's idiom: the `endSession` action at `POST /api/sessions/end`, posted by a native form) clears the browser first: its response carries `signOutHeaders()` from `@ultimat3/auth`, whose `Clear-Site-Data: "cache", "storage"` drops IndexedDB, local storage, the service worker and its cache, in a secure context. The next boot is the second line: it wipes every stored scope except the current principal's before restoring anything (`packages/realtime/src/page-boot.ts`, `wipeOthers`). An unscoped page wipes nothing |
| blocked storage | memory, plus one `X_LOCAL_STORE_UNAVAILABLE` warning; nothing survives a reload |

The boot runs as **one deferred classic script per page** (`/_x/assets/page-boot/<hash>.js`, from
`@ultimat3/realtime/boot`). It is rendered only on a scope-tagged (private) document that emitted
an island reaching `@ultimat3/realtime`. It wipes other scopes, restores this principal's rows,
and opens the outbox, so a reload that opens no live hook and writes nothing still replays what
the previous load queued.

**An app that queues nothing is served a boot without the outbox** (`@ultimat3/realtime/boot-reader`,
`As of 2026-12-25`): 77.0 kB where the other is 96.1 kB, minified. The build decides it for the whole
app, from the code of its islands: one that holds `useMutation`, `useOutbox` or `useRefusedWrites`, its
own or a package's, and every page keeps the boot with the outbox. It keeps it too where it cannot
know: an island that `import()`s an address, not a file of the build. A script the build never saw is
the page's to answer: a hook of it looks for the outbox as it is made, and that look has it fetched.
Its writes are queued and sent like any other. But it looked before there was an outbox, so in such a
script `useOutbox` and `useRefusedWrites` show nothing, and the `local` twin of a write an earlier load
queued is not painted again.

An app without the outbox may still have a write on somebody's disk, from a build that had a writing
island. Its page looks once per load, and fetches the outbox for that write alone.

**Trade-off: two principals in two tabs of one browser.** The newer page's boot wipes the other principal's rows and queued writes from disk. The older tab keeps its records and its queue in memory, and re-persists them on its next write; if it closes first, what it had queued offline is gone.

## Live query in the browser, end to end

Written `As of 2026-09-05` because four agents building one app each **polled** a query from an
island instead of subscribing. Rewritten for 21.0.0, which deletes the app's socket
adapter, its sync URL and its `LiveClient`: the page's one socket is the framework's.

| Step | Where | What |
|---|---|---|
| 1. the dependency | root `package.json` | `x new` declares `@ultimat3/realtime` beside `@ultimat3/query`, at the framework's exact version (`As of 2026-11-19`). An app scaffolded before 31.49.0 adds it once, at the version its `@ultimat3/core` pin names: `bun add --exact @ultimat3/realtime@$(bun -p "require('./package.json').dependencies['@ultimat3/core']")` — a bare `bun add` writes a range `x doctor` refuses (`X_FRAMEWORK_PIN_RANGE`). Missing, the import is `TS2307: Cannot find module '@ultimat3/realtime'` |
| 2. the query | `app/<feature>/live.ts` | `query({ …, live: true, subscribes: ['posts'] })`, bounded and ordered; `x g query <name> --feature <slice> --live` writes it |
| 3. the ref | the island | `{ name: 'liveFeed', live: true }`, the query's registered **name**, never the query value: importing that drags its whole read path into the island. `live` is stated beside the name, not derived (see below) |
| 4. the install | nothing to write | `x build` builds every island whose own import graph reaches `@ultimat3/realtime` from an entry that calls `installRealtime({ signal: createSignal, cleanup: onCleanup })` first, for about 100 B — `cleanup` releases every hook with the component that called it (31.14.0), so an island writes no `onCleanup(() => h.release())`. An island not reaching realtime pays nothing. The sync target is read from the document's `<meta name="ultimate-sync">` ([Configuration](Configuration), `SYNC_URL`) |
| 5. the hook | the component | `useQuery(ref, input)` returns an `AsyncState` accessor. **In an island, never a page body**: a page component never runs in a browser, so the hook answers `pending` there forever |

```tsx
// app/feed/feed.island.tsx — the only module of /feed a browser downloads
import { useConnection, useQuery } from '@ultimat3/realtime';
import { mountOver } from '@ultimat3/render/client';
import { For, Match, Switch } from 'solid-js';
import { render } from '@solidjs/web';

type FeedRow = { id: string; title: string };
const LIVE_FEED = { name: 'liveFeed', live: true } as const;

// mountOver clears the server's loading shell (Solid's render APPENDS) and puts it back on a throw.
export function mount(el: HTMLElement, props: { orgId: string }): () => void {
  return mountOver(el, (root) => render(() => <Feed orgId={props.orgId} />, root));
}

function Feed(props: { orgId: string }) {
  const feed = useQuery<FeedRow>(LIVE_FEED, { orgId: props.orgId }); // subscribe, once
  const connection = useConnection();
  return (
    <Switch>
      <Match when={feed().status === 'pending'}><p>loading…</p></Match>
      <Match when={feed().status === 'failed'}><p>could not load the feed</p></Match>
      <Match when={'data' in feed()}>
        {connection.offline && <p>offline — showing the last rows</p>}
        <ul><For each={(feed() as { data: readonly FeedRow[] }).data}>{(row) => <li>{row.title}</li>}</For></ul>
      </Match>
    </Switch>
  );
}
```

`feed()` is an `AsyncState`: `pending`, then `ready` (or `refreshing`) carrying the rows, or
`failed`. It re-renders on every patch the sync node sends, with no timer and no refetch. The list
holds **ids**; the rows come from the page's one `RecordStore`, so a write to a record through
any path re-renders every list showing it. A non-live query uses the same hook: drop `live`, and
name its entity (`{ name, entity: 'post' }`) so its rows are store records too.

**A session the sync node refuses reaches the page** (`As of 2026-12`). After 30 seconds of refused
dials (at least three) every live read and channel is `failed` with `X_SOCKET_UNAUTHENTICATED`, said
once in the console, in place of a skeleton for ever: render the `failed` state with a sign-in link.
One opened later reads the same. The page goes on dialling, every 2 to 4 seconds, so a session that
comes back heals all of them with no tab switch and no reload. A shorter refusal, a token in the
middle of a refresh, shows nothing. A node that is away or draining is retried the same way and
never `failed`. A refused **origin** is not reported this way ([known gap](Known-Gaps#open)).

**Two limits, `As of 2026-09-22`.** `x build` sees realtime only in the island's **own** graph. An
island that reaches it through a package, rather than importing it, calls
`installRealtime({ signal: createSignal, cleanup: onCleanup })` in `mount` itself, or throws
`X_REALTIME_UNINSTALLED`; without `cleanup`, every hook's `release()` stays the island's to call.
And `live` and `entity` on the ref are stated by hand, not derived from the query declaration. Both
are in the plan-101 DX ledger.

### Which islands wait for the page's restore

`As of 2026-10`. On a signed-in page with a sync node, the page boot restores persisted records and
the queued writes from disk. Server markup rendered before a queued write would paint the old value
first, so an island that can show such a value is **held**: hidden (`visibility:hidden`, its box
kept) until it mounts over the restored store.

| Island | Held | `mount` waits for the restore |
|---|---|---|
| takes `useQuery`, `useRecord`, `useRecords`, `useMutation`, `useMutationQueue`, `useOutbox`, or any other name not listed below, anywhere in its own graph | yes — until it mounts, 3 s at most | yes, 1 s at most (`FIRST_PAINT_HOLD_MS`) |
| takes `useQuery` or `useRecord` (and otherwise only the follow list below), in an app that declares no `persist: true` entity | **no** — the boot restores no record they could show | no |
| takes only `useChannel`, `usePresence`, `useConnection`, `hasPageSocket`, `hasSyncTarget`, `useRecordChanges`, `pollEvery`, `readPresence`, `channel`, `channelRef`, `topic` | **no** — its server markup is on screen from the first byte | no — it mounts as soon as the page runtime is there |
| takes the barrel with no list of names (`import * as`, `export *`, `import()`) | yes | yes |
| reaches no realtime | no | no |

| Fact | Rule |
|---|---|
| who decides | `x build`, from the names each module of the island's own graph imports from `@ultimat3/realtime` (`packages/cli/src/island-realtime-state.ts`). Nothing to declare |
| whether the app persists | read off the entity registry the build loaded (`appPersistsRecords`). An empty registry is unknown, and keeps the held answer. `useMutation` is held either way: the outbox rebuilds a queued write's overlay |
| the events-only list | an island that adopts the server's markup and re-reads its own query when a channel event arrives is never hidden: nothing the restore brings back can contradict what the server drew |
| with scripting off | no island is ever hidden: `@media (scripting: none)` in `@ultimat3/ui`'s `global.scss` cancels the hold. A browser without that media feature, or a runtime that was blocked, shows the markup at the 3 s cap |
| a prebuilt image | each island's answer rides its chunk, and the store `x build --target docker` writes records it, so a pod that builds nothing renders the same page boot and the same holds as `x dev` |
| the blind spot | a **package** that reads the store for the island is not seen, as with the install above |

### In development, the feed is this process

`As of 2026-09-05`. The sync node's changes come from Postgres logical replication — a real
`DATABASE_URL` and the `replicator` role (`x dev --role replicator`). The embedded database has no
walsender, so under a plain `x dev` a subscription took its snapshot and then heard nothing: every
`--live` query in every scaffolded app was dead in development, which is where an author first
tries one. `x dev` now installs the in-process bridge — `startLiveReplicator`, on
`@ultimat3/realtime/server` since 2026-09-23 (`@ultimat3/testing` no longer exports it), the
row observer the framework's own live tests run on — whenever the database is embedded, and the
ready line says so:

| `db=` | `live=` | What reaches a subscriber |
|---|---|---|
| `embedded` | `in-process` | every repository write **this process** makes — a write made by another process is invisible, which is the bridge's honest bound and holds by construction under `x dev` |
| `external` | `replication` | what the WAL decoder delivers, in this process (`--role replicator`) or in another |
| no `sync` role | `none` | nothing; there is no node to feed |

Never both: with a real database the decoder already carries this process's own writes, and a
bridge beside it would deliver each of them twice. `--json` carries the same fact as `liveFeed`.

An entity the app publishes itself (`recordPublisher`, for a deployment with no replicator) is the
bridge's one exception: it stops carrying that entity's writes to channels, so each row reaches a
channel member once — from the app's publish, as in production. Live queries still hear the bridge.

## Live query pipeline

```
Postgres (logical replication slot)
    │  WAL decode, per-table
    ▼
replicator role  ──► change feed (ordered, per-table, with LSN)
    │
    ▼
NATS subject per table + tenant  ──► every sync node
    │
    ▼
incremental matcher (sync)  ──► for each live query open on this node: does this row move its window?
    │                      (predicate + order + limit evaluated against the changed row only)
    ▼
one read of each window that moved  ──► what differs from the read before it
    │
    ▼
sync role (stateless)  ──► WS frame: {qid, op: insert|update|delete, row, lsn}
    │
    ▼
Solid signal patch — fine-grained, no re-render of the list
```

| Stage | Owned by | Guarantee |
|---|---|---|
| WAL decode | `replicator` (1 per DB) | ordered by LSN, at-least-once. A stream that ends is restarted by the same process from the last LSN it published, on a jittered backoff; `replicator.running` is `false` until it is back |
| fanout | NATS | subject = table + tenant (`x.change.<table>.<org>`, under the app's own prefix); no per-socket state on the bus |
| matcher | `sync` | a change to a table no open window reads costs one lookup |
| read | `sync` | one per window that moved, however many sockets show it. It waits until it would hold the change's commit, one second at most, and is made once more when a commit is visible only later. A node starts eight at a time and a query has four out (`As of 2026-12`) |
| socket | `sync` (stateless, no sticky sessions) | client re-subscribes anywhere; scales on connection count |
| authz | `policy` on the `query` | evaluated at subscribe **and** re-checked on row delivery — a row that fails the policy is dropped, never sent |

The matcher is why this is affordable: whether a window moves is decided from the changed row plus the query's predicate, order, and limit, so a change that moves no window reads nothing. A window that moves is read once per `sync` node, however many sockets show it, and what moved goes out as patches: a value `sql` masks or computes is never sent as it is stored ([what a change reads](Queries-And-Live-Queries#what-a-change-to-a-live-query-reads)). That read is why `live: true` requires a bounded `sql`: no `.limit()` is `X_QUERY_LIVE_UNBOUNDED` when the source is built ([Queries and live queries](Queries-And-Live-Queries)).

## One record per `type:key`

The page holds **one** `RecordStore` per tab, shared by every island through a `globalThis` handle.
It is an identity-mapped store: a record is one value per record type (the entity name) and record key,
however many lists, islands and paths hold it. It shipped in 21.0.0
(`packages/realtime/src/record-store.ts`).

| Consequence | Why it matters |
|---|---|
| A socket patch, an HTTP answer's records and an optimistic write all move the same record | two components rendering post #7 cannot disagree about it, in one island or across two |
| A list holds **ids**; the rows come from the store, for a live and a non-live query alike | a write to a record re-renders every list holding it, with no refetch |
| Two layers: **synced** is server truth, and the **overlay** is every pending optimistic write, replayed over it on every change | rolling back an optimistic write cannot delete a row the server has since sent |
| A patch that omits a field never clears it | two queries may project different columns; a narrower answer must not blank what a wider one renders |
| A row that is not an object, or has no key, is dropped and reported (`X_RECORD_REJECTED`) | a keyless row would overwrite another record |
| A record lives exactly as long as something holds it | the last release drops it, so an infinite scroll is not a leak |
| A list that must grow with the store is `useRecords(type, { where?, order? })` | a `useQuery` list holds its own answer's keys and `useRecords(type, keys)` the keys it was given, so a record a channel's `records` frame adopts reaches neither. The whole-type form shows every record of the type the store holds — `ready` from its first read, ordered by key unless `order` says otherwise, none evicted while it is held. The channel-records counterpart of a live window (25.0.0, #680) |
| An answer is the same object until what it shows moved | `useQuery`, `useRecord` and `useRecords` hand back the previous answer and its `data` array while the status and every row object match, so a poll or refetch that found nothing new re-runs nothing derived from it; a whole-type reader with `where` is not told of a record it neither shows nor would show (29.2.0) |
| A busy feed is throttled by its reader: `useRecords(type, { throttleMs })` | the first change at once, a burst as one notification at the end of the period, the last always landing; `release()` drops what is owed. Absent or `0`: every change. A non-finite or fractional value is `X_INVARIANT` (29.2.0) |
| A reader that only needs to know THAT records moved is `useRecordChanges(types, listener)` | it is called once per store update with the moved keys per type and holds no row and no type, so it pins nothing: re-rendering a server page on a channel's `records` costs no memory. Follow-only, so its island is never held |

**The key comes from the server, on every path.** A browser cannot compute a key without importing
the app's `entity()` declarations, so it never does.

| Path | Where the key is |
|---|---|
| an HTTP envelope | `records`: record type → record key → row, keyed by the entity's `recordProjection` |
| a live snapshot | `keys`, parallel to `rows`, sent only when some key is not its row's `id` |
| a live patch | `key`, sent only when it is not the row's `id` |

So an entity with a **composite primary key can be live**. A non-live `useQuery` lists its records
in the envelope's `records[type]` key order, which `rowsOf` fills in data order. An answer with no
envelope holds its rows itself, and they are not records. A live window whose node named no type
keeps its rows under `?query:<name>` (`unnamedType`), so two unnamed windows never merge two
entities' rows.

## Channels are declared

`As of 2026-09-22`, 21.0.0. A channel is a declaration, never a string. The hub API that
took raw topics (`hub.guard`, `subscribe(socket, topic)`, `publish(topic)`, `publishFrame`,
`channelFrame`, `TopicGuard*`, the `nodeId` option, and a `{ kind: 'topic' }` subscribe target) is
deleted.

A channel is written **once, in two halves on one ref**, the same split as a query's `QueryRef`: an
island holds the browser half and never imports an entity or a database package.

```ts
// app/feed/channel-ref.ts — the BROWSER half: name, params, catch-up read. No entity, no policy.
import { channelRef } from '@ultimat3/realtime';

export const ORG_FEED = channelRef('org-feed', {
  params: ['orgId'],
  catchUp: { name: 'orgFeed' }, // the query re-read on replay-gap or a new epoch
});
```

```ts
// app/feed/channels.ts — the SERVER half, on the same ref. Registers on import.
import { channel } from '@ultimat3/realtime';
import { Post } from '../posts/entity';
import { ORG_FEED } from './channel-ref';
import { feedRead } from './policies';

export const orgFeed = channel(ORG_FEED, {
  records: [Post],  // every param must be a column of each listed entity, or refused
  policy: feedRead, // decided at subscribe, with the params as input
  events: true,     // ephemeral payloads: typing, presence
});
```

```ts
// in an island: the ref, never the server half (which would bundle the entity and its driver)
import { useChannel } from '@ultimat3/realtime';
import { ORG_FEED } from './channel-ref';

declare const orgId: string;
const feed = useChannel(ORG_FEED, { orgId }, { onEvent: (event) => console.debug(event) });
```

`channel(name, { params, catchUp, policy, … })` in one call still exists for a channel no browser
holds. **`policy` is required** on either form: a declaration without one is refused
(`X_CHANNEL_DECLARATION_INVALID`), and a public channel says so with `policy: allow('public')`.
A `catchUp` passed as the query itself must decide with the channel's own `policy` object — the
read is served with the channel params as input, so a wider rule answers what the subscribe
refuses — or `channel()` throws `X_CHANNEL_CATCHUP_POLICY_MISMATCH` at load.
The reference app's idiom is `examples/dummy/apps/web/app/posts/channel-ref.ts` beside `channels.ts`. The catch-up
query's name is written by hand on the ref, and no check reads it: `X_QUERY_REF_DRIFT` covers a
`useQuery` ref ([the read hook](Queries-And-Live-Queries#the-read-hook-precisely)), not a channel's
`catchUp`.

| Fact | Rule |
|---|---|
| a policy subject | `row: ({ params, ctx }) => …` loads what the policy decides about, the way an action's `row:` does |
| registration | `channel()` registers itself in the process's channel table. `new ChannelHub({ transport, sockets })` serves every declared channel |
| subscribe | by declared name + params. An undeclared name is `X_TOPIC_FORBIDDEN`, and so is a policy denial, latched per (socket, topic) until the session changes. Two more are denials before the policy runs: an anonymous socket on a channel that declares `row`, and a `row` loader the tenant guard refused |
| re-authorization | when a socket's grant is renewed every seat is decided again. An open socket hears of a changed rule then and not before, `mfa.requiredFor` included: at the first pass after `credentialTtlMs` (five minutes). A pass starts every 30 s and asks socket by socket, so one over many sockets, or a slow authenticator, takes longer. A rule that throws fails HTTP requests, and leaves an open socket its old actor for as long as it throws, or for as long after its last answer as the app says with `configureAuthenticator(resolve, { reauthFailureLimitMs: 900_000 })` (`As of 33.5`; at or under `credentialTtlMs`, five minutes unless you say, it is refused with `X_INVARIANT`, since the first failure would close every socket): the socket is then closed `1013 X_SOCKET_AUTH_UNAVAILABLE` and the page dials again after a delay of its own, still signed in, its queued writes kept. Denied: dropped, and refused to the client under its sid. An actor with another id, org, grants or facts than the last hears nothing on a seat until its policy has said yes; a renewal that changes none of those interrupts nothing. Undecided (the policy or loader raised): kept but **suspended**, and asked again every 30 s (`reauthenticateIntervalMs`). After the yes a records channel is sent what it missed, in order, or `replay-gap` when that is more than the node keeps. Events are not kept: on an events-only channel a page that gave its `position` gets `onGap` when one went by. No answer at all for 10 s (`grantRefreshDeadlineMs`): the socket is closed with `1008` and dials again, so every seat is decided afresh and no other socket's sign-out waits on it |
| the first join | a join with no cursor on a channel that carries records is answered with **one** `replay-gap`, so the client runs one catch-up read. Rows written between a page's render and its join are otherwise never seen. A resubscribe with `since` replays from the ring, or gets `replay-gap` when `since` fell out of it (`channel-logs.ts`, `resume`). A `since` that is already current is answered too — the `records` frame at that cursor, carrying nothing — so `useChannel()` leaves `joining`; an `events`-only channel leaves it on its first `events` frame, which is its presence roster (an empty one with `presence: false`) |
| records | rows of the listed entities travel as `records` frames, carrying `seq` and `epoch`, into the record store; read them back as a list with `useRecords(type, { where?, order? })` |
| a missed change | a hole in a producer's `seq` on the change bus, or a bus that reconnected, tells every member of every open records topic `replay-gap` at a new epoch, beside the live windows' re-snapshot (24.0.0, #681) |
| records with no replicator | `recordPublisher({ transport, entities })` on `@ultimat3/realtime/server` puts an app's committed rows on the change bus, sequenced per producer; every node delivers them as `records`. Channels only — a publisher has no commit position to order a live window by. Under `x dev` a claimed entity is no longer also carried to channels by the in-process bridge, and a sync node carries each table from ONE producer kind — the first it saw — dropping the other's changes under `X_REALTIME_PRODUCER_CONFLICT` (25.0.0, #682). Rules: the package README, *Channel records with no replicator* |
| `useChannel()` states | `joining` → `live` on the node's first answer to every channel that carries `records` or `events` (an `events` channel's is its roster, empty on a node without presence and on a channel with `presence: false`); `catching-up` while a `replay-gap` re-read runs; `offline`; `failed` with the coded refusal — a **decision** (a policy denial, an undeclared channel, a cap) and nothing else. A node whose bus is away refuses with `X_TRANSPORT_UNAVAILABLE`, which is its condition and not its verdict: the membership reads `joining` and is `live` again on the node's next answer ([a bus outage, seen from an open page](#a-bus-outage-seen-from-an-open-page)). The table is in the package README, *What `useChannel()` reports* |
| events | on a channel declared with `events: true`; otherwise `X_CHANNEL_DECLARATION_INVALID`. **App code** — a job, an action — calls `publishChannelEvent(decl, params, event)` from `@ultimat3/realtime/server`: it publishes on the process's own bus, in every role, with no hub (27.5.0). The `sync` node's own code holds the hub and calls `hub.publishEvent(decl, params, event)`. Same frame, same subject. At-most-once, never stored, never replayed: an event says "re-read", never "here is the state". Call it **after COMMIT** — nothing here sees a transaction |
| events before the join | a page of an events-only channel takes `await captureChannelPosition(decl, params)` (`@ultimat3/realtime/server`) **before** it reads its data, and hands it over as `useChannel(ref, params, { position, onEvent, onGap })`. An event published between the read and the join, or a position older than 24 h, is one `onGap()`, held back while the socket takes no frames: call `scheduleRefresh()` there. It says "read again" and replays nothing. A channel that lists `records` takes no position: `X_CHANNEL_DECLARATION_INVALID` |
| events, heard by server code | `subscribeChannelEvents(decl, params, handler)` from `@ultimat3/realtime/server` listens on the same bus and subject in any role — another process's publish included, under NATS every node's — and resolves once the bus holds the subscription; `unsubscribe()` or `using` ends it. `nextChannelEvent(decl, params, { timeoutMs, signal?, match? })` waits for one: the event, `null` at the deadline, the signal's `reason` on abort. Subscribe first, read, then wait; read again whatever it answers — at-most-once, so `null` is not "nothing changed" (#1594) |
| events with no replicator | a channel that lists no `records` reads no committed change, so it needs no replicator, no replication slot and no `REPLICATION` grant: `NATS_URL` set for every role, a `sync` role, and the publishers. A node that serves no `live: true` query and no `records` channel boots on a real database with `live=none` and is never `X_REALTIME_TOPOLOGY` (27.5.0) |
| presence | a roster arrives as an `events` frame `{ presence: op, members, total? }`. Read it with `readPresence(frame.event)` in the channel's events handler. There is no separate presence frame |
| events without presence | `channelRef(name, { params, presence: false })` (`As of 33.7`), or the same option in the one-call `channel(name, { … })`. Joining a channel with `events: true` is being in its room: the join and each beat of each open page (every 10 s) write to the bus and read the whole roster. A feed that only says "read again" has no use for it, and with `false` a join, a beat and a leave write and read none. What stays is the node's one subscription to the topic, made with the first page on it and dropped with the last. 300 open pages with two such feeds, and no `position`: 313 messages a second to NATS, 736 back and 126 roster reads, against none. Events arrive as before, and `useChannel()` is `live` on the node's answer. `position` and `onGap` work too, at their own price: the position is read on the bus at the join and, from the shared worker, on each beat. `usePresence()` on such a ref throws `X_CHANNEL_DECLARATION_INVALID`, on a server render too, since an empty list would read as "nobody is here". `useChannel()` given `onPresence` throws it in the browser; a server render calls no handler. So it is said on the ref, which the page holds: beside a ref, in `channel(ref, { … })`, it is refused, and so it is on a channel without `events: true`, which has no roster to do without |
| an events-only island | an island whose only realtime is `useChannel` / `usePresence` / `useConnection` is never hidden and never waits for the page's restore ([above](#which-islands-wait-for-the-pages-restore)) |
| the browser | `useChannel(decl, params, handlers?)`; `topic()` is the one way to spell a topic, and `bun run channel-literals` refuses any other |
| the manifest | lists every channel (`describeChannels`, on `@ultimat3/realtime/server`). In a contract diff these are **breaking**: a channel removed, its params changed, its policy narrowed, a record type no longer carried, `events` switched off, `presence` switched off |

### A tenant param is the subscriber's org

`As of 2026-11-17` (31.41.0). A channel param that names a records entity's tenant column — `orgId` on
`records: [posts]` — must equal the subscribing actor's org, checked by the hub before the policy
runs: the topic `org-feed.<orgId>` IS that org's stream of records, events and presence. Another
org's value is `X_TOPIC_FORBIDDEN` (cause `X_TENANCY_ACTOR_MISMATCH`), an actor with no org
`X_TENANCY_ACTOR_ORG_REQUIRED`, a proven `crossTenant()` scope passes. So `policy: can('post:read')`
is enough: the policy decides the permission, the mechanism decides the tenant — the same split an
HTTP read has.

`As of 2026-11-19`. A channel keyed by any other param — `room-feed.<roomId>` on `records: [messages]` — carries every
org's rows that name that room, and its subscribe cannot know which. So the mechanism decides per
row: a tenanted row reaches only the members whose org is the row's tenant, live and on a `since`
replay alike; every other member receives that frame's `seq` alone, carrying no record, key or
`write`, so its cursor stays whole. A row naming no tenant reaches no member; an untenanted entity's
rows, and every row on a topic keyed by the tenant column, reach every member as before
(`channel-tenant.ts`, `rowTenant`). The catch-up read is a query, tenant-scoped by
`@ultimat3/entity` like every other.

`As of 2026-12`. A channel that lists no `records` names no entity, so its policy decides alone. When
it seats an actor on another org's value of a param that some entity calls its tenant column, the
node logs `channel.tenant_unchecked` once for that channel, with the edit; the next major refuses the
seat. Compare the org in the policy, or say `allow('public')`.

## A channel event re-reads the page

`As of 30.0.0`. For a server-rendered page with nothing to push but "this changed": the channel
says **when**, the server's page says **what**. An event is at-most-once, so a slow safety re-read
sits beside it.

```ts
// in an island on the page: the event schedules, the router re-reads when the visitor is idle
import { visibleInterval } from '@ultimat3/core/page';
import { type ChannelRef, useChannel } from '@ultimat3/realtime';
import { scheduleRefresh } from '@ultimat3/render/client';
import { onCleanup } from 'solid-js';

declare const ORG_FEED: ChannelRef<'orgId'>; // the ref above, from `./channel-ref`
declare const orgId: string;
useChannel(ORG_FEED, { orgId }, { onEvent: () => scheduleRefresh() });
// the event is at-most-once: a safety re-read every 30 s, hidden tabs skipped
onCleanup(visibleInterval(scheduleRefresh, 30_000));
```

`As of 2026-12`. **Keep the subscribing island mounted through its own refresh.** Without
persistence, the refresh scheduled by `scheduleRefresh()` unmounts the island and releases its
channel subscription. When it is the last holder, the channel is dropped, then joined again by
the replacement island. Events in that drop/add gap are silently missed: the channel can say
`live` again while the page still shows stale state.

Wrap the subscribing island in an element with `data-x-persist="org-feed-listener"`, using the
same nonempty value in both the current and refreshed documents. If the wrapper also appears on
other routes, include `orgId` in the value (for example, `org-feed-listener-42` for org 42) so
it matches only for the same channel and parameters.

During [the swap](Client-Navigation#the-swap), the router carries the live wrapper across without
unmounting its island, so it stays subscribed through the refresh. Keep the server-rendered content
that must refresh outside the wrapper. Persistence closes the refresh's subscription gap, not the
initial visit's gap between the server read and the first join. Events remain at-most-once: keep
the 30 s safety re-read above.

| Piece | Why it is that one |
|---|---|
| `scheduleRefresh()`, not `refresh()` | a burst of events is one re-read; nothing swaps under an open dialog, a focused field, a selection or a scroll ([Client navigation](Client-Navigation#scheduling-a-refresh)) |
| `visibleInterval` from `@ultimat3/core/page` | the poll a hidden tab and a lost session stop; an island that only polls reaches no realtime ([Client data](Client-Data)) |
| rows, not a page | `useQuery(ref, input, { live: true })` stays the idiom: this is for a page whose rows no island holds |

A page with no router does nothing on a `scheduleRefresh()`: it never reloads under a reader. Pause
toggles, a flash on change and a "live" dot are the app's.

## A live tail: one visitor's own stream

`As of 2026-12`. A log tail, a build's output, another system's feed: lines that belong to one visitor's query and
to no row of yours. It needs no poll, no channel and no `sync` role: a
[streamed action](Actions#streaming-stream-and-an-async-generator) relays them from the `web` role, under the
action's own policy.

```ts
// app/logs/actions/tail-logs.ts
import { action } from '@ultimat3/action';
import { can } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';

/** Yours: the lines past `after`. It returns when `signal` aborts. */
declare function readLines(
  from: { readonly service: string; readonly after: string },
  signal: AbortSignal,
): AsyncIterable<{ at: string; line: string }>;

const STREAM_MS = 20_000; // under drain.deadlineMs (25 s) and the request deadline (30 s)

export const tailLogs = action({
  input: t.object({ service: t.string, after: t.string }),
  output: t.object({ after: t.string }),
  stream: t.object({ at: t.string, line: t.string }),
  policy: can('logs:read'),
  async *handle({ input, ctx }) {
    const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(STREAM_MS)]);
    let after = input.after;
    for await (const line of readLines(input, signal)) {
      after = line.at;
      yield line;
    }
    return { after };
  },
});
```

```ts
// in the island: the page rendered the newest lines, this goes on after them
let after = props.after;
const left = new AbortController();
const read = async (): Promise<void> => {
  try {
    const lines = browserClient.tailLogs.stream({ service, after }, { signal: left.signal });
    for await (const line of lines) {
      after = line.at;
      show(line);
    }
  } catch (error) {
    if (!left.signal.aborted) throw error;
  }
};
const stop = visibleInterval(read, 1_000); // from '@ultimat3/core/page'
onCleanup(() => {
  stop();
  left.abort();
});
```

| Rule | Why |
|---|---|
| the stream ends itself, and the page opens the next one where it stopped | one that never ends holds a deploy for the whole drain (25 s, measured) and is then cut. It also asks the policy once and never again: reopened, a visitor who lost the permission is refused within `STREAM_MS` |
| `after` is a position the source orders by | it is what makes a reopened, or a broken, stream go on with no line lost and none twice |
| `visibleInterval`, and no call of `read` beside it | it never overlaps two streams, opens none in a hidden tab, waits longer after each failure and stops when the session is lost |
| `ctx.signal` reaches the source | the visitor leaves, and the read behind the stream ends with them |
| HTTP/2 at the edge | over HTTP/1.1 a browser opens six connections to an origin, and each tail holds one |
| many visitors, one feed | read it once in a job and `publishChannelEvent`: the channel says there is more, the page reads it ([above](#a-channel-event-re-reads-the-page)) |

## What each role needs from the bus

The bus is the `transport` adapter port: `NATS_URL` set builds the NATS transport, unset the in-process one, and `transport:` in `apps/<app>/runtime.ts` replaces that decision with any `Transport` from `@ultimat3/realtime/adapter` — already connected, and not closed by the boot ([Adapters](Adapters#transport)). There is no `setChannelTransport` and no `realtime.transport` config key (31.0.0).

With `NATS_URL` set every role holds a connection, and only two cannot work without one (`As of 2026-10`). The role decides, not the transport: a role that only **publishes** sends channel events and cache invalidations, and both mean "re-read".

| Role | Uses the bus to | At boot | NATS down while running | JetStream at boot | `transport` check |
|---|---|---|---|---|---|
| `sync` | serve sockets: subscribe to changes and channels, hold presence | **awaits** the dial, retried on backoff for 15 s (each attempt has a 4 s connect timeout, so a server that accepts and says nothing still fails attempts inside the wait), then refuses the boot with `X_TRANSPORT_UNAVAILABLE` naming the server, the wait, the last attempt's failure and the variable to check | keeps its sockets and reconnects on its own; a page's beat is refused `X_TRANSPORT_UNAVAILABLE` meanwhile ([below](#a-bus-outage-seen-from-an-open-page)); windows re-snapshot and members re-join on return | **required at the dial** — no `-js`, no boot | `failing` |
| `replicator` | publish committed changes to the nodes | **awaits** the dial, same 15 s, same refusal | a publish refused because the bus is away is retried in place — the same envelope, three more attempts over 2 s — so a NATS restart costs no stream restart; past that the run ends and the takeover loop resumes from the last published lsn | not asked for | `failing` |
| `web`, `worker`, `scheduler` | publish channel events (`publishChannelEvent`) and cache invalidations; receive peers' invalidations | **does not wait**: dials in the background on a jittered backoff (500 ms doubling to 30 s) and boots, serves and runs jobs meanwhile | stays up and ready; resumes on its own, no restart | not asked for | `degraded` |
| `migrate` | nothing | never dials | — | — | — |

`x dev` is one process running several roles, and it never goes down for the bus. With `sync` in the set (the default) it waits **3 s** for NATS (`DEV_BUS_WAIT_MS`), then boots without it: the refusal a `ROLE=sync` container would have exited on is logged once at `warn` (`ultimate bus is away: x dev serves without live until it answers`, with its `code`, `cause` and `fix`), the dial goes on in the background, pages, jobs and tasks run, and the `sync` node stays mounted and **not ready** — an upgrade is shed with a 503 and a retry delay, so an open page keeps asking. When NATS answers the node starts (`sync node started: the bus answered`) and those pages go live with no restart. `checks.transport` is `degraded` there, never `failing`, so a bus lost under a running `x dev` leaves `/readyz` at 200. With `--role web,worker` nothing waits at all. A **container** is unchanged: `ROLE=sync` and the replicator keep the 15 s refusal, because they have nothing else to serve. `realtime.enabled: false` starts neither realtime role, so no process of such an app waits for the bus — the connection is still dialled in the background, because cache invalidation between replicas crosses it.

| While the bus is down, on a publishing role | What happens |
|---|---|
| `publishChannelEvent(…)` | rejects at once with `X_TRANSPORT_UNAVAILABLE` — never parked behind the dial. Catch it and log: the event said "re-read", and a subscriber that reconnects re-reads anyway |
| a publish made while the client is **reconnecting** | refused the same way, from the moment the client's socket closes. The `nats` client would otherwise buffer it without bound and replay it when the server returned, and it has no option to forbid that. One window remains: a connection whose packets are silently dropped — a server that accepts the socket and then says nothing — still reads as connected until two pings go unanswered (10 s apart; measured against a real server through a relay that stops forwarding: detected 30 s after the silence began, where the library's default is six minutes), and a publish made inside it is taken and lost. A KV **request** has an answer to wait for, so it is never buffered: inside the window it fails after its 5 s timeout, and once the client knows it is disconnected it is refused at once |
| an action's `invalidates` / `invalidateTags` | every local tier, Redis and the CDN are cleared as usual; the broadcast to the other replicas fails into `report.errors` (`tier: 'broadcast'`, logged as `cache.invalidate.partial`) and the write succeeds. **The refused tags are kept and published when the bus returns** — de-duplicated, at most 1,024 of them; past that the process owes one *flush-all* instead, so nothing grows with the outage. Until then another replica's in-process `lru` copy and its tag-revalidated ISR page are stale |
| when the bus returns | every process whose connection was down **drops its in-process tier and marks its tag-revalidated ISR pages stale** (`flushProcessTiers`): it heard no peer for a window nobody measured, so nothing in its own heap is known fresh. One cold `lru` per replica per outage — sized for by the database, not hidden. A replica that receives a peer's flush-all does the same. Redis and the CDN are not touched: whoever ran a bust cleared those |
| `/readyz` | 200 in both `health.readiness` modes, `checks.transport: 'degraded'` |
| `/readyz?deep=1` | 503 — the reading a monitor alerts on |
| the log | the boot line `{"msg":"ultimate started",…,"bus":"nats(connecting)"}` (`nats(up)` when it already is, `in-process` with no NATS); `{"msg":"ultimate bus","bus":"nats(up)"}` when the dial lands, and again after every recovery. Everything else is [one outage, said rarely](#what-an-outage-logs) |

**A value larger than the bus accepts holds nothing back** (`As of 2026-12`). Over the server's own
`max_payload` (1 MiB unless you raised it) a changed **row** goes out without its largest values, every
node reads the affected windows again, and the replicator logs `realtime.change_oversized` once per
table with the columns. A channel event or a presence value is refused to its caller with the size:
publish an id and let the page re-read.

**No row, tenant or table stops the feed** (`As of 2026-12`). Whatever one change holds, the changes
behind it go out:

| The change | What the replicator does | What a page sees |
|---|---|---|
| its tenant id, or its table, is longer than 256 characters | names it by a fixed-size digest in the bus subject; the envelope carries it whole, and that is what a node reads | the change |
| it holds a value its entity refuses: `infinity` in a timestamp, an enum value the code no longer names | sends its key and its tenant, and logs `realtime.change_unread` once per table | that tenant's lists of the table are read again; each reads the same row, so its own error is there |
| the bus is up and refuses it every time it is offered | sends it with no row, then tells every node that one is missing and passes over it: `realtime.change_skipped`, once per table, with the table and the size | every list is read again |
| the bus is away, or takes nothing at all | waits, `/readyz` false: no node could be told | the change, once the bus is back |

A column used as a channel param may hold more than the 2,048 characters a topic can: that row is on
no topic of **that** channel, which nobody could have joined, and on every other channel as usual.

### A bus outage, seen from an open page

A page that is open when NATS goes away keeps its socket: the `sync` node does not close it, and nothing is reloaded. What the page reads, `As of 2026-10`:

| Moment | The node | `useChannel()` | `usePresence()` | `useQuery({ live: true })` |
|---|---|---|---|---|
| the bus goes away | keeps every socket and every seat; cannot read or write presence, receives no change and no event | `live` until the page's next beat (≤ 10 s) | the last roster | `live`, with the rows it has; no patch arrives |
| each beat while it is away (every 10 s) | answers the membership's `subscribe` with an `ack` carrying `X_TRANSPORT_UNAVAILABLE` under its sid | **`joining`** — asked, unanswered. Never `failed`; `error()` stays `undefined` | the last roster | unchanged: the beat re-sends channels only, and a live subscribe never touches the bus |
| a page **opened** during the outage | seats it if it can; refuses the same way if it cannot | `joining` | empty | `live` once its snapshot lands — the read is the database's |
| the bus returns | re-binds its subscriptions, tells every records topic `replay-gap` at a new epoch and marks every live window for a re-snapshot (`live.bus_reconnected`) | a `records` channel: `catching-up` → `live` at once, on the gap | — | re-snapshotted on its next delivery |
| the next beat after it (≤ 10 s) | the member is gone from a restarted server's bucket, so it is joined again under the same socket id; the roster is sent | an `events` channel: **`live`** on that roster | the fresh roster | — |

Until 2026-10-10 the refusal marked the membership `failed` and nothing cleared it: events flowed again and the page read `failed` until a reload, while a new tab was `live` at once.

| Rule | Detail |
|---|---|
| what is transient | exactly one code, `X_TRANSPORT_UNAVAILABLE` (`client-channels.ts`, `isTransientRefusal`): the node's bus is away, or the node is draining |
| what is terminal | every other refusal: `X_TOPIC_FORBIDDEN` (a policy denial, an undeclared channel), a cap (`X_SUBSCRIPTION_LIMIT`), an auth failure. `failed`, with `error()` the node's own coded refusal |
| the retry | the beat itself. A membership is re-asked every heartbeat whatever its state — that is what the presence heartbeat already is — so an outage adds no timer and no load, and no backoff is needed: one frame per topic per 10 s is the healthy rate |
| a state the outage does not touch | `catching-up` (a read in flight), a `failed` catch-up read, a terminal `failed`, `offline` |
| a live query | not on this path: a live subscribe reads the database and never the bus, and the beat re-sends channels only. A refusal that is a decision stays `failed`. One that may pass (`X_DB_UNAVAILABLE`, any code classified `retryable`, a rate limit) carries `retryAfterSeconds`, and the page asks again by itself: never before that delay, up to 30 s apart as refusals repeat, spread so that a failover's pages do not return together (`client-retries.ts`). Until 2026-12 it stayed `failed` until a reload |
| every tab | one socket per origin (the SharedWorker): the engine's own beat is the re-ask, and the refusal and the answer are routed to every tab holding the topic |
| a records-only channel on a seated socket | its beat touches nothing on the bus, so it is **not** refused and reads `live` through the outage, with no row arriving; the `replay-gap` on return repairs it |
| a channel with `presence: false` | its beat asks the bus for no roster, so the node goes by its own connection: known to be away, the beat is refused as above and the page reads `joining`. A server that only stops answering is known to be away within 30 s, and not at the first request that waits in vain |

### What the server calls a connection

`ultimate/<app>/<role>/<host>/<pid>` (`As of 2026-12`) — `<app>` the installed service name, `<role>` `ROLE` (unset: `web`), `<host>` the pod's hostname, `<pid>` the process (two supervised `sync` children in one container differ only there); anything outside `[A-Za-z0-9_.:-]` becomes `-`. What `nats server report connections` and every `Slow Consumer` line print. Before, every connection of every app was `ultimate`. Override: `new NatsTransport({ …, name })` from `@ultimat3/realtime/server` (`NatsTransportOptions.name`).

### Two apps on one NATS account

**Every subject the framework puts on NATS names its app** (`As of 2026-12`). `NatsTransport` scopes each publish and subscribe through one builder (`packages/realtime/src/bus-subject.ts`): the subject the code writes, `x.change.<table>.<orgId>`, travels as `x.app.<app>.x.change.<table>.<orgId>`, and a handler is handed back the unscoped one. Presence keys in the KV bucket start with the same `<app>` token. Before, the change feed named no app and every `sync` node subscribed to `x.change.>`: two apps on one account received each other's rows.

| Crosses the bus | Wire subject or key |
|---|---|
| change feed, handover, resync | `x.app.<app>.x.change.…` |
| channel records and events | `x.app.<app>.x.channel.…` |
| device-socket claims | `x.app.<app>.x.device.…` |
| cache / ISR invalidation (`x.cache.invalidate`, sent by `@ultimat3/cli`) | `x.app.<app>.x.cache.invalidate` — on NATS, and on the Redis pub/sub channel when the cache bus is Redis (`REDIS_URL`, no NATS) |
| presence (`NATS_KV_BUCKET`, default `x_presence`) | key `<app>.<room>.<member>` |
| channel positions (`NATS_RETAINED_KV_BUCKET`, default `<NATS_KV_BUCKET>_retained`) | app-scoped token per topic, retained for 24 hours independently of presence |

Grant every position reader and writer access to the same retained bucket, including `web`, `sync`, and any `worker` or `scheduler` that publishes channel events advancing a position. The bucket is asserted on every read of a position and at most once a second by writes, not on dial. A feed-only `replicator` never accesses it. If `shop` and `shop_retained` are already presence buckets for different apps, give the `shop` app a distinct companion such as `shop_positions`. The framework never resizes existing streams. If an old token is missing after cutover, the client re-reads its state.

As of 2026-12, upgrade and drain all `sync` nodes before upgrading position readers or writers to retained storage. Old sync nodes compare only the presence bucket: the subject bridge does not make a new worker update that bucket, so an old sync node can incorrectly confirm an old web node's token. The equality guard runs only on upgraded sync nodes; mixed sync versions are not a safe retained-position cutover.

Keep `NATS_LEGACY_SUBJECTS` on throughout this rollout. Upgraded sync nodes treat equal tokens as `unknown` while it is on. Captures made by upgraded web nodes while it is on remain `unknown` even if their first join occurs after the bridge is disabled: an old writer's presence-only update may already have expired. After every position reader and writer has upgraded and agrees on the retained bucket, turn the bridge off on all roles. A fresh page read then captures a comparable token. Do not roll sync back while retained-only writers remain active.

Serialize stream age changes with writes: pause and drain every writer, edit the stream, then resume a second later. A process asks `STREAM.INFO` once a second and not once a write (since 33.6), and the check and the KV publish are not atomic; a concurrent `STREAM.UPDATE` can shorten an acknowledged write. A raised `max_age` counts at once. This limitation applies to presence refreshes and retained positions too.

With no `NATS_URL` nothing refuses a TTL: the in-process bus keeps a key for as long as it is told. It warns once where NATS would refuse (`fake.realtime.ttl`, in development and under `bun test`; since 33.6), by the limit a bucket of this boot would have: the presence TTL, and at least 60 seconds.

- `<orgId>`, for a consumer or a permission of your own (`As of 2026-12`): an id of letters, digits, `_`, `-` and single dots inside it is spelled as it is, except `_` itself and one that starts with `_b64_`. Those two and any other id are `_b64_` and their base64url: `acme:eu` is `_b64_YWNtZTpldQ`, an id `_b64_YWNtZTpldQ` is `_b64_X2I2NF9ZV050WlRwbGRR`, `_` is `_b64_Xw`, and `~x` is `_b64_fng`. A change with no tenant is `_`, and a spelling over 256 characters is replaced by `~` and a 43-character digest of it. So no two ids share a spelling. The framework's nodes never read it: they subscribe to `x.change.>` and take the tenant from the message's `orgId`. In code: `` `_b64_${encodeToken(id)}` ``, `encodeToken` from `@ultimat3/realtime/server`.
- `<app>`: the boot passes `app.config.ts`'s `name` (`selectBus({ app })`, `startCacheTiers({ app })`), so every role of one app resolves the same one whatever `OTEL_SERVICE_NAME` says per role. Bare `selectTransport(env)` / `new NatsTransport()` with no `app` take the installed service name, fixed at first use. Each UTF-8 byte outside `[A-Za-z0-9_-]` becomes `=XX` (`=` included; empty is `=`): reversible, so `shop.eu` (`shop=2Eeu`) and `shop_eu` are two namespaces. Before, both were `shop_eu`.
- **The namespace prevents accidental crosstalk only. It is not an authorization boundary.** Any client holding the shared credentials can publish or subscribe to `x.app.<another-app>.>` and read another app's presence keys. Isolation against such a client needs one of:

  | Boundary | How |
  |---|---|
  | an account per app | each app its own NATS account and credentials (`docs/ops/04-datastores.md`) |
  | per-app subject permissions | choose separate presence and retained buckets per app. The app's user may publish and subscribe only on `x.app.<app>.>` and `$KV.<its bucket>.>` for each bucket it uses. Grant publish on `$JS.API.STREAM.INFO.KV_<its bucket>`, `$JS.API.STREAM.CREATE.KV_<its bucket>`, `$JS.API.DIRECT.GET.KV_<its bucket>` and `$JS.API.DIRECT.GET.KV_<its bucket>.>` for each such bucket, not `$JS.API.>`. Subscribe to `_INBOX.>` for replies. |

  While `NATS_LEGACY_SUBJECTS` is on, apps on **one account** share the bare subjects by design, so per-app subject permissions hold only once it is `0` on every role. An account per app is unaffected: bare subjects never cross accounts.
- The job queue's wake is Postgres `LISTEN/NOTIFY`, never NATS: not scoped here.

**A rolling deploy loses no bridged message: `legacySubjects` bridges old and new nodes of one app**. `As of 2026-12` it is on by default and stays on until you set `NATS_LEGACY_SUBJECTS=0`; only a [major](Stability) can change the default. Presence is not bridged (below).

| Publisher → subscriber | Heard through |
|---|---|
| new → new | the scoped subject, once: the bare copy is marked — the `X-Ultimate-App` header and an `x-ultimate-app` key in its JSON payload — and dropped |
| new → old | the bare copy every new publish also sends |
| old → new | the bare subject every new subscription also holds; no header, so kept |
| old → old | unchanged |

The payload mark is there because a header is not enough: a `connect` client written against 32.0's port, `publish(subject, payload)`, drops the headers, and every subscriber delivered both copies. Every framework payload is a JSON object or array, and a 32.0 receiver reads named keys and array strings only, so the extra key reads as the unmarked frame. A payload that is neither is **not bridged**: through such a client it would go out unmarked, heard twice by its own app and once by every other; it reaches new nodes only. A bare subscription never delivers a subject under `x.app.`: `subscribe('>')` hears its own app once and no other app's scoped subjects — while the bridge is on, it still hears another app's unmarked legacy messages (below). A bare copy the server refuses is reported through `onError`, never a rejected `publish()`: the scoped copy already went out, and a retry would deliver it twice.

Until every node of every app on the account is upgraded, a new node still hears a bare message from another app's OLD node, and an old node hears every new node's bare copy: there is no way to tell whose an unmarked message is. **So while the bridge is on, apps on a shared account — or a shared Redis, on the Redis cache rung — are not isolated**, and every boot on NATS says so once, at `warn`: `ultimate bus bridges legacy subjects`, its `fix:` naming the variable (`runtime-bus.ts`). The Redis cache rung writes no such line: its bridge is on under the same default, silently. Once every app on the account runs 32.1.0 or later, **`NATS_LEGACY_SUBJECTS=0`** in every role's environment stops the bare copies and the bare subscriptions — on NATS and on the Redis cache channel alike.

| `NATS_LEGACY_SUBJECTS` | Means |
|---|---|
| unset, blank, `1`, `true`, `on` (any case) | the bridge is on: the default |
| `0`, `false`, `off` (any case) | off: scoped subjects only |
| anything else | `X_TRANSPORT_PROTOCOL` at boot, on every rung — the value is never guessed |

Read once, by `selectTransport` (the NATS bus) and by the cache bus's selection (Redis). In code: `selectTransport(env, { legacySubjects })` wins over the variable. On Redis there are no headers: the bare copy carries the app as one more frame element (`{ "app": "<app>" }` in a bust array, an `app` key on a flush-all), which a pre-namespace replica skips. A bare copy Redis refuses is `cache.broadcast.legacy-publish-failed` at `warn`, never a rejected publish: the scoped copy already landed. Presence does not bridge: a new node reads scoped keys only and an old node bare ones, so while both serve sockets each lists only the members on its own generation. A member stays missing from the other generation's list until its socket reconnects to an upgraded node, not for a TTL: an old node keeps renewing its members until it stops, so the rosters converge once the last old node is gone.

### What an outage logs

One outage is one fact. Each condition below is written on its 1st, 2nd, 4th, 8th, … failure and once more when it ends (`outageLog`, `isOutageMilestone`, on `@ultimat3/core`), at a level chosen by what the process can still do: **`warn`** for one that is degraded and serving, **`error`** for one that cannot do its job.

| Line | Level | Where | Written |
|---|---|---|---|
| `sync.bus_unavailable` `{ operation, failures, error }` | `error` | `sync` | failures 1, 2, 4, 8, … of anything on the node that needed the bus — a page's refused beat (`operation: 'sync.frame'`), a presence sweep, a presence leave. One count for the node, and the error monitor is sent the same failures and no others |
| `sync.bus_unavailable recovered` `{ after }` | `info` | `sync` | once, when the bus answers |
| `nats transport error` `{ transport, subject, code, error }` | `warn` | every role | a connection drop the library is still reconnecting from: once per quiet spell, then only counted. `As of 2026-12`; before, every drop was its own `error` line (one app: 5,000 in 48 h) |
| `nats transport error` … `the reader lost the protocol framing (parse error [<state>]; ~N chars of buffered input discarded); reconnecting at once` | as the outage it starts | every role | the client's parser met a byte it could not frame: the connection is replaced at once, never left unread until the ping gives up on it (up to 20 s). The discarded bytes are never logged — they are other messages' payloads. `As of 2026-12` (`nats-reader-watch.ts`) |
| `nats transport outages` `{ transport, outages, windowMs, longestMs, eventLoopLagMs }` | `warn` | every role | at most once a minute (`OUTAGE_SUMMARY_WINDOW_MS`), only for a window that held drops past the first; a pending window is said on close. `eventLoopLagMs`: the largest lag read at any drop of the window, or now |
| `nats transport dropped under event-loop lag` `{ transport, eventLoopLagMs, thresholdMs }` | `warn` | every role | with a drop, when the loop's p99 lag over the last 10 s — or a stall still in progress, if longer — is above 1 s (`DROP_LAG_WARN_MS`) — so it can fire with a p99 of 0 when the socket callback beats an overdue sample. A correlation, not proof: a network drop during a stall writes it too; the server's `Slow Consumer` line for the connection confirms the loop stopped reading its socket. Read off core's `process.event_loop_lag` events (one a second wherever process metrics run; none, and this line never fires), heard while the transport is open. `As of 2026-12` |
| `nats transport error` `{ transport, subject, failures, code, error }` | `error` on `sync` and the replicator, `warn` on `web`, `worker`, `scheduler` | every role | past the reconnect budget only — failures 1, 2, 4, 8, … of each refused re-dial. The library giving up on a client (`…reconnect budget was spent; re-dialling`) is always written — once per client |
| `nats transport error` `{ transport, subject, code, error }` — `subject` a NATS subject, no `failures` | `error` | every role | a FAULT, not an outage: a subscriber that threw, a re-subscribe the server refused. Written every time, on any role, the reconnect budget untouched — tell it from a spent budget by `subject` and the missing `failures` |
| `nats transport recovered` `{ transport, after }` | `info` | every role | once per recovery |
| `cache.invalidate.partial` `{ …report, failures }` | `warn` | a publisher | refusals 1, 2, 4, 8, … **per failing tier** (`broadcast`, `redis`, …). Every bust's report still carries its `errors`, and `/_x` still records every bust |
| `cache.invalidate.partial recovered` `{ tier, after }` | `info` | a publisher | once, when that tier clears again |
| `cache.broadcast.subscribe-failed` `{ attempt, error }` · `… recovered` `{ after }` | `warn` · `info` | every role | silent for the first 10 s of the boot subscribe (`FIRST_DIAL_GRACE_MS`: the bus's first dial is still in progress, and the subscribe lands within it on a healthy pod); past that the first refusal and then attempts 2, 4, 8, … warn, and the landing is said once at info — only after a warning. `As of 2026-10-17` |
| `cache.broadcast.deferred-failed` `{ error, code? }` · `cache.broadcast.deferred-recovered` `{ failures }` | `warn` · `info` | a publisher | publishing the busts a bus outage deferred, on each reconnect: once per cause (a new one carries `previous`), then once when a settle lands, with the count. `As of 2026-11-14` |
| `live.bus_reconnected` `{ desynced, channelGaps }` | `warn` | `sync` | once per recovery: how many live subscriptions and channel members owe a re-read. A member too slow to take the notice yet is counted |
| `live.change_gap` `{ table, desynced, channelGaps }` | `warn`; `info` when both counts are 0 | `sync` | a hole in the change stream, once each: every window and records topic on the node is re-read. Two zeros are a node nobody was on, as when `sync` starts before the new replicator on a roll: nobody missed anything. `As of 2026-12`; before, always `warn` |

Until 2026-10-10 a three-minute outage wrote `presence.sweep failed` at `error` every 10 s on every `sync` node (19 lines on one), sent the monitor one event per refused beat per socket, and wrote `cache.invalidate.partial` once per bust on every publisher. A failure that is **not** the bus being away — a policy that threw inside a presence leave — is still written every time, as `<operation> failed`.

## LSN cursors

Every frame carries an LSN. The client's last-seen LSN is what makes reconnect a **delta** instead of a refetch.

| Property | Behavior |
|---|---|
| Cursor | the highest LSN the client has applied, per subscription. Opaque to the client: behind the position a live query's names the version of the window (`<position>~<node>.<version>`, `As of 2026-12`), since two reads at one position can differ. It advances on **every patch**, not only on a snapshot — a cursor whose `at` freezes at the last snapshot fails the lag check, and every client connected longer than `maxLagMs` re-snapshots instead of resuming |
| Reconnect inside the change buffer window | delta replay from the `sync` node's ring buffer — zero DB work. [A page of 512 rows or more](Queries-And-Live-Queries#what-a-change-to-a-live-query-reads) is sent the window whole. A ring is complete only from its floor (its first retained change, or the read its window was filled by): a cursor older than that takes the snapshot. So does one minted on another node, out of the window this one holds (`As of 2026-12`). That node reads the window only if nobody there has it open, if the page has seen changes that window has not, if its cursor cannot say which (the node it comes from had heard of none yet), or if it stands where the page did and holds a row the page left without: a deleted row does not come back |
| Reconnect outside the window | one bounded snapshot query at a current LSN. Never WAL history traversal |
| Cursor unusable and no snapshot path supplied | `X_CURSOR_STALE` |
| Ordering | LSN is monotonic per DB, so a client can never apply an older change over a newer one |
| What a cursor carries | `{ qid, lsn, ids, at }` and the node's optional `sig` over the first three ([below](#a-cursor-is-signed), `As of 2026-11`), nothing else. `As of 2026-08-24`: `digest` and `count` were written by every snapshot, encoded and validated on every `subscribe` frame, and **read by nothing** — `digest` cost a canonical-JSON render plus a hash over EVERY ROW of every snapshot, paid once per live query per reconnecting socket in the restart storm this package is measured on, and `count` would have been wrong had it ever gained a reader, because `advance` seeds its set from the already-truncated `ids`. Both are deleted, and that is what moved the wire version ([below](#wire-protocol-version)) |

### A cursor is signed

`As of 2026-11` (#1280). A cursor's `ids` are read as **rows this subscriber holds**: a delete, or a row a policy now refuses, is sent only to a subscriber holding it. On a resume the cursor is client data, so an id added to it was handed that row's `delete` — that the row exists, and when it went. The node signs what it hands out, and trusts ids only under its own signature.

| | |
|---|---|
| What is signed | the window (`qid`), the `lsn`, a SHA-256 of the sorted `ids`, and the subscriber — its actor id and tenant. Never `at` (the client's clock), never the `sid` (a reconnect uses a new one) |
| With what | `@ultimat3/core`'s `keyedFingerprint` under the app's signing secret (`ULTIMATE_CURSOR_SECRET`), with its own derived key. Every `sync` node of one app shares the secret, so a cursor signed on one node resumes on another |
| Where it rides | down: `snapshot.cursor.sig`, and `patch.sig` — the signature of the cursor that patch leaves the subscriber on. Up: `subscribe.target.cursor.sig` |
| The client | stores the `sig` of the last frame beside its cursor and echoes it. It never computes one, and holds no key to. A patch that carries none clears it |
| The browser bundle | carries no signing code: `cursor-sign.ts` is reachable from `@ultimat3/realtime/server` only (`cursor-sign.test.ts` walks the import graph) |

| The `sig` on a resume | What the node does | Counter (`LiveQueryRegistry`) |
|---|---|---|
| this cursor's, for this subscriber | resumes from it: a delta inside the window, a snapshot outside. A row really held, revoked while away, is still withdrawn | — |
| present and not this cursor's: edited `ids` or `lsn`, another subscriber's cursor, a secret rotated since, a `sync` node holding a different secret, or a value that is no sig at all | a **cold start** — one snapshot of what this subscriber may see, no replay, no `delete` for an id it named | `cursorsRefused` · `onCursorRefused`, `sig: 'mismatched'` |
| absent — no `sig` key at all: a client built before 31.52.0, or one that stripped its own | a **cold start**, the same: an unsigned cursor's ids are client data the node never vouched for | `cursorsRefused` · `onCursorRefused`, `sig: 'absent'` |

- **Anything but a matching `sig` is a cold start** (since 32.0.0, #1280). The `ResumeReason` is `'signature-mismatch'`, and `onCursorRefused` receives `{ qid, sid, actorId, reason: 'signature-mismatch', sig: 'absent' | 'mismatched' }` — never the ids: they are the forgery.
- **Different or stale windows cold-start first.** The signature check runs after those exits and before replay lag checks, so an expired cursor with a bad signature can count toward `cursorsRefused`.
- **A node mints the signature.** A previously valid signature can mismatch after secret rotation or if a `sync` node has a different `ULTIMATE_CURSOR_SECRET` from its peers. `sig: 'absent'` fades as pages built before 31.52.0 reload, each paying one snapshot.
- **Rotating the signing secret costs every open subscription one snapshot** on its next resume, as it invalidates every pagination cursor.
- **A subscriber's own older cursor still verifies.** It names rows it really held at that position; replaying it reveals nothing it was not sent.
- **Never the obvious fix**: intersecting `ids` with what the policy admits now cannot tell a forged id from a row held and since revoked, and drops the withdraw the second one is owed.
- **Optional on the wire, so no `PROTOCOL_VERSION` bump**: a node before 31.52.0 sends no `sig` and ignores one, so its pages cold-start once on a newer node mid-deploy. One that is present and is no sig — not a string, `null`, longer than 64 characters, outside `[a-z0-9:]` — is kept by the decoder as a marker that verifies for nobody: `sig: 'mismatched'`, never a refused frame.
- **Cost**: one keyed fingerprint per subscriber per patch frame, ≈ 11 µs (measured 2026-11-27, one core); the ids digest is cached per ids array, and an update moves no id.

## Inbound frame order

A frame is routed as soon as it arrives, so two frames from one socket can be in flight at once. What is ordered is narrow and deliberate `As of 2026-08` — a lane per socket would put every frame behind the slowest one, and the slowest one is a subscribe's snapshot read.

| Frames | Ordered against | Why that unit |
|---|---|---|
| `subscribe` on a query | the same `sid` | `add` then `drop` for one sid, or the drop finds nothing and the add strands the subscription it was meant to end |
| `subscribe` on a topic | the same topic name | one membership, same add/drop pair |
| `hello`, everything else | nothing | they read state and write none |

**Ordering is not what bounds the caps.** N sequential subscribes still pass a check-then-act limit N times, so every refusal a subscribe can answer with — the sid claim, `maxPerSocket`, `maxPerTenant`, `maxTopicsPerSocket`, `maxTopicsPerActor`, `maxTopicsPerNode` — is decided **synchronously, before the first `await`**, against a count that already includes the subscribes still in flight. One WebSocket write carrying N subscribe frames used to pass each cap N times.

## Staying connected

A dead TCP connection that was never closed fires no `close` event. Only the client can end one, so it beats.

| Property | Behaviour |
|---|---|
| Interval | **the node's**: its `hello` reply names the beat (`heartbeatMs` — a third of its presence ttl, never slower than a quarter of its idle budget, floored at 1 s) and the page's one socket follows it. **10s** until it speaks, a third of the default ttl (30 s), so one lost beat is never a false leave. The client option that set it went with `LiveClient` in 21.0.0 |
| The node names it | the node's `hello` reply carries `heartbeatMs`: a third of the presence ttl that node really runs, never slower than a quarter of its idle budget (`clientHeartbeatMs`). Optional and additive — no protocol bump; a reply without it leaves the default above |
| One beat | a `hello`, plus one subscribe frame per topic held. A beat and an opening frame are **byte-identical** — `hello` carries no cursors — so a beat asks for nothing and resumes nothing |
| Silence | nothing received for **two** intervals ⇒ the socket is closed with code `4000` and the reconnect timer arms |
| Why re-sending topics | on the node, subscribing to a topic **is** joining its presence set, and repeating the frame is the presence heartbeat |
| No knob | `realtime.heartbeatMs` in `app.config.ts` was read by nothing and is **deleted** `As of 2026-08-19`; an app still setting it fails `typecheck` with `TS2353` |

**A reconnect re-announces everything, one frame at a time.** `hello`, then one `subscribe` per registration carrying that registration's cursor, then one per topic. `hello` itself carries **neither** cursors nor topic membership — resume is decided per subscription, by the frame that also names the query and its input, and topic membership is state on the node's socket. Without the topic half a channel stayed silent from the first reconnect onwards while its handler was still installed, and its presence membership was swept.

**Writes never ride the socket**, `As of 21.0.0`. The socket `mutate` path is deleted: `useMutation` posts the mutator's action over HTTP through `clientTransport`, with an idempotency key, so a resend after a lost answer is served from the action's idempotency store. Its answer's records are adopted before the overlay goes, so nothing flickers.

## The reconnect risk

**Reconnect is the expensive part of any sync engine, and it is where naive designs fall over.** A deploy or a network blip drops N sockets at once; each client then asks "what changed since LSN X?" If the answer requires replaying arbitrary WAL history or re-running every query, a rolling restart becomes a self-inflicted thundering herd that outlasts the deploy.

| # | Mitigation | Detail |
|---|---|---|
| 1 | **Prototype before locking topology** | the reconnect benchmark: 50k sockets, forced `sync` restart and recovery time. **Measured `As of 2026-08`** — the numbers are below, and both results are committed |
| 2 | **Bounded per-query change buffer** | each `sync` node keeps a ring of recent patches per query hash. Reconnect to the same node within the window = delta replay from the buffer, zero DB work |
| 3 | **Snapshot fallback, not WAL replay** | outside the window the client gets a fresh snapshot at a current LSN. Cost is one bounded query, never history traversal |
| 4 | **Jittered reconnect-with-backoff, server-directed** | draining `sync` nodes send a `reconnect` frame with a per-client delay so clients redistribute instead of stampeding. the page socket arms **one** timer per closed socket: the node's assigned delay when there is one, otherwise `browserBackoff`, which is base 500 ms, factor 2, `equal` jitter, **capped at 4 s** (`BROWSER_RECONNECT_MAX_MS`, `thundering-herd.ts`). It was the server-side `defaultBackoff`'s 30 s until 21.0.0: after a deploy that left the returning node, and its `update-available`, unreached for 27 s. `equal` keeps a floor, so a SIGKILLed node's herd redials across a 2–4 s window rather than at once, and the `AcceptBudget` sheds the excess before any query runs. `useConnection().reconnectAt` renders the wait. The committed benchmark runs predate the cap |
| 5 | **Per-tenant subscription caps** | a registered-query explosion is a load-shedding decision, made with a limit and a typed `X_SUBSCRIPTION_LIMIT`, not by falling over. **Reachable, not yet wired** `As of 2026-08`: the boot passes no caps, and the per-tenant scope needs both `maxPerTenant` and `tenantOf`. The **per-socket** cap applies today at its default of 128 |
| 6 | **Consider wrapping an existing protocol** | if the benchmark says our matcher is the bottleneck, adopting an existing open sync protocol beats inventing one |

## The forced-restart benchmark

One harness, two runs, two questions. **Reachability**: how long until a killed node's clients are back and receiving. **Delivery**: how many patches were lost getting there. A first-delivery timer answers the first and is blind to the second, which is why there are two.

[`scripts/bench/restart-bench.ts`](https://github.com/developerz-ai/ultimate/blob/main/scripts/bench/restart-bench.ts) produced both, each with its own transcript beside it in [`scripts/bench/results/`](https://github.com/developerz-ai/ultimate/tree/main/scripts/bench/results).

```bash
# reachability, 50,000 clients — 2026-08-11
bun run scripts/bench/restart-bench.ts --clients 50000 \
  --out scripts/bench/results/50k-restart.json

# delivery, 10,000 clients, a probe every 200ms — 2026-08-17
bun run scripts/bench/restart-bench.ts --clients 10000 --probe-interval-ms 200 \
  --out scripts/bench/results/10k-restart-seq.json
```

| Setup | Value |
|---|---|
| Clients | real WebSocket connections, split across client-shard OS processes — 50,000 over 10, 10,000 over 8 |
| Server | **one** `sync` node (the shipped `syncNode`) in its own process, over `InProcessTransport` |
| Admission | the shipped `AcceptBudget` at its defaults — 500/s, burst 2000 |
| Kill | `SIGKILL`, no drain, **no `reconnect` frame** — recovery is driven only by each client's own `backoffDelay` |
| Readiness | read from the server's own socket count, never the load generator's self-report |
| Subscription under test | a **channel** topic. Neither run subscribes to a live query, so no cursor, snapshot or gap-repair path is exercised |

### Reachability — 50,000 clients

Per client, the **first channel patch received on the reconnected socket**: reconnect *and* resubscribe *and* one delivery. It is not a consistency metric, and cannot be one — see below.

| Restart-phase result | Value |
|---|---|
| Reconnected | **50,000 / 50,000** |
| Received a channel patch inside the window | **49,981** |
| Time to first patch, p50 | **54.0s** |
| Time to first patch, p90 | **105.5s** |
| Time to first patch, p99 | 127.8s |
| Time to first patch, max | **145.7s** |
| Connect attempts shed at the door | **156,851**. DB load was not measured: the bench server has no database and no live query |
| New server accepting | 2.3s after the kill |

**The timings are unchanged and still stand.** Only the name was wrong: this metric was published as "time-to-consistent" until 2026-08, and it never measured consistency. The harness recorded each client's last-seen sequence number and read it nowhere, so a patch the node dropped was invisible to it by construction. Nothing here is retracted — a number that timed reachability is now called reachability.

### Delivery — 10,000 clients

Every client counts **observed sequence gaps** in the probe stream it received, per connection. An observed gap is a break between two frames one connection actually received — the publisher numbers every probe, so a missing number *between* two arrivals is a frame that was published to a subscriber and never came.

| Restart-phase result | Value |
|---|---|
| Reconnected | **10,000 / 10,000** |
| Patches received | **1,666,882** |
| Observed sequence gaps | **0** — 0 gap events, 0 missing frames, 0 duplicates, 0 publisher rewinds, 0 malformed |
| Clients that observed a gap | **0 / 10,000** |
| Time to first patch, p50 / p90 / max | 10.9s / 22.3s / 43.5s |
| Connect attempts shed at the door | 33,424 |

**Zero observed gaps is a lower bound on loss, not a proof of zero loss.** The counter can only see a hole with a received frame on each side of it, so three losses are invisible to it by construction:

| Invisible to the counter | Why |
|---|---|
| frames lost before a connection's first arrival | there is no lower anchor to measure the gap from |
| frames lost after a connection's last arrival | there is no upper anchor, and the connection may simply have ended |
| every frame, on a connection that received nothing at all | no anchors, so the connection contributes no sequence to check |

So the honest claim is **"no client observed a lost channel frame"**, not "no channel frame was lost". Every other statement of this result on the wiki is shorthand for this paragraph.

**Not evidence about 50,000.** The 50,000-client run predates the counter and carries no delivery number; `As of 2026-08` the 10,000-client run is the only one with delivery accounting, and it does not extrapolate.

### Why delivery needs its own counter

A dropped **`records`** channel frame is now **repaired**, `As of 2026-09-22` (21.0.0). `SocketRegistry.deliver` still counts every refusal (the series
`channel_frames_dropped_total`, the warn line `channel.frames_dropped` carrying
`{ topic, dropped, total }`, and `node.sockets.droppedChannelFrames` for a test that cannot scrape).
It also marks the (socket, topic) as gapped, and once the socket drains it sends one `replay-gap`
frame, counted in `channel_replay_gaps_total`. That series counts gaps announced, by design: the
repair happens in the browser. The client (`client-channels.ts`) keeps a cursor per channel. On
`replay-gap`, or a new epoch, it re-runs the channel's `catchUp` query and applies the frames that
arrived meanwhile after it. A dropped `events` frame is ephemeral by design and is only counted. The live-query path
already repairs the same drop, as it has since 2026-08: the subscriber is marked desynced, and the
next change re-snapshots it.

What it is **not**: a multi-node result — neither run crossed NATS, so this is **per-node recovery**, not fanout; the cross-node claims are the next section's, proven by a test and not by this benchmark. Not a throughput figure either: no requests/sec, no message rate, no sustained-load number. Per-node socket capacity in the tables above this section is still a target derived from Bun's native WebSocket implementation, not a benchmark result. Long-running Bun processes are also less battle-proven than Node's; sustained-socket memory profiling is explicit roadmap work.

## Across nodes, over a real bus

`As of 2026-11-14`, proven by `bun test ./packages/realtime/src/multi-node.live.test.ts` (needs `TEST_NATS_URL`): two `sync` nodes, each on its own NATS connection and its own port, the replicator on a third, pages on real websockets through `LiveClient`. Loss and duplication are read off the frames each page received, never off its state.

| Claim | What the suite does |
|---|---|
| An event published on one node reaches a member on another, in publish order | 50 `publishEvent` calls through node A's hub, the member seated on node B: all 50, in order |
| A replicated change reaches every node's pages, each in lsn order | 40 commits, a page on each node: one snapshot each, then 40 patches, none at or below the position already held |
| A page whose node dies resumes on a survivor **from its cursor** — no loss, no duplicate | node A's sockets ended with no `reconnect` frame and its bus dropped mid-stream; the page redials node B once, and B replays its retained window: still one snapshot in total, each of the 60 commits exactly once |
| A node restarted empty serves the returning page one snapshot, and the stream goes on from it | the page's cursor names a window the new node never held: one snapshot holding what was written while it was down, then patches above it |
| A node that misses changes on the bus detects it and re-serves its pages **with no later write** | only that node's bus is cut (a relay); 20 commits go past it, then nothing. On reconnect (`live.bus_reconnected`) every window is re-read at once and its pages re-snapshotted |

The last row was a defect the suite found: a bus reconnect or a replicator resync marked every window and repaired it only on the next change the node heard, so a quiet query showed its pre-outage rows until a write or the idle sweep (`idleTimeoutMs / 4`, 30 s by default). Both now repair at once (`sync-bus-handlers.ts`, `sync-bus-repair.test.ts`). A gap seen on a message needed no change: that message's delivery reaches every stale window.

Delivery is at most once on the bus and exactly once to the page: a lost bus message is a gap the node detects (`SeqGapDetector`, the producer's own count on `x.change.-tail`, or the reconnect itself) and answers with a snapshot, and a patch at or below the cursor is refused by the window's lsn guard. The "kill" is in-process — listener stopped with its sockets, node stopped, bus closed, no drain — which is what a `SIGKILL` leaves the page and the bus to find. **Still targets, not results:** cross-node fanout throughput and per-node socket capacity; nothing here measures a rate.

## `sync` drain

`sync` holds no durable state, so a restart is only dangerous in aggregate. Closing 50,000 sockets at once means 50,000 simultaneous reconnects, all resubscribing, all asking "what changed since my LSN?" — a self-inflicted DDoS landing during a deploy, when capacity is already reduced. Worse, it is fractal: surviving nodes overload, drop connections, and the herd re-forms.

So the drain is **server-directed**:

```json
{ "type": "reconnect", "v": 3, "afterMs": 1830, "reason": "drain" }
```

`ReconnectFrame` (`packages/realtime/src/sync-protocol.ts`) has those four fields and no cursor: `v` is `PROTOCOL_VERSION`, `reason` one of `drain`, `overload`, `rebalance`.

| Property | Effect |
|---|---|
| Per-client `afterMs`, jittered over a window | reconnects arrive spread out, not as a spike |
| The window is `syncNode({ drainSpreadMs })`, default 30s | each socket draws its own delay inside it (`drainPlan`) |
| The resume point is the client's own cursor | on reopen the client sends `hello`, then one `subscribe` per live query carrying that query's cursor, and re-announces each channel from its own; the node replays from its change buffer when the cursor is inside it, one snapshot when not (`live-resume.ts`) |
| Clients redistribute | the LB places them across remaining nodes; no sticky session to honour |
| Client-side backoff is a floor, not the mechanism | a client that loses the socket without a frame still backs off exponentially with jitter |
| Ordering in the drain sequence | `/readyz` → 503, stop new subscribes, send `reconnect` frames, close cleanly, flush spans, exit 0 |

Full drain sequence per role: [Deployment](Deployment).

## What a rollout costs

A deploy restarts both realtime roles; what each restart costs a subscriber, `As of 31.14.0`:

| Restart | Cost |
|---|---|
| a `sync` node | its sockets reconnect, spread over `drainSpreadMs` ([`sync` drain](#sync-drain)); each live query resumes from its cursor — the change buffer when the cursor is inside it, one bounded snapshot when not |
| the `replicator`, after a clean stop — `stop()`, SIGTERM, a deploy | **free**: no window re-read, no snapshot frame. The stopping run publishes a handover on `x.change.-handover` (its last `seq`, and how far its slot was confirmed), and the next run's first envelope says where it resumed (`from`, envelope v2); a node that read up to there takes it as a continuation. Held by `replicator.live.test.ts` against Postgres: stop + start, and a second process after a clean stop, both 0 invalidations |
| the `replicator`, in a deploy that adds or drops a table | **one re-read per live window**, as a crash: the old run passed over what was written to a table it did not know, so the new one is no continuation of it (`As of 33.5`; before, a page opened on the new table meanwhile missed those rows, and nothing said so) |
| the `replicator`, after a crash (killed, OOM, lost lock) | **one re-read per live window** on every node: with no handover, the new run resumes at the slot's confirmed position, above what any node read, and the node cannot tell a lost tail from none. Each window is re-snapshotted on its next change. A run that comes back after ANOTHER process confirmed the slot past it (it lost its lock, the successor was killed) costs the same one: Postgres starts it at the slot's position, and it says so rather than claiming its own older lsn. Held by `replicator.live.test.ts`: lock lost → takeover → kill → return, 1 invalidation |
| a lost tail, a new or recreated slot, a resync | one re-read per window, as a crash |
| a mixed fleet mid-roll (one side before 31.14.0) | one re-read per window: an older node drops the handover and ignores `from`, an older replicator sends neither. Roll `sync` nodes first, so the replicator's own roll lands on nodes that chain |

The stop itself is quiet in the database log too: the stream reads the walsender's goodbye (CopyDone, CommandComplete, ReadyForQuery, at most 1 s) before `Terminate`, where it used to close unread and leave `Connection reset by peer` behind on every deploy.

## Out of scope: a duplex byte stream

No channel kind carries an ordered, two-way byte stream to a browser — a terminal, a file transfer, a media relay. Decided, not pending ([plan 101 OD4](https://github.com/developerz-ai/ultimate/blob/main/docs/plans/2026/11/11/101-full-stack-efficiency-sweeps/90-owner-decisions.md)): one app asked, and the transport is business-shaped. A channel is at-most-once events and presence; a live query is rows. An app that needs one builds it on an action — a long-poll read of what arrived since a cursor, a write per input — and keeps the page socket for rows and events. Not planned; a second app asking reopens it.

## Wire protocol version

`PROTOCOL_VERSION` is **3** `As of 2026-09-22` (21.0.0; it was 2 from 2026-08-24) ([`packages/realtime/src/sync-protocol.ts`](https://github.com/developerz-ai/ultimate/blob/main/packages/realtime/src/sync-protocol.ts)). A mismatch is `X_PROTOCOL_VERSION` on the frame, with one instruction, rather than a per-field decode error nobody can act on. A throw with no code (a live query's `TypeError`) is `X_INTERNAL` on the ack, its cause withheld as HTTP withholds an unclassified 5xx's — never `X_PROTOCOL_VERSION`, whose rebuild cannot repair a server bug. `As of 2026-11`.

**Clients and `sync` nodes must be redeployed together across this bump.** A cursor rides in BOTH directions — the client's `subscribe` and the node's `snapshot` — so a skew breaks resume from either side.

| Skew | What happens |
|---|---|
| new node ← old client (v2) | `decode` refuses the frame: `X_PROTOCOL_VERSION`. v3 deleted the `mutate` and `rebase` kinds (writes go over HTTP) and the `presence` kind (a roster is an `events` payload now), added `records`, `events` and `replay-gap` for channels, and narrowed the `ack` frame to a refusal: it carries the sid of a subscription the node refused, or the socket id for a frame it could not read, and is never a write receipt |
| old node ← new client (v3) | the same, at the other end |
| v1 ↔ v2 (2026-08-24) | the old node's `cursor()` reads `digest` through a `str()` that **throws on an absent field**, which is precisely why that was a version and not a silent widening |

**The version guards incompatibility, never novelty.** Two earlier realtime changes deliberately did not move it: an additive optional field (`snapshot.entity`; `cursor.sig` and `patch.sig` since) and a removed field read through `list()` (`hello.resume`) are both readable in either direction, because `decode` builds a whitelist object and `list()` answers `[]` for an absent key. `cursor()` is the other kind of reader — `str`/`num` throw — so removing a field it reads is the one shape that needs the number.

## Build skew

A client on build `A` connecting to a `sync` node on build `B` is **accepted**, then sent an `update-available` frame carrying the node's `buildId`; the socket is not killed. Skew is the build the client claims against the node's own: `?build=` on the dial, and the `hello` frame's `buildId`, which the node records on every hello and which is the later word — a dial without `?build=` starts as "not skewed" and the first hello settles it. Neither side's build moves while a socket is open, so the answer is a property of that socket for its lifetime — a client learns about a deploy on the socket it opens against the new node, never on one it is already holding. Every `hello` on that socket re-reports the same answer, the heartbeat's included. The client's `AppUpdateAvailable` signal flips and the app renders its own update affordance. See [PWA and offline](PWA-And-Offline).

## Device sockets

A long-lived socket for a client that is **not a browser** — a device agent that dials out and
receives work. `deviceSocket()` is a factory over `route`: the value is a websocket mount (`path`,
`fetch`, `websocket`) plus `request()`, which reaches one connected device from any process, and
`disconnect()`, which closes one from any process. From `@ultimat3/realtime/server`, `As of 2026-11-23`.

```ts
import { userActor } from '@ultimat3/core';
import { deviceSocket } from '@ultimat3/realtime/server';

export const deviceLink = deviceSocket({
  path: '/link',
  resolveToken: (token) =>
    token === 'enrolled' ? { actor: userActor({ id: 'u1', orgId: 'o1' }), deviceId: 'desk-7' } : null,
  maxSocketsPerActor: 10,
  heartbeatMs: 15_000,
  onFrame: ({ frame, device }) => ({ ack: device.deviceId, received: frame }),
  onOpen: ({ device, ctx }) => ctx.logger.info('device.online', { device: device.deviceId }),
  onClose: ({ device, ctx, reason }) =>
    ctx.logger.info('device.offline', { device: device.deviceId, reason }),
});

// From any action or job, on any node — scoped to the caller's tenant:
export const ask = (ctx: { readonly actor: ReturnType<typeof userActor> }) =>
  deviceLink.request(ctx, 'desk-7', { job: 'sync' }, { deadlineMs: 30_000 });
export const revoke = (ctx: { readonly actor: ReturnType<typeof userActor> }) =>
  deviceLink.disconnect?.(ctx, 'desk-7', 'revoked'); // true: closed; false: no socket under this tenant
```

| Concern | Rule |
|---|---|
| Credential | `Authorization: Bearer <token>` on the upgrade, decided by `resolveToken` before any frame. None: `401` + `www-authenticate: Bearer`; refused or expired grant: `401` + `Bearer error="invalid_token"` (`X_SOCKET_UNAUTHENTICATED`). A grant's `expiresAt` also closes an open socket (`1008`), and a request it held is `X_DEVICE_OFFLINE` with `delivered: true`: it may have run. From that instant nothing new starts under its actor (`As of 2027-01`): a new request is `X_DEVICE_OFFLINE` with `delivered: false`, and the device's own frame, one that waited behind a slow `onFrame` too, is answered `{ type: 'error', code: 'X_SOCKET_UNAUTHENTICATED' }` and not run. `finishExpiredMs` (`As of 2027-01`, default 0, at most 600 s) keeps the socket for the answers it owes, that long from when the node finds the grant ended, a beat later at most: the last answer closes it, or the deadline, by a timer of its own |
| Slow token service | `resolveToken` is cut at `DEVICE_AUTH_DEADLINE_MS` (5 s, `503 X_SOCKET_AUTH_UNAVAILABLE`); past `DEVICE_MAX_PENDING_UPGRADES` (256) parked upgrades, and past the accept budget, the dial is shed `503` with a jittered `retry-after-ms` |
| Origin | a device sends no `Origin`. An upgrade that carries one is a browser: `403 X_SOCKET_ORIGIN_REFUSED` unless `allowedOrigins` lists it exactly |
| Caps | `maxSocketsPerActor` (default 10) per node, reserved before `server.upgrade`: `429 X_SOCKET_LIMIT`. One socket per device: a newer one, on any node, closes the older (`1008 replaced`) |
| Frames | JSON text. `DEVICE_FRAME_MAX_BYTES` (256 KiB) is the framework's and is not an option: Bun's `maxPayloadLength` and the handler both enforce it (`1009 X_DEVICE_FRAME_TOO_LARGE`); a `request()` over it throws before sending. `onFrame` runs one frame at a time per socket, as the device's actor; past 32 queued the socket closes `X_FRAME_RATE_LIMIT` |
| Heartbeat | the node names `heartbeatMs` in its `hello`; a device silent for two beats is closed `4001` |
| Addressing | the holder registers the device in the bus's shared set (TTL three beats) under `(tenant, deviceId)`; `request()` looks it up and publishes to that node. Nobody holds it, or another tenant does: `X_DEVICE_OFFLINE` at once. No answer in `deadlineMs` (default 30 s, max 600 s): `X_DEVICE_REQUEST_TIMEOUT`. `X_DEVICE_OFFLINE` carries `delivered` (`As of 33.4`). `true`: the device may have run the request, as after a timeout. That is a socket that closed with the request open, this process stopping while it waited, and an answer from a node before 33.4, which does not say. `false`: nothing was handed over, and a retry is safe. `{ socketId }` (`DeviceInfo.socketId`, as `onOpen` read it) pins a request to that socket: once another socket holds the device it is `X_DEVICE_OFFLINE` and nothing is sent — a multi-frame transfer never continues on a socket that missed its start |
| Open and close | `onOpen({ device, ctx })` and `onClose({ device, ctx, reason })` run as the device's actor, beside the socket and never in its path: a throw is reported (`device.on_open` / `device.on_close`) and the socket goes on. A socket's `onClose`, and every one of its frames' `onFrame`, runs after its `onOpen` settles. `reason` is the node's own close reason (`replaced`, `no beat`, `grant expired`, `drain`, a `disconnect()` reason, …) or `disconnected` when the device or its network ended it. At least once: a duplicate is possible, a missing close is not |
| A node that dies | with `onClose` declared, each socket is a record in the bus's shared set, kept on the holder's beat. Each beat the serving node with the lowest live id reads them, and a record whose node left the roster (three beats silent) is dropped and closed there: `reason: 'node lost'` (`DEVICE_NODE_LOST`), `ctx.actor` carrying kind, id and org only. A holder whose record was dropped while alive writes it again, with a second `onOpen`. No `onClose`, no record and no write |
| Disconnect | `disconnect(ctx, deviceId, reason)` from any role: the holding node closes the socket `1008` with `reason` (1 to 123 UTF-8 bytes, `DEVICE_CLOSE_REASON_MAX_BYTES`, else `X_CONFIG_INVALID`). `true` once closed; `false` when nobody holds it under the caller's tenant, as for another tenant's device. A holder that does not confirm within `DEVICE_DISCONNECT_DEADLINE_MS` (5 s): `X_DEVICE_REQUEST_TIMEOUT`. The device may redial: revoke its token first. Optional in the `DeviceSocket` type only, so an app's own implementation still compiles; `deviceSocket()` always sets it |
| Drain | SIGTERM: stop accepting, then the sync node's own `drainPlan` + `reconnect` frame per socket, then close `1001` |
| Reconnect | `deviceAgent()` (a Bun client) redials on realtime's one jittered backoff, or at the slot a `reconnect` frame assigned |

**Wire.** Device → node: `{ type: 'beat' }`, `{ type: 'frame', frame }`, `{ type: 'response', id, frame }`.
Node → device: `{ type: 'hello', v, heartbeatMs, maxFrameBytes }` (`v` required: `DEVICE_WIRE_VERSION`), `{ type: 'request', id, frame }`,
`{ type: 'frame', frame }` (what `onFrame` returned), `{ type: 'error', code }`, and the sync
protocol's `reconnect`.

**Where it runs.** Every role attaches every declaration to its bus (`hostDeviceSockets`), so a
worker's job can `request()`; only `web` holds sockets. Across replicas every role needs `NATS_URL`
set, or one `transport` in `apps/<app>/runtime.ts` — on the in-process bus a device is reachable from its own process only.

**Where it is served.** The `web` role's own listener, beside the sync node's `/_x/sync`: the boot
hands `httpServer` one mount per declared path beside the sync node's own, every path is checked free of a
route (`X_ROUTE_CONFLICT`), and each upgrade goes to the path's CURRENT declaration, its frames to
the declaration that upgraded it. The same in the container (`ROLE=web`) and under `x dev` — no
port, no option. A declaration is found by the boot's module scan, so it lives in any module under
`apps/web/app/` (`examples/dummy/apps/web/app/devices/link.ts`). `As of 2026-11-06`.

**Under `x dev`.** A save re-evaluates the module that declares a socket (and anything it imports),
so its `deviceSocket()` runs again. Each rescan is a new generation (`dev-rebuild.ts`): the path's
new value replaces the old one, is attached, and serves the next upgrade; the old one's open sockets
get a `reconnect` frame and a `1001` close, and `deviceAgent()` redials onto the edited handler. A different module declaring a path an earlier scan holds is `X_CONFIG_INVALID`, naming both files — the holder was not re-evaluated; moving a declaration is `x stop && x dev`. A
path first declared by a save is not served until a restart (`X_DEV_RESTART_REQUIRED` on `/_x`):
the listener's websocket paths are fixed when it binds. A container scans once, so never replaces.

| Rule | Error |
|---|---|
| an app module calls `server.upgrade(`, hands `Bun.serve` a `websocket` key, or writes an inline `websocket: { … }` handler set | `X_SOCKET_HAND_ROLLED`, `x verify`'s `boundaries` step, with the file and `meta.line` — declare `deviceSocket({ path, resolveToken, onFrame })` instead |
| two declarations at one path in one scan | `X_CONFIG_INVALID` at the second `deviceSocket()` |
| a declaration at a path a route already answers | `X_ROUTE_CONFLICT` at boot |

## Errors

| Code | Cause | Fix |
|---|---|---|
| `X_TOPIC_FORBIDDEN` | an undeclared channel name, or the declaration's policy denied the actor | `x policy list --json`, then widen the policy on the `channel()` declaration, or subscribe as an actor it allows |
| `X_SUBSCRIPTION_LIMIT` | a socket, tenant or node reached a cap; the error names which scope refused, and which knob | `raise maxPerSocket / maxPerTenant / maxEntries on the LiveQueryRegistry (per socket, default 128), or unsubscribe unused live queries` — a **channel topic** cap answers `maxTopicsPerSocket` (64) / `maxTopicsPerActor` (2,048 distinct topics, an anonymous caller by network) / `maxTopicsPerNode` (10,000) on the `ChannelHub`. All constructor options, none an `app.config.ts` field |
| `X_PROTOCOL_VERSION` | client and server disagree on the wire format, or a malformed frame. The wire is at **3** `As of 2026-09-22` ([above](#wire-protocol-version)) — a v2 client and a v3 node cannot talk in either direction, so the two are redeployed together | `x build && redeploy the client; the sync node sends 'update-available' before it drains` |
| `X_LIVE_QUERY_UNKNOWN` | a `subscribe` frame named a live query this node does not have | `x queries list --json` |
| `X_CURSOR_STALE` | resume cursor cannot be honoured and no snapshot path was supplied | `pass 'snapshot' to resumeFrom() so the fallback path can re-snapshot instead of failing` |
| `X_REBASE_CONFLICT` | a `custom(merge)` returned something other than a row with a string `id` | `set conflict: 'server-wins' on the mutator, or return a row from custom(merge)` |
| `X_REALTIME_UNINSTALLED` | a hook ran in a browser island whose bundle never called `installRealtime()` | `x build`, which installs it on every island whose own graph imports realtime. An island that reaches realtime only through a package calls `installRealtime({ signal: createSignal, cleanup: onCleanup })` in `mount` |
| `X_SYNC_UNCONFIGURED` | a live hook needed the page socket, and neither `installRealtime({ sync })` nor `<meta name="ultimate-sync">` named a target. The meta is not rendered at all when `app.config.ts` says `realtime: { enabled: false }`: no node is started, so there is nothing to dial (22.2.2) | serve the page through `x dev` or the container, which render the meta, or pass `installRealtime({ signal, cleanup, sync: { url, buildId } })` |
| `X_RECORD_REJECTED` | a row reached the record store with no key, or not as an object | `x entities show <entity> --json`, then return whole rows |
| `X_MUTATOR_CLOCK_MISSING` | `conflict: 'last-write-wins'` with no number `updatedAt` on the entity | add the clock, or declare `conflict: 'server-wins'` |
| `X_TRANSPORT_UNAVAILABLE` | the fanout bus is down. At boot only for `sync` and the replicator, after a bounded wait; on `web`, `worker` and `scheduler` it is what a publish rejects with while the bus is away ([what each role needs](#what-each-role-needs-from-the-bus)); on a socket it is the one refusal a client treats as transient ([a bus outage, seen from an open page](#a-bus-outage-seen-from-an-open-page)) | `x doctor — then check NATS_URL points at a reachable nats-server` |
| `X_TRANSPORT_PROTOCOL` | incompatible NATS protocol or stream configuration | Use nats-server 2.11 or newer with JetStream. Inspect `max_age` if a presence write is refused; channel positions require a distinct bucket with `max_age` of zero (unlimited) or at least 24 hours, `retention: limits`, and either no finite `max_msgs` or `max_bytes` cap or `discard: new`. Choose an unused name to let the framework create it. |
| `X_DEVICE_OFFLINE` | `deviceLink.request()` named a device no node holds a socket for under the caller's tenant, or the answer can no longer come: the socket closed, or this process stopped, with the request open (`error.delivered` is `true`, as it is for an answer from a node before 33.4) | `x doctor --json`, then retry once the device redials; after `delivered: true` ask it first whether a write ran |
| `X_DEVICE_REQUEST_TIMEOUT` | the device took the request and sent no `response` with its id before `deadlineMs`; or the holding node did not confirm a `disconnect()` | a longer `deadlineMs`, or answer every request the node sends the device; a disconnect: retry, a dead holder closes on its own |
| `X_DEVICE_FRAME_TOO_LARGE` | a device frame, or a `request()` frame, past `DEVICE_FRAME_MAX_BYTES` | split the payload, or store the bytes and send their key |
| `X_DEVICE_WIRE_VERSION` | a `deviceAgent` read a node `hello` whose `v` is above the `DEVICE_WIRE_VERSION` it speaks (1), or that carries no `v` at all — never read as 1 (since 32.0.0). Server-only: raised in the agent, never on a browser's wire | newer `v`: `bun update @ultimat3/realtime` on the agent side, then restart it — or pin the node to the version the device firmware speaks. No `v`: `bun update @ultimat3/realtime` on the node side, then redeploy it |
| `X_BUILD_SKEW` | client build's contract is incompatible with the server's | reload the client; see the fix line on the error |

Verbatim shapes: [`packages/realtime/src/errors.ts`](https://github.com/developerz-ai/ultimate/blob/main/packages/realtime/src/errors.ts). Full index: [Error codes](Error-Codes).

## Rules

- Truth is always the server. A client is never the merge authority.
- One authz system — the `query`'s `policy`, re-evaluated per delivered row.
- `sync` is stateless. Any state that must survive a restart lives in Postgres or NATS.
- A live query must be bounded: a `live: true` read whose `sql:` declares no `.limit()` is refused `X_QUERY_LIVE_UNBOUNDED` wherever its source is built (`packages/query/src/live-bounds.ts`, called by `read.ts`) — the subscribe, the route, and `x verify`'s `exercise` step, which reads every query once. Its order is deterministic by construction: the declared `orderBy` keys, then `id`.
- Presence and typing indicators are tier 1 forever — never model ephemeral state as rows.
- `local` does no I/O, no `Date.now()`, no `Math.random()`. It must be replayable.
- Offline writes go through the tier-3 mutator queue, never Background Sync guesswork.
- Climb the ladder for a property you need, not for a tier you like. Tier 3 costs a durable client store forever.
