# ⚡ @ultimat3/realtime

Three tiers, one ladder, one protocol. Climbing a rung is a config change, never a rewrite.

`bun add @ultimat3/realtime` · guide: [Realtime](https://github.com/developerz-ai/ultimate/wiki/Realtime)

## The ladder

| Tier | What it gives you | What it costs you |
|---|---|---|
| **1 — channels** | `publish`/`subscribe` on typed topics, presence, cursors, typing indicators | ~0. One filtered `send` per subscribed socket — no DB, no replication slot. **At most once**: a frame backpressure drops is counted, never replayed |
| **2 — live queries** | the list updates when someone else edits; your own click feels instant | one change feed + a matcher per query id + one read per window a change moves + a bounded change window |
| **3 — local-first** | writes that survive being offline | a durable outbox, client-side migrations, a conflict story per mutator (plan 101 slice 12) |

Tier 2 covers ~90% of "make it realtime". Tier 3 buys exactly one extra property — offline writes — and charges a client database for it. Do not buy it by accident.

## Same mutator at every rung

```ts
// query
import { mutator, t } from '@ultimat3/action';
import { database, entity, integer, timestamp, uuid } from '@ultimat3/entity';
import { can } from '@ultimat3/policy';
import { from, query } from '@ultimat3/query';

const posts = entity('posts', {
  tenant: 'orgId',
  columns: {
    id: uuid().primaryKey(),
    orgId: uuid(),
    likeCount: integer().default(0),
    createdAt: timestamp().defaultNow(),
  },
});
const db = database({ posts });
type Post = typeof posts.$row;

export const liveFeed = query({
  input: t.object({ orgId: t.uuid }),
  policy: can('feed:read'),
  live: true,
  sql: ({ orgId }) =>
    from<Post>('posts', () => db.posts.where({ orgId }).all())
      .where({ orgId })
      .orderBy('createdAt')
      .limit(50),
});

// mutator (action + optimistic local twin)
export const likePost = mutator({
  input: t.object({ postId: t.uuid }),
  output: t.object({ likeCount: t.number.int(), likedByMe: t.boolean }),
  policy: can('post:like'),
  // REQUIRED (`X_MUTATOR_NOT_IDEMPOTENT`): a replay under the same Idempotency-Key answers the
  // first result instead of running `server` again.
  idempotent: true,
  // Convergent, not incremental: `local` replays on every server update, so applying it N times has to
  // equal applying it once — `likedByMe` is what makes the second application a no-op.
  local(tx, { postId }) {
    tx.posts.update(postId, (p) =>
      p.likedByMe ? {} : { likedByMe: true, likeCount: p.likeCount + 1 });
  },
  async server(ctx, { postId }) { return ctx.posts.like(postId); },
  conflict: 'server-wins', // | 'last-write-wins' | { kind: 'custom', merge(local, server) }
});
```

A write is always HTTP: `useMutation(likePost)` runs `local` into the page store's optimistic
overlay, then POSTs the mutator's action with an idempotency key. The socket is **read-only** —
subscriptions go up, snapshots, patches and presence come down (protocol 3, 21.0.0).

`local` must be pure and convergent — no I/O, no `Date.now()`, no `Math.random()`, and applying it
over its own result changes nothing — because the overlay REPLAYS it over every server update.

## Two entries, and which one an island may import

`@ultimat3/realtime` is the **client** half — the hooks, the page's record store, the offline outbox,
the wire and the reconnect vocabulary. `@ultimat3/realtime/server` is the bus, the Postgres replication
path and the sync node. A name lives in exactly one of them; the `Entry` column below says which.

The split is not cosmetic. `nats` `require()`s `stream/web`, so one barrel carrying `openNatsClient`
beside the client hooks made the browser island this package promises **unbuildable** —
`Browser build cannot require() Node.js builtin: "stream/web"`. `packages/cli/src/realtime-browser-barrel.test.ts`
bundles a client-only entry for `target: 'browser'` and fails the build if either
half reaches the other; `barrel-split.test.ts` fails if one name is exported from both.

Migrating from 7.x: an import of a **server** name changes its specifier and nothing else.

```
- import { ChannelHub, syncNode, LiveQueryRegistry } from '@ultimat3/realtime';
+ import { ChannelHub, syncNode, LiveQueryRegistry } from '@ultimat3/realtime/server';
```

Client names — the hooks, `RecordStore`, `OfflineQueue`, `encode`/`decode`, every `X_*` error
class — stay on `.`.

## Public API

| Concern | Entry | Export |
|---|---|---|
| tier 1 | `./server` | `ChannelHub`, `PresenceRegistry`, `SyncSocket`, `SocketRegistry`; `publishChannelEvent` — a channel event from a job or an action, on the bus the boot installed; `subscribeChannelEvents`, `nextChannelEvent` — server code hearing one |
| a bus driver | `./adapter` | `Transport` and its parts (`TransportHandler`, `TransportSet`, `TransportSetEntry`, `TransportSubscription`), the errors a driver throws (`TransportUnavailableError`, also on `.`; `TransportProtocolError`, only on this entry), and `installChannelTransport` — the boot's installer and `@ultimat3/testing`'s seam, on no other entry. The offline stores (`LocalStore` / `openLocalStore` / `pageLocalStore` / `memoryLocalStore()`, `QueueStore` / `memoryQueueStore()`, `RecordStoreOptions`, `SignalFactory`) are on `.`: no `runtime.ts` field takes one. An app hands its bus to `transport` in `apps/<app>/runtime.ts`, never to the installer |
| tier 2 | `./server` | `LiveQueryRegistry`, its resume-cursor events `CursorDistrusted` / `CursorTrustOptions` (`onCursorRefused`), `memoryChangeFeed()`, `postgresChangeFeed()`, `selectChangeFeed`, `changeFeedReplicator`, `postgresAdvisoryLock()`, `matcherFor` |
| replication | `./server` | `parsePgUrl`, `bunPgStream`, `entityRow`, `changeLsn`, `commitPositionOf` |
| the in-process change source | `./server` | `startLiveReplicator` — a repository's own writes (core's `entity.row` / `entity.bulk` bus events, subscribed) as `ChangeEvent`s, for the embedded database `x dev` runs on (PGlite has no walsender). `ChangeEvent.table` is the entity's TABLE on it as on the WAL decoder and `recordPublisher`, so an `entity(name, { table })` reaches channels and live windows (25.0.0). Moved from `@ultimat3/testing`, which no longer re-exports it |
| fanout | `./server` | `Transport`, `InProcessTransport`, `NatsTransport`, `selectTransport`, `subjectMatches`, `legacySubjectsFromEnv`; the bus namespace: `busNamespace`, `scopedSubject`, `unscopedSubject`, `APP_SUBJECT_ROOT`, `BUS_APP_HEADER` |
| the bus, behind `NatsTransport` | `./server` | the port — `NatsClient`, `NatsMessage`, `NatsSubscription`, `NatsConnect`, `NatsTarget`, `parseNatsUrl` — plus `openNatsClient` (the `nats` adapter), `NatsKvSet`, `ensureKvBucket`, `kvGet`/`kvLast`/`kvWrite`, `assertBucket`, `encodeToken`/`decodeToken`, and `FakeNatsBroker`/`fakeNatsConnect` for tests |
| reconnect | both | `LiveCursor`, `resumeFrom`, `shouldResnapshot`, `Scheduler` on `.`; `RingChangeBuffer`, `drainPlan`, `AcceptBudget`, `reconnectFrame` on `./server` — the node's half of the reconnect is the node's |
| the page's record store | `.` | `RecordStore` — one record per `type:key`, synced truth plus the optimistic overlay — `recordKey`, `LocalTx`, `applyPatches(rows, patches, rowKey?)`/`orderAfterPatches`: say `rowKey` where rows may share an `id` |
| the outbox | `.` | `OfflineQueue` (its store is `./adapter`'s `QueueStore`) — replayed over HTTP from plan 101 slice 12. The conflict vocabulary is `ConflictPolicy` from `@ultimat3/core`; realtime declares none |
| wire | `.` | `PROTOCOL_VERSION` (3), `encode`, `decode`, `Frame` |
| the node | `./server` | `syncNode` / `listenSyncNode` (`sync` role) |
| a socket's identity | `./server` | `SyncAuthenticator`, `SyncGrant`, `GrantBook`, `sweepGrants`, `DEFAULT_REAUTH_INTERVAL_MS` |
| hooks | `.` | `useQuery` (and `pollEvery` for its `poll`), `useRecord`, `useRecords` (by key, or a whole type: `RecordSelection`), `useRecordChanges`, `useMutation`, `useMutationQueue`, `useOutbox`, `useRefusedWrites` (type `RefusedWrite`), `mayHaveLanded`, `useConnection`, `useChannel`, `usePresence`, `hasPageSocket`, `installRealtime`, `resetPageRealtime` (tests) |
| channel records, no replicator | `./server` | `recordPublisher` — an app's committed rows as channel `records`, sequenced per producer ([below](#channel-records-with-no-replicator)) |
| channels | `.` | `channel`, `channelRef`, `ChannelHandle`, `topic`, `readPresence`, the channel frame types; `registeredChannels`, and `clearChannels` / `restoreChannels(snapshot)` (tests — `@ultimat3/testing`'s file boundary restores the snapshot) |
| first paint | `.` | `holdFirstPaint`, `FIRST_PAINT_HOLD_MS` (1 s) — what the island bootstrap awaits before `mount`, for an island that reads the store or the outbox: the boot's restore and the open outbox, capped (#506). An island taking only `useChannel` / `usePresence` / `useConnection` never awaits it and is never hidden, nor is one taking `useQuery` / `useRecord` in an app that declares no `persist: true` entity |
| offline | `.` | `pageOutbox`, `localOutbox`, `listenForDrain`; the durable store is `./adapter`'s |
| the socket's worker | `./sync-worker` | the SharedWorker entry — no exports |

## `channelRef` — a channel an island can hold

A channel has two halves, and they live in two files so a browser chunk never bundles an entity or
a policy. `channelRef(name, { params, catchUp })` is the **client** half: the name, the ordered
params and the catch-up read — nothing else. The server declares the records and who may join on
**the same ref** with `channel(ref, { … })`, so the name and the params are written once.

```ts
// app/posts/channel-ref.ts — imported by islands
import { channelRef } from '@ultimat3/realtime';

export const ORG_POSTS = channelRef('org-posts', {
  params: ['orgId'],
  catchUp: { name: 'orgPosts' },   // the query a client re-runs on `replay-gap` or a new epoch
});

// The one topic spelling both halves use.
ORG_POSTS.topic({ orgId: 'org_1' });   // 'org-posts.org_1'
```

The server half, in its own file, names the entity and the policy on the same ref —
`channel(ORG_POSTS, { records: [posts], policy: feedRead })` — and an island subscribes with
`useChannel(ORG_POSTS, { orgId })`.

A feed of events that nobody looks around in says so on the ref: `channelRef('org-feed', { params:
['orgId'], presence: false })`. With `events: true` joining is otherwise being in the room, and each join
and each beat of each open page writes to the bus and reads the whole roster. With `false` no roster is
written or read. What stays is the node's one subscription to the topic, and the comparison of a page's
`position`. Events arrive as before, and `usePresence` on the ref is refused
(`X_CHANNEL_DECLARATION_INVALID`), never an empty list. Without `events: true` the option is refused.

`ref.topic(params)` is the one spelling of the topic both halves use (`org-posts.<orgId>`), and
`bun run channel-literals` refuses a hand-built topic anywhere else. A bad name or a repeated param
is `X_CHANNEL_DECLARATION_INVALID` at declaration. `catchUp` is read on every access, so a query
whose name `defineApi({ queries })` stamps at boot is picked up. A `catchUp` given as the query itself
must carry the channel's own `policy` object — it is served with the channel params as input — or
`channel()` refuses it (`X_CHANNEL_CATCHUP_POLICY_MISMATCH`); a name-only ref is not checked. The reference app's
[`app/posts/channel-ref.ts`](../../examples/dummy/apps/web/app/posts/channel-ref.ts) is the idiom.

### What `useChannel()` reports

`useChannel(ref, params)()` is a `ChannelState`. An events-only join with a page position
requires a roster carrying an explicit comparison verdict for the requested token. A bare or
dropped roster cannot establish that the page is current. Heartbeats retry pending comparisons.

| State | Entered when | Left when |
|---|---|---|
| `joining` | the subscribe is sent (on hold, and again on every reconnect); or the node refused it with `X_TRANSPORT_UNAVAILABLE`, its bus is away, not a verdict. The heartbeat re-asks every interval | a `records` channel's `replay-gap` (a fresh seat) or the `records` frame at a current cursor; an unpositioned `events` channel's roster (empty without presence, or with `presence: false`); a positioned join goes `live` once all held tokens are confirmed `unchanged`, or `catching-up` on a page-position gap |
| `catching-up` | a records gap starts the `catchUp` read; a page-position gap calls `onGap` without a records read | records read lands: `live`; page-position gap: release (usually a refreshed island), or a new socket join |
| `live` | as above | the socket drops → `offline`; a gap → `catching-up` |
| `offline` | the page socket closed | it reopens → `joining` |
| `failed` | the node **decided** against the subscribe — a policy denial, an undeclared channel, a cap (`error()` is the coded refusal; terminal until the socket reopens) — or a catch-up read failed (retried on the client's curve, and on the next open) | a successful retry → `live` |

A channel declared with **neither** `records` nor `events` carries nothing, so nothing answers its
join and it reads `joining` for as long as it is held.

## Channel events from a job or an action

For page-backed events-only channels, capture a position **before** reading page state. Carry the
JSON-safe string in island props, then pass it to the browser's subscription:

```ts
import { allow } from '@ultimat3/policy';
import { channel, channelRef, useChannel } from '@ultimat3/realtime';
import { captureChannelPosition } from '@ultimat3/realtime/server';

// Browser-safe ref, in the application's channel-ref module.
const orgFeedRef = channelRef('page-feed', { params: ['orgId'] });
// Server declaration, in a separate server-only module.
const orgFeed = channel(orgFeedRef, { policy: allow('public'), events: true });

async function loadPage<State>(orgId: string, readPageState: (id: string) => Promise<State>) {
  const position = await captureChannelPosition(orgFeed, { orgId });
  const state = await readPageState(orgId);
  return { position, state, orgId }; // Render as island props.
}

// Island module imports only the ref and browser hook. The application supplies scheduleRefresh.
function holdPage(props: { position: string; orgId: string }, scheduleRefresh: () => void) {
  return useChannel(orgFeedRef, { orgId: props.orgId }, {
    position: props.position,
    onEvent: () => scheduleRefresh(),
    onGap: () => scheduleRefresh(),
  });
}
```

As of 2026-12, a fixed shared member per topic retains a unique opaque token for 24 hours. NATS keeps it in a separate retained bucket, independent of presence.
Application publishes replace it before live delivery, even with no subscribers; presence does
not advance it. After installing the live bridge, a position-bearing events-only join compares
the captured token. The roster carries the requested token and its `comparisonVerdict` in the
same frame, so dropping a separate gap cannot make a stale page look current. `unchanged`
confirms the token without an extra page read; `changed` or `unknown` calls `onGap` once for
each holder of that token. This invalidates the page for a refresh, not durable event replay or
a records `catchUp` read. A "read again" that finds the socket full is kept and sent
once it drains. If the roster is bare or dropped and the comparison is still pending,
the next heartbeat can ask again. The policy is asked again before every comparison is answered: a denial
drops the seat. On a shared socket, each comparison roster goes only to the
requesting tab. A seat whose policy has not answered for the socket's
actor is not compared; with the yes, a page that was current is told of an event that went by
meanwhile. Shared-state failures reject rather than claiming a trustworthy resume.
Custom transports must implement shared state consistently
across their nodes through `Transport.shared`; positions are neither timestamps nor node sequences.
Each distinct held page position is compared, including multiple islands in one tab. A live event
does not advance a page position: only a new page read supplies a new token. Shared-worker
heartbeats retain each tab's comparisons so a transient refusal cannot turn an unchecked page live.
Only events-only declarations support capture; mixed records/events declarations are refused.
Legacy subscriptions skip the join comparison but still receive application-event position metadata.
Every application publish awaits one shared-state write before bus delivery, including typing and
cursor events. A shared-store failure rejects the publish without delivering the event even if the
bus is healthy. Presence skips this write. Records `since` cursors keep their existing behavior.

The `ChannelHub` lives in the `sync` role. Everything else publishes an event with
`publishChannelEvent` (`./server`), on the bus the boot installed for the process — every role's
`startServices` installs the process's transport (`installChannelTransport`, `./adapter`): `runtime.ts`'s `transport`, else
the one `selectTransport` chose.

```ts
import { allow } from '@ultimat3/policy';
import { channel } from '@ultimat3/realtime';
import { publishChannelEvent } from '@ultimat3/realtime/server';

// Events only: no `records`, so nothing here reads the change feed and no replicator is needed.
export const orgFeed = channel('org-feed', {
  params: ['orgId'],
  catchUp: { name: 'orgFeed' },
  events: true,
  policy: allow('public'),
});

// In a job step or an action handler, after the write committed.
export const announce = (orgId: string, id: string): Promise<void> =>
  publishChannelEvent(orgFeed, { orgId }, { kind: 'changed', id });
```

| Fact | Rule |
|---|---|
| who delivers | every `sync` node bridged to that topic, to its members' `onEvent`. Under `x dev` the node is in this process and shares the bus; across processes the bus is NATS (`NATS_URL` set) or the app's own (`transport` in `apps/<app>/runtime.ts`) |
| after COMMIT | nothing here can see a transaction: an event sent from inside one is on every page before a rollback |
| at-most-once | never stored, never replayed — a member that was offline does not get it. Send "re-read", never state. A bus that refuses the send rejects (`X_TRANSPORT_UNAVAILABLE`); catch it where an event is not worth failing the write for |
| nothing booted | a unit test or a bare script publishes onto a heap bus no node hears (only a `subscribeChannelEvents` in the same process), and does not throw. A test that wants delivery swaps the bus through `@ultimat3/testing`'s override seam, which installs the bus its `ChannelHub` holds and releases it after |
| `realtime.enabled: false` | still safe to call: the bus exists, no node subscribes |

### Waiting for an event in server code

`subscribeChannelEvents` hears the same frames on the same bus, in any role: an action that holds a
call open until a worker in another process moves what it waits on. Under NATS every node hears
every publish; under `x dev` the bus is the process's own.

```ts
import { allow } from '@ultimat3/policy';
import { channel } from '@ultimat3/realtime';
import { nextChannelEvent } from '@ultimat3/realtime/server';

const opsFeed = channel('ops-feed', {
  params: ['orgId'],
  catchUp: { name: 'opsFeed' },
  events: true,
  policy: allow('public'),
});

// Answers the event, or null once 2 s pass; aborting rejects with the signal's reason.
// Either way, read the state again: an event says "re-read", and null is not "nothing changed".
export const awaitOperation = (orgId: string, operationId: string, signal: AbortSignal) =>
  nextChannelEvent(opsFeed, { orgId }, {
    timeoutMs: 2_000,
    signal,
    match: (event) => event['id'] === operationId,
  });
```

| Fact | Rule |
|---|---|
| `subscribeChannelEvents(decl, params, handler)` | resolves once the bus HOLDS the subscription, so a publish after the await is heard; answers `{ unsubscribe(), [Symbol.dispose] }` — `using sub = await …` ends it with the scope. Nothing is delivered after `unsubscribe()` |
| `nextChannelEvent(decl, params, { timeoutMs, signal?, match? })` | the first event `match` accepts (every event without one), else `null` at `timeoutMs`, counted from the open (`0` or less: `null` as soon as it is open). An abort — even mid-open — rejects with the signal's reason, a throwing `match` with its error; the first outcome wins and the listen closes however the wait ends |
| race-free waits | subscribe first, read the state, then wait — a change between the read and the subscribe is otherwise missed |
| refusals | the publish's own: `X_CHANNEL_DECLARATION_INVALID` on a channel without `events: true`, `X_TOPIC_FORBIDDEN` on a param that is no topic segment |
| at-most-once | an event published while nothing listened, or during a bus reconnect, is never heard: the caller's deadline and re-read are what make the wait correct, the event only makes it fast |
| refusals | `X_CHANNEL_DECLARATION_INVALID` on a channel declared without `events: true`; `X_TOPIC_FORBIDDEN` for a param that is no topic segment |
| no replicator | a node that serves no `live: true` query and no `records` channel reads no change, boots `live=none` on a real database, and is never `X_REALTIME_TOPOLOGY` |

## Channel records with no replicator

A channel's `records` come off the change bus every sync node reads. The WAL replicator fills it
— and needs a replication slot and the `REPLICATION` grant, cluster-wide on a shared Postgres.
Without one, `recordPublisher` (`./server`) is how an app puts its own **committed** rows on that
bus; every node turns them into `records` frames exactly as it does a replicated change (#682).

```ts
import type { ChannelEntity, LiveRow } from '@ultimat3/realtime';
import { recordPublisher, type Transport } from '@ultimat3/realtime/server';

declare const transport: Transport; // the process's bus — the one `selectTransport` chose
declare const runs: ChannelEntity; // an `entity()` a `channel(…, { records: [runs] })` lists
declare const finished: readonly LiveRow[];

// Once per process, at boot, naming every entity it will publish.
const publisher = recordPublisher({ transport, entities: [runs] });

// After the transaction commits.
export async function settled(): Promise<void> {
  await publisher.publish(runs, finished);
  await publisher.publish(runs, finished, { op: 'delete' });
}

export const shutdown = (): void => publisher.close();
```

| Fact | Rule |
|---|---|
| one per process | one publisher is one `producer`; its `seq` counts from 1, one per row, in call order. A node reads a hole in it as a gap, and the members of every records topic re-run their catch-up read. A NEW publisher is not a gap — publishers run side by side, one per process |
| committed rows only | call it after COMMIT. A row published from inside a transaction is on every page before a rollback; nothing here can see the transaction |
| what rides | the entity's record properties and nothing else: a sealed column and a property the entity does not declare are dropped. A row without its key is `X_RECORD_KEY_MISSING`, before any row of the call is sent |
| `op` | `upsert` (default) adopts the rows; `delete` removes them by key. A row whose channel params changed: publish its old image as a `delete`, then the new one |
| `write` | the keyed request the call runs inside (`writeDigest` of its idempotency key), so the writing page settles its own echo; or the digest you pass; or `null` |
| a send the bus refused | the call rejects (`X_TRANSPORT_UNAVAILABLE` from NATS); that row's seq stays spent, so the nodes see the hole and repair it |
| channels, never live queries | a publisher has no commit position, and a live window refuses a change below its own lsn as stale. Its changes reach the declared channels only; a live query needs the replicator |
| under `x dev` | an entity a publisher claims is no longer carried to channels by the in-process bridge — the app's publish is its one delivery, as in production. Live queries still hear the bridge |
| one producer kind per table | a sync node keeps the producer KIND (replicator or publisher) that first carried a table and drops the other's changes for it, logged once per table as `X_REALTIME_PRODUCER_CONFLICT` — a replicator and a publisher on one table was every row twice on every channel. The replicator carries every entity table, so the fix is always to stop publishing that one; the node decides again on restart |
| refusals | `X_INVARIANT`: an entity the publisher did not claim, a `write` that is not a digest, a closed publisher |

## The hooks

One record store and one socket per **page**, on `globalThis`: every island is its own bundle, so a
module-level singleton would be one per island. Both belong to the **page runtime** — the store,
the socket stack, the query client and core's transport — installed ONCE per page and never inside
an island: the page boot carries it, and where no boot is rendered the island loads
`/islands/page-runtime.<id>.js`, the one chunk `x build` builds from `@ultimat3/realtime/page-runtime`.
The island bootstrap `x build` prepends awaits that runtime, then installs realtime for its bundle —
`installRealtime({ signal: createSignal, cleanup: onCleanup })` — so a hook is a thin reader and an island never
constructs a client or a socket. The socket opens on the first live hook.

```ts
import {
  type ChannelRef,
  type MutatorLike,
  useChannel,
  useConnection,
  useMutation,
  useMutationQueue,
  useOutbox,
  usePresence,
  useQuery,
  useRecord,
  useRecords,
  useRefusedWrites,
} from '@ultimat3/realtime';

declare const orgId: string;
declare const postId: string;
declare const LIKE_POST: MutatorLike; // name + local twin + conflict — never the mutator VALUE
declare const orgFeed: ChannelRef<'orgId'>; // a `channel('org-feed', { params: ['orgId'], … })`
declare function onEvent(event: Readonly<Record<string, unknown>>): void;
type Run = { readonly id: string; readonly state: string; readonly startedAt: string };

const feed = useQuery({ name: 'liveFeed', live: true }, { orgId }); // AsyncState<readonly Row[]>
const posts = useQuery({ name: 'listPosts', entity: 'posts' }, {}); // one HTTP read, rows as records
const post = useRecord('posts', postId);                            // AsyncState<Row | undefined>
const pair = useRecords('posts', [postId]);                         // those keys, in key order
const runs = useRecords<Run>('runs', {                              // EVERY `runs` record on the page
  where: (run) => run.state !== 'done',
  order: (a, b) => (a.startedAt < b.startedAt ? 1 : -1),
  throttleMs: 1_000,                                                // optional: at most once a second
});
const like = useMutation(LIKE_POST);                                // await like(input); like.pending
// A ref names the primitive, never its URL: an action or query declared `http: { path, method }`
// is reached where the server's `<meta name="ultimate-pins">` says (core's `renderedActionPin` /
// `renderedQueryPin`), and a queued write keeps the pin it was sent under. A `:param` the input
// cannot fill is `X_MUTATION_PATH_UNFILLED`, before anything is painted or sent.
const connection = useConnection();                                 // .offline .online .reconnectAt .updateAvailable
const writes = useMutationQueue();                                  // .pending .failed
const outbox = useOutbox();                                         // .size — queued, not yet sent
const refused = useRefusedWrites();                                 // .writes, .dismiss(key) — refused on replay
const feedChannel = useChannel(orgFeed, { orgId }, { onEvent });   // records → the store; events → onEvent
const room = usePresence(orgFeed, { orgId });                      // the channel's roster
```

**One socket per origin and principal**: the page's socket lives in a `SharedWorker`
(`@ultimat3/realtime/sync-worker`, bundled by `x build`) shared by every tab; with no worker,
or one whose script the server no longer has (a deploy), the same engine runs in-page. Writes that find no network go to the page's outbox — overlay kept — and
replay over HTTP, under their original idempotency keys, when the socket comes back; `useOutbox().size`
counts them until the server takes each one, so an island's "sent when you reconnect" notice reads
the queue itself. A replay the server refuses for good leaves the queue and is `useRefusedWrites()`'s,
input and error, until dismissed; `mayHaveLanded: true` on one says it may be saved all the same.
`mayHaveLanded(error)` asks the same of what an online `mutate` rejects with.
**The queue's promise is written atop `page-outbox.ts`: saved once, or the person is told.**
An answer that may pass keeps its place (`outbox-verdict.ts`) and is asked about again, never before
its `Retry-After`: every open tab keeps the time and one of them asks (`outbox-ask-again.ts`). An
answer that has not come in 60 s is no longer waited for, and a `2xx` that is not the app's is no
answer (`outbox-send.ts`). A write sent and undecided for 22 h is never sent again: the server
knows its key for 24 h, and a clock may be off. An action that is not `idempotent` has no key there:
queue a `mutator()`, or a lost answer runs it twice. The outbox is
the page boot's (`@ultimat3/realtime/boot`): an island only reads it off the page. An app with no
island that does gets `@ultimat3/realtime/boot-reader`, which has none and fetches the other boot when
an earlier build left a write on the disk. On a page the
CLI renders no boot for (no scope tag, so nothing on it persists) the island's runtime chunk opens
no outbox, and such a write is refused like any other — rejected, overlay taken back — never held
in memory a reload would silently lose.

`<AsyncRegion state={feed()} …/>` takes the answer as-is: `AsyncState` is `@ultimat3/core`'s, the
same type `@ultimat3/ui` renders.

| Rule | Why |
|---|---|
| A query ref is `{ name, live?, entity? }`, never the query VALUE | importing a `query()` drags its read path into the island (698,801 B measured) |
| Lists hold keys; rows are the store's | a record updated by any answer or frame re-renders every list showing it, with no refetch |
| A `useQuery` list is in ANSWER order | the envelope's `order[type]` where the server sent one — an object enumerates integer-like keys ascending, so an `integer()` keyed newest-first feed rendered oldest-first from `records[type]` alone — else `records[type]`'s key order |
| A live `refetch` re-asks a REFUSED subscription | a refusal with no `retryAfterSeconds` stays `failed` on an open socket until it reconnects; `refetch` calls `LiveHandle.retry()` and settles on the node's next answer, so a pull-to-refresh does something in exactly that state. Any other live state settles at once: the socket is its refresh |
| A list that must GROW with the store is `useRecords(type, { where?, order? })` | a `useQuery` list holds its own answer's keys and `useRecords(type, keys)` the keys it was given, so a record a channel's `records` frame adopts reaches neither. The whole-type form is the channel-records counterpart of a live window: `ready` from its first read, every record of the type the store holds (optimistic ones included), default order by key, and none evicted while it is held — a row it alone kept goes when the last reader of the type lets go (#680) |
| An answer is the SAME object until what it shows moved | `useQuery`, `useRecord` and both `useRecords` forms hand back the previous answer — and its `data` array — while the status and every row object match: a refetch or poll that found the same rows, or a re-read after an unrelated change, re-runs nothing derived from it (Solid's `===`). A whole-type reader with `where` is not even TOLD of a record it neither shows nor would show: on a run page the viewer's alerts list stopped hearing the fleet's runs (180 of 200 frames, 0 its own) |
| A busy feed is throttled by the reader, `useRecords(type, { throttleMs })` | the first change is told at once, a burst as ONE notification at the end of the period, the last always lands; `release()` drops what is owed. A live board on a phone took ten records a second, each a whole-board redraw: `throttleMs: 1000` tells it 21 times in 20 s instead of 200. Absent or `0`: every change, as before. A non-finite or fractional value is `X_INVARIANT`; `schedule` injects the timer in a test |
| Knowing THAT records moved is `useRecordChanges(types, listener)` | one call per store update, the moved keys per type, and no hold on any row or type, so a page that re-renders on a channel's `records` pins nothing. `useChannel(...).error()` is the node's refusal of a `failed` membership |
| Every write is HTTP through core's `clientTransport` | one write path: the action's authz, idempotency and contract; the socket carries none |
| The answer's records are adopted before the overlay goes | a convergent twin never flickers back to the pre-write value |
| **No `solid-js` import.** Each bundle installs its own `SignalFactory` | every island carries its own solid-js; a signal from another bundle is invisible to its effects |
| Every member is a **getter**, every result an **accessor** | a value snapshotted at hook time never re-renders |
| `input` is read **once** | nothing here re-runs it; a changed input is a new `useQuery` |
| A timed re-read is `useQuery(ref, input, { poll: pollEvery(ms) })` | non-live refs only (a live ref refuses it by type: `LiveQueryOptions`); `refetch` through core's `visibleInterval`, so a hidden tab, a lost session and `release()` all stop it. A value, not a number: `useQuery` never references the timer, so only an island importing `pollEvery` carries it (the reference like control rose 39,210 → 41,477 B across wave 5a, nearly all of it this, 2026-11-05) |
| A component's hooks release themselves | `x build`'s island bootstrap installs Solid's `onCleanup` as `RealtimeInstall.cleanup`, and every `use*` hook registers its own release there: an island that forgets `onCleanup(() => h.release())` no longer holds a socket subscription and a cap slot across every client navigation until `X_SUBSCRIPTION_LIMIT`. `release()` / `using` stay, for a hook held outside a component (no owner, nothing registered) or let go sooner; every release runs once however many of them fire |
| One mutator's online writes are sent in call order | one lane per mutator NAME, page-wide (`PageWrites.lanes`): the next write's POST starts when the previous one settled — answered, refused or queued. A like then an unlike POSTed together could commit in either order and leave the row contradicting the last overlay. Overlays still paint at once; another mutator's writes do not wait |

**A server render** (no install, no DOM) answers `pending`, reports online and creates no page
state; a `useMutation` call refuses with `X_LIVE_SERVER_RENDER`. With a DOM and no install, every
hook is `X_REALTIME_UNINSTALLED`. `hasPageSocket()` is the guard a component with a static fallback
asks.

**Between island tests**, `resetPageRealtime()` (`.`) is the one reset: it closes the page socket —
whichever bundle's copy built it, through the page object — and drops the page object, the outbox
and the boot's promise. A mounted chunk carries its own copy of this package, so a test never reaches
into `Symbol.for('ultimate.realtime')` itself. Tests only; a page's state ends with its tab.

## Who a socket is

`syncNode({ authenticate })` is the one place a websocket gets an identity. It runs on the
upgrade **before** `server.upgrade`, so a refused credential never costs a socket, and the actor it
resolves is what every policy downstream decides against — the topic guard, `authorize`, `visible`,
the per-tenant subscription cap.

```ts
import type { Actor } from '@ultimat3/core';
import type { SyncGrant, SyncNodeOptions } from '@ultimat3/realtime/server';

declare function sessionFrom(
  request: Request,
): Promise<{ actor: Actor; expiresAt: number; token: string } | null>;
declare function renew(token: string): Promise<SyncGrant | null>;

// The one option this section is about; `syncNode({ …, authenticate })` takes it.
const options: Pick<SyncNodeOptions, 'authenticate'> = {
  // From @ultimat3/auth, or anywhere else: `sync` imports no authenticator, exactly as it owns no
  // business logic. `refresh` is yours too, so the framework retains no credential of its own.
  authenticate: async (request) => {
    const session = await sessionFrom(request);
    return session === null
      ? null
      : { actor: session.actor, expiresAt: session.expiresAt, refresh: () => renew(session.token) };
  },
};
```

| The answer | What the node does |
|---|---|
| a `SyncGrant` | upgrades, and the socket carries `grant.actor` |
| `null` | **401** `X_SOCKET_UNAUTHENTICATED` — a decision, and the client's own condition |
| a thrown session refusal (`X_UNAUTHENTICATED`, `X_SESSION_EXPIRED`: core's `isSessionRefusal`) | the same as `null` — what `@ultimat3/auth`'s `authenticate()` throws for a signed-out, expired or forged cookie |
| any other throw | **503** `X_SOCKET_AUTH_UNAVAILABLE` — a failure, reported, and the client is told to retry |
| the option is absent | upgrades **anonymous**, and `start()` warns: every policy on that node is being asked about `null` |

`expiresAt` is the half a long-lived socket needs: the node re-decides an expired grant on an
interval (`reauthenticateIntervalMs`, 30s), calling `refresh` and then `hub.onActorChange` +
`registry.reauthorize` — so a revoked role drops the topics and subscriptions it no longer covers,
and survivors are re-snapshotted under the new authority. No `refresh`, and an expired grant closes
the socket with `1008`; the client re-dials with a fresh credential. A `refresh` that *raises* keeps
the socket and retries next pass — a token service timing out is not a revocation. So does an
`authorize` that *fails* for another actor of the same org: its live query is sent nothing, and each pass
asks again, without `refresh`, until it has answered; a host that calls `reauthorize` itself has to call it
again. One that fails as the actor moves to another org ends the live query, refused under its sid with that
error: the window it was on is the old org's (`live-tenancy.test.ts`). A raised session
refusal is the exception: it IS a revocation, and closes the socket with `1008` like `null` does.

**How soon a new rule reaches a socket that is open.** An HTTP request asks your authenticator every
time. A socket asks at its next re-decision: once its grant is over (five minutes under
`configureAuthenticator`, or your `credentialTtlMs`), at the first pass after that. A pass starts every
30 s, unless the one before still runs: it asks socket by socket, so over many of them, or with a slow
authenticator, it takes longer than that. `mfa.requiredFor` of
`@ultimat3/auth` is such a rule: somebody it starts to name keeps what their open sockets may read until
then. And a rule that **throws** fails every HTTP request but closes no socket: the socket goes on as the
actor it was, asked again at each pass, **for as long as the rule throws**. The node reports each failure as
`sync.reauthenticate`.

`reauthFailureLimitMs` ends that (`As of 33.5`, opt-in): an app declares it beside its authenticator,
`configureAuthenticator(resolve, { reauthFailureLimitMs })`, and the boot hands it to `syncNode`. A socket whose `refresh` has only
raised or gone silent for longer than that is closed `1013 X_SOCKET_AUTH_UNAVAILABLE`:

| | |
|---|---|
| counted from | the last time `refresh` (or the upgrade) answered **for that socket**. One answer starts it over. That answer is a whole credential lifetime old before it is asked for again, so set it above that: 15 minutes beside the five. `configureAuthenticator` refuses one that is not |
| the page | is told to dial again after a delay of its own, spread over `drainSpreadMs` (30 s) as a drain's are. It is **not** signed out: its session, reads and queued writes stay, and it is let in once the authenticator answers |
| a "no" (`null`, a session refusal) | closes with `1008` at once, as ever |
| an authenticator that never answers | holds the limit up for nobody: sockets whose turn never came are closed too, unless others were answered meanwhile |
| the log | one `sync.reauthenticate gave up` line an outage, with how many sockets it closed, once the last has gone or somebody is answered |

**Without `authenticate` this node is single-tenant.** Every actor is `null`, so
`hub.guard('org.*.feed', ({ actor }) => actor?.orgId === …)` denies everyone and the only guard that
lets anything through is one that reads no actor at all.

Authz goes through `@ultimat3/query`'s `guardQuery`, which is the only contact with `@ultimat3/policy`.
One authz system, never two: `policy` is evaluated **once per subscriber**, never once per query.
Two actors on one live query get two different result sets, and a row that leaves an actor's policy
is delivered to them as a `delete` — never as silence.

**The shared read is a TENANT's, never the node's.** One `(query, input)` is one window per org:
its id is `windowId(queryHash(name, parsed), tenant)` — `parsed` the input as the query's own
schema parsed it (`LiveQueryDefinition.queryId`), so a key the schema strips opens no second window
— the tenant being the subscriber's `actor.orgId`, and its source is read in a context that
carries that org and nothing else of any subscriber's. So a repo that leaves the tenant to the
acting actor — what `x g query --live` generates — reads on a sync node exactly as it reads over
HTTP, and no org predicate is written by hand.

A hand-written `LiveQueryDefinition` (`@ultimat3/realtime/server`) that resolves per input in
`prepare` returns a `PreparedWindow` — `{ matcher, rowEntity, rowKey }` — and the entry is built
from that answer, never looked up again: a bounded cache another subscribe evicted in between would
answer nothing, and the entry would be born reading no table.

| On a sync node | Answer |
|---|---|
| two subscribers of one org, one `(query, input)` | one window, one read, one policy pass each |
| two subscribers in two orgs, one `(query, input)` | two windows, two reads, two retained patch rings — a row of one is never in the other's, policy or not |
| the source names no org (`db.posts.orderBy(…)`) | scoped to the window's tenant by `@ultimat3/entity`'s guard |
| the source names ANOTHER org | `X_TENANCY_ACTOR_MISMATCH`, as over HTTP — it was answered, until 2026-10 |
| a subscriber with no org reads a tenant-scoped table | `X_TENANCY_ACTOR_ORG_REQUIRED`, as over HTTP |
| a reconnect presents a cursor minted in another org's window | a cold start: one snapshot, never a replay of that window's patches |
| a reconnect presents a cursor whose `sig` is not its own | a cold start, for the same reason: `holds` is the node's word ([below](#limits-stated-plainly)) |
| the actor changes within its org | nothing of the window until `authorize` has answered for the new one, then the window whole, or the refusal under the sid; one that fails is asked again at every re-auth pass |
| the actor changes org mid-connection | `reauthorize` re-seats the subscription on its new tenant's window and sends that snapshot |

The read's actor is `serviceActor({ id: 'live-window', orgId })` — the shape a job run gets. Never
a subscriber's: a window has many, and one subscriber's identity on a shared read is that
subscriber's entitlements becoming the window's.

**A refusal reaches the page as itself.** A subscription the node refuses is an `ack` carrying
`{ code, cause, fix }`; the client revives it as a branded `UltimateError` (`meta.origin:
'remote'`), so `useQuery`'s `failed` state and an `<ErrorState>` render that code and that fix.
Handed over as the bare wire object it failed `isUltimateError` and rendered as `X_INTERNAL`.

## What one socket may cost

Every ceiling on this node, and the option that moves it. Each one is a default, not a policy: an
app narrows or widens it where the object is constructed, and none of them can be raised from the
wire.

| Ceiling | Default | Option | Refused with |
|---|---|---|---|
| concurrent sockets on this node | 250,000 | `syncNode({ maxConnections })` | `503` + `retry-after-ms`, the same shed as the accept budget |
| inbound bytes per frame | 256 KiB | `syncNode({ maxFrameBytes })` | a `1009` close, by `Bun.serve`'s `maxPayloadLength` and by the node itself — a listener shared with a `deviceSocket()` takes the widest mount's limit |
| inbound frames per socket | 64/s, burst 256 | `syncNode({ maxFramesPerSecond, frameBurst })` | `X_FRAME_RATE_LIMIT` |
| live subscriptions per socket | 128 | `new LiveQueryRegistry({ maxPerSocket })` | `X_SUBSCRIPTION_LIMIT` |
| live subscriptions per actor (anonymous: per resolved client address), across its sockets | 1,000 (`DEFAULT_MAX_PER_ACTOR`) | `new LiveQueryRegistry({ maxPerActor })`; the boot passes `realtime.maxSubscriptionsPerActor` | `X_SUBSCRIPTION_LIMIT` |
| sockets per actor; an anonymous network (IPv4 exact, IPv6 /64) gets 8 × (`ANONYMOUS_SOCKET_MULTIPLIER`) — one NAT is many people | 16 (`DEFAULT_MAX_SOCKETS_PER_ACTOR`); 128 per anonymous network | `syncNode({ maxSocketsPerActor })`; the boot passes `realtime.maxSocketsPerActor` | `429 X_SOCKET_LIMIT` |
| live subscriptions per tenant | unset | `new LiveQueryRegistry({ maxPerTenant, tenantOf })` — **both**, or it arms nothing | `X_SUBSCRIPTION_LIMIT` |
| distinct `(query, input)` pairs per node | 10,000 | `new LiveQueryRegistry({ maxEntries })` | `X_SUBSCRIPTION_LIMIT` |
| changes queued in one live window's lane | 1,024 (`DEFAULT_MAX_LANE_DEPTH`) | `new LiveQueryRegistry({ maxLaneDepth })` | nothing refused: the change is shed for that window, which is staled and re-read by the next queued change; counted as `registry.changesShed` |
| how long one entry's SHARED snapshot read may hold its slot | 30s | `new LiveQueryRegistry({ readDeadlineMs })` | `X_TIMEOUT`, to that read's caller AND every subscriber joined to it |
| channel topics per socket | 64 | `new ChannelHub({ maxTopicsPerSocket })` | `X_SUBSCRIPTION_LIMIT` |
| distinct channel topics per actor (anonymous: per network), across its sockets | 2,048 (`DEFAULT_MAX_TOPICS_PER_ACTOR`) | `new ChannelHub({ maxTopicsPerActor })` | `X_SUBSCRIPTION_LIMIT` |
| distinct channel topics per node | 10,000 | `new ChannelHub({ maxTopicsPerNode })` | `X_SUBSCRIPTION_LIMIT` |
| outbound bytes buffered on one socket | 1 MiB | `syncNode({ maxBufferedBytes })` | the frame is dropped and `send` answers `false` |
| dropped frames before that socket is closed | 32 | `syncNode({ maxDroppedFrames })` | close `1013` (`overloaded`), reason `backpressure` |
| time one socket may route no frame | 120s | `syncNode({ idleTimeoutMs })` | close `4001` (`idle`), reason `idle timeout` |
| time a socket outlives a `refresh()` that has no answer | none | `syncNode({ reauthFailureLimitMs })` | closed `1013`, the page dials again after a delay of its own |
| time one grant's `refresh()` may hold the re-auth pass | 10s (10 000 ms) | `syncNode({ grantRefreshDeadlineMs })` | reported and skipped: the grant stays expired and is asked again next pass |
| time a renewed socket's channels and live queries may go without one being re-decided | the same 10s | the same option | reported, and that socket is closed `1008`: it dials again and every seat is decided afresh |
| retained patch bytes per node | 64 MiB | `new RingChangeBuffer({ maxBytes, maxBytesPerQuery })` | eviction, then a re-snapshot on resume |
| array lengths and `input` nesting in a frame | `FRAME_LIMITS` | none — a hard ceiling | `X_PROTOCOL_VERSION` |

**Every one of those is taken as a reservation, not checked.** A subscribe holds nothing until three
awaits later, so `SubscriptionBook.reserve(socket, sid)` and `ChannelHub`'s bridge reservation decide
the sid claim and all four subscription caps **synchronously, before the first `await`**, against a
count that already includes the subscribes still in flight. One WebSocket write carrying N subscribe
frames used to pass every cap N times — the ordinary case, no attacker required. The slot is given
back in a `finally`, and releasing twice is a no-op.

The accept budget bounds the accept **rate**; `maxConnections` bounds the **count**, and they are
two different attacks — 500 accepts/s held open with one keepalive each is 1.8M sockets an hour.
Both the count and `/readyz` are re-asked **after** `authenticate` resolves and immediately before
`server.upgrade`: awaiting app code is awaiting a token service, and a restart storm parks every
client of a dead node in there at once, each having passed a cap the node has since filled.
The frame budget is per socket and checked at the top of the frame router, before anything a frame
can reach: a subscribe frame is a database read, a presence write and a fleet-wide publish, and one
authenticated socket is the cheapest foothold there is.

`FRAME_LIMITS` is the wire's own hard ceiling — array lengths (`cursor.ids`, `patches`, `rows`,
`members`) plus the depth and node count of a client-supplied `input`. It is not an option:
`input` reaches `canonicalJson`, which recurses, so an unbounded one is a stack overflow in the
process rather than a slow query.

## One record per `type:key`, per page

Two islands showing post #7 hold **one** record, not two copies. The page's `RecordStore` is the
whole client store: every live window, every `useQuery` list and every `useRecord` is a projection
over it, and an HTTP answer's records, a socket patch and an optimistic write all land in it.

| Rule | Why |
|---|---|
| Identity is `type:key` — the entity's NAME and the key the SERVER computed | two entities may spell one key the same way, and the browser has no entity schema to derive a key from |
| The live path names the type server-side (`recordTypeForTable`) | a changefeed speaks tables; the store speaks entities |
| Two layers: synced truth and the optimistic overlay | a refused write drops its overlay and shows exactly what the server said — never a stale before-image |
| The overlay is REPLAYED over every server update | two pending writes on one row land in order on top of someone else's change |
| A server frame that echoes this page's write names it — `records.write`, `patch.writes` (a delta resume names each it replays), `writeDigest(idempotencyKey)` — and settles it in the frame's own batch | merged under its still-pending twin, the echo painted the write twice (truth plus overlay) until the HTTP answer landed. `ChangeEvent.write` is `string \| null`, required, so a producer cannot forget it |
| A value is **replaced, never mutated**; a write **merges** columns | a mutated row is a render that never happens; a narrower projection must not blank a wider one |
| A structurally bad row is `X_RECORD_REJECTED`, dropped and reported | never partially merged — a keyless row would overwrite another record |
| The last holder leaving evicts the record | an infinite scroll must not retain every row it ever saw |
| A joined channel keeps the rows its frames and catch-up reads adopted — dropped (the last `useChannel` released) it evicts each it alone kept; a row the server removes leaves its keep at once | a `records` frame's rows carry no reader hold: a run page's channel left its events behind after the reader navigated away |
| Each type is capped — `new RecordStore({ maxRowsPerType, maxRowsByType })`: `maxRowsPerType` for every type (default `DEFAULT_MAX_ROWS_PER_TYPE` = 10 000), `maxRowsByType: { run_logs: 50_000 }` for the types it names; `Infinity` turns a cap off, anything not a whole number ≥ 1 is `X_INVARIANT`. Past it, at the close of a batch, the least recently written row goes — never one a key reader holds (`useRecord`, `useRecords(type, keys)`, a `useQuery` list, a live window), never one a pending write touched, never one that arrived in that batch | a backstop against a fleet feed joined for hours, which adopts a row per run forever — not a view limit: the default sits far above what a page shows of one type. Neither a channel's keep nor a whole-type reader (`useRecords(type, selection)`, which shows at most the cap) exempts a type, so a type a page shows more of than the default names its own cap |
| A principal change clears the store | nothing of the previous principal survives in memory |

## Reconnect is the hard part

A deploy drops N sockets at once and every one asks "what changed since X?". If that answer needs
arbitrary WAL replay or a re-run of every query, a rolling restart becomes a self-inflicted outage
that outlasts the deploy. The design confronts it with exactly two paths and no third:

| Path | When | Cost |
|---|---|---|
| **delta** | the cursor's gap is inside the retained window and inside the budget, and the page holds fewer than 512 rows | one buffer read, zero DB work |
| **snapshot** | out of window, past `maxLagMs`, or past `reconnectBudget` | one bounded indexed query |

A `LiveCursor` is `qid` + `lsn` + last-seen `ids` + `at`, and nothing else. The ids let a delta be
re-filtered per subscriber, because the retained window stores **pre-policy** patches. It carried a
result-set `digest` and a `count` until 2026-08-24; both were written by every snapshot and read by
nobody, and the digest cost a canonical serialize plus a hash over every row of every snapshot —
paid once per live query per reconnecting socket. `resumeFrom()` picks the path,
`shouldResnapshot()` explains it, and the budget is a cost model in patch-equivalents
(`snapshotCost: 250` = "replaying 250 patches costs a snapshot") so the expensive path is *chosen*,
never stumbled into.

On drain, `drainPlan()` gives every client its own jittered slot in a spread window and the node
sends a `reconnect` frame carrying that delay — clients redistribute instead of stampeding.
`AcceptBudget` is the receiving node's token bucket, and a refusal always carries a retry delay,
because refusing without one just moves the herd next door. **A token is reserved before `authenticate`
and refunded on every exit that takes no socket** (22.1.0): a 401, an authenticator that throws, a
shed after it, an upgrade that did not take. Reserved first, so a reconnect herd reaches the token
service bounded by the burst; refunded, because spent-and-kept, one client dialling with no
credential drained the bucket and every signed-in reconnect behind it was shed. Not per client IP:
behind an ingress every dial has the ingress's address, and a forwarded header is the caller's own
claim.

**A socket from another origin is refused** — `403 X_SOCKET_ORIGIN_REFUSED`, before `authenticate`
and before the budget. A websocket carries the session cookie and no CORS applies to it, so a page on
a sibling host (same-site, which `SameSite=Lax` does not stop) could open one as its visitor. The
rule is `@ultimat3/core`'s `proveSameOrigin`, the one `@ultimat3/http`'s CSRF check asks, and what
is admitted is decided in `sync-origin.ts`:

| Admitted | When |
|---|---|
| no `Origin` header | always — RFC 6455 has every browser send one, so its absence is not a browser |
| `syncNode({ allowedOrigins })`, compared exactly (scheme, host, port) | when any is declared. The declaration is the WHOLE list (24.0.0): the origin the node was reached on is no longer admitted beside it, because that origin is read off the `Host` header and a sibling subdomain pointed at the node would be "its own". `sec-fetch-site` is not read beside it, for the same reason |
| the origin the node was reached on | only when nothing is declared. A node reached over plain `http` also admits the `https` spelling of that host and port: TLS ended at a proxy, the scheme is not knowable there, and a browser sends no `sec-fetch-site` on a websocket handshake |

The CLI passes `APP_URL`'s origin, which the Compose rung (`:3000` / `:3001`) requires on `sync`
and the Helm chart sets from `ingress.host`. Under `x dev` it also adds the web role's own origin
and its `localhost`, `127.0.0.1` and `[::1]` spellings to a declared list, so `x dev --port 4000`
beside an `.env` naming `:3000` still connects, and passes `admitReachedOrigin: true`, which keeps
the origin the node was reached on beside the list (a Codespace, a tunnel: `x dev` binds loopback,
so a `Host` reaches it only through a forward its own user set up); a container adds nothing, and a wrong `APP_URL`
there refuses. The refusal's cause names the origin that asked and every origin the node admits;
its fix is an `export APP_URL=…` for your own origin, never with the one that asked: any page can ask.

**The node's `/healthz` and `/readyz` tell the detail to a listed peer only**
(`syncNode({ healthDetailPeers })`, default the box itself). A request carrying `Forwarded`,
`X-Forwarded-For`, `X-Forwarded-Host`, `X-Forwarded-Proto`, `X-Real-IP` or `Via` is told the
verdict only. A proxy that adds none of them is indistinguishable from a direct peer: a
header-less proxy must not route the health paths.

The client dials itself back. A closed socket arms one timer — the node's delay when a `reconnect`
frame assigned one, otherwise `@ultimat3/core`'s `backoffDelay()` on the client's `backoff` (core's `RetryPolicy` fields `base`/`max`/`factor`/`curve`/`jitter`) — and that timer calls `connect()`, which re-subscribes
every registration **and re-announces every topic**. Topic membership is state on the node's socket
and `hello` carries none of it, so without that half a channel goes silent from the first reconnect
onwards while its handler is still installed — and its presence membership is swept, because
subscribing to a topic *is* joining the room. `reconnectAt` is what a component renders while it
waits; `close()` cancels it, and `connect()` starts over. The timer comes from an injected
`Scheduler`, so a test fires it by hand instead of sleeping.

A browser's curve is `browserBackoff` — the same core curve, `equal` jitter, capped at
`BROWSER_RECONNECT_MAX_MS` (4s) where the server-side `defaultBackoff` caps at 30s: a node that
comes back is reached within seconds, and so is the `update-available` it carries. The socket
engine (one per origin, in the `SharedWorker`) keeps none of it across pages: a page arriving while
the node is down dials at once on a fresh curve, and the last page leaving forgets the target, so
the next build's page never dials with the old build id. While it waits out the slot a draining node
gave it, it answers a tab's `open` with a close, so the tab goes on asking and the slot is kept. It
forgets `update-available` at each `hello` of the node, which repeats the notice if it still holds.

### A live read joins its caller's trace

`As of 2026-11`. A `subscribe` frame may carry `traceparent` (additive, no protocol bump), from
`LiveClient({ traceparent: () => … })`, asked per frame. The node keeps the newest subscriber's on
the window: the snapshot a subscribe causes runs in `live.snapshot <query>`, a child of it; a
re-read a change forces runs in `live.rerun <query>`, linked to it and parented on the change
(`@ultimat3/query`'s `traceLiveRead`). A non-string or oversized value is dropped at decode and an
unparsable one ignored — telemetry never fails a subscribe. The page socket sends none: a browser
holds no ambient trace.

### Liveness: `heartbeatMs`

A half-open socket — the TCP connection is dead and no `close` ever fires — is invisible to the
browser. The client is the only thing that can end one, and the page socket beats at the default
below (`heartbeatMs` on the internal `LiveClient`; `0` disables the pass).

| Property | Behaviour |
|---|---|
| Default | `DEFAULT_HEARTBEAT_MS`, 10s — a third of the default presence ttl, until the node names its own on its `hello` reply (`hello.heartbeatMs` = `min(ttl / 3, idle / 4)`, floored at 1 s): the client follows that for the life of the socket, and the SharedWorker engine judges a tab on the longer of the two: silent for three beats it is asked (a hidden tab's timers run once a minute), and let go of when it does not answer either. The client's own number: `realtime.heartbeatMs` in `app.config.ts` was deleted 2026-08-19 because nothing read it |
| One beat | a `hello` — which carries no cursors at all; `HelloFrame` has no resume list, so a beat and an opening frame are byte-identical — plus one subscribe frame per topic held |
| Why the topics | on the node, repeating the subscribe frame **is** the presence heartbeat; presence has no frame of its own in either direction |
| Not a deploy check | `update-available` answers a skew between the build the client claims — the `hello`'s `buildId`, or `?build=` on the dial; every hello is read and the latest one is the record — and the node's own. A client says the same build on every beat and the node's never moves while the socket is open, so every `hello` on one socket answers the same forever. A client hears about a deploy on the socket it opens against the **new** node |
| Silence | nothing received for **two** intervals ⇒ close `4000` (a private-use code, so it is distinguishable in a log) and arm the reconnect. Judged from the last frame of any kind, since the point is that bytes still cross |
| Not an interval | one armed tick, re-armed by itself, on the same injected `Scheduler` the reconnect uses — a client is either beating on a live socket or backing off toward a new one, never both |

`realtime.heartbeatMs` in `app.config.ts` is **gone** `As of 2026-08-19` — it was read by nothing,
and an app that still sets it fails `x verify`'s typecheck step with TS2353 (`'heartbeatMs' does not
exist in type 'Input<RealtimeConfig>'`). Delete the line; this option is the only knob that changes
behaviour, and the node's presence beat is derived from its TTL rather than configured.

### A `send` that returned is not an acknowledgement

`WebSocket.send` on a CLOSING socket discards the frame and returns normally, so a drained mutation
is `inflight` — never `acked` — until the server settles it with an `ack`/`fail` frame, or a lost
connection returns it to `pending`. Only `pending` entries are sendable, so nothing is put on the
wire twice by a reconnect that raced an ack.

| Rule | Consequence |
|---|---|
| `drain()` is **one pass at a time**, chained rather than joined | two overlapping passes read the same entry as sendable and put one key on the wire twice; a later pass could also overtake the one in front of it, which is the ordering guarantee gone. A caller that enqueued mid-pass gets a pass *behind* it, not that pass's promise |
| A pass stops at the first refusal | continuing past a failure is how a sync engine reorders a user's intent |
| Backpressure **declines**, it does not fail | over `MAX_BUFFERED_BYTES` (1 MiB, the node's `backpressureLimit` at the other end of the same socket) the sender throws `X_TRANSPORT_UNAVAILABLE`, the mutation stays pending and the next drain resumes there. `ClientSocket.bufferedAmount` is optional; a socket that does not report it is treated as never backed up |
| Delivery is therefore at least once | every mutation carries an idempotency key — the `key` argument, or `<mutator>:<uuid>` — and the resend carries the same one |
| A lost connection **cancels the pass it interrupted** | the lane orders passes against each other, but a socket death is not a pass and cannot reach one parked inside `send`. `requeueInflight()` bumps a connection epoch; a pass whose epoch went stale returns and leaves the rest `pending`. Without it the parked pass resumed and marked everything behind it `inflight` for a dead socket — never re-sent (`inflight` is not sendable) and never acked |
| The store is handed **snapshots, by key**, never the live entries or the whole queue | `QueueStore.write` is a durable write and may await before it reads; given an entry itself it persists a status that was never true when it was called. By key, because two tabs of one user share the store and a whole-queue save let the last tab erase the other's write |
| One tab drains at a time, and drains what every tab queued | the outbox's replay runs under the Web Lock `ultimate-outbox:<principal>` and re-reads the queue first, so a write another tab queued is sent, in order, and a stored `inflight` from a closed page goes back to `pending` |

`localOutbox({ warn })` — where a disk that refused the queue is said
(`X_LOCAL_STORE_UNAVAILABLE`, default `console.warn`); the outbox then queues in memory for that
principal. `localOutbox({ send })` — an app's own transport, taken at its word: it resolves for a write
that is saved and for no other, and its fourth argument aborts once nobody waits for the answer.

`maxQueued` — the outbox's ceiling, on `pageOutbox({ maxQueued })` (the page's outbox: the first
call in a tab builds it) or `localOutbox({ maxQueued })`, and carried to every queue the outbox
opens, the memory fallback included. A whole number ≥ 1 (`X_INVARIANT` where the outbox is built);
absent, no ceiling. An app sets it as `realtime: { maxQueued }` in `app.config.ts`; the page boot reads it off the document (`<meta name="ultimate-outbox-max">`, core's `CLIENT_OUTBOX_MAX_META`). It counts writes still to send (a refused one kept for the UI is not); past it
a NEW write is refused, `X_OFFLINE_QUEUE_FULL`, to the mutation that
made it — a key already queued collapses as always, and nothing queued is ever dropped to make room.
`OfflineQueue.open(store, { maxQueued })` is the same rule one level down.

### Limits, stated plainly

- **The change window is per node, and a `qid` window can only be.** A client that reconnects to a
  *different* `sync` node has no ring there and takes the snapshot path. It is not a placement bug:
  a patch is query-scoped, and the replicator is entity-scoped — it holds no compiled shape, no
  matcher and no window, so it cannot produce one. That node reads the window only if nobody there has it
  open, if the page has seen changes that window has not, if its cursor cannot say which (the node it
  comes from had heard of none yet), or if it stands where the page did and holds a row the page left
  without: a deleted row does not come back. Such a read is **shared**, one per (query,
  node) and not one per client. A cross-node delta needs an *entity*-keyed window each
  node fills from the change stream it already subscribes to, which is a `ResumeSource` shape change.
- **A ring is complete from its floor, and never from the start of time** (24.0.0). A
  `RingChangeBuffer` ring is born with one: the lsn of its first patch, or the lsn its window was
  read at (`floorAt(qid, lsn)`, which only ever raises it and drops what a re-read superseded). A
  cursor below the floor re-snapshots. A ring used to be born with none, so a cursor minted on
  another node resumed as a delta over changes this node never retained.
- **Fanout is at-most-once, and a gap is detected rather than assumed away.** The replicator stamps
  every published change with `producer` + `seq`; a `sync` node that sees a skipped sequence —
  or, since 24.0.0, a new `producer` after one it already read: the run before it died, and the
  tail of a dead stream has no later sequence to be missed against —
  invalidates every window it holds and desyncs every subscriber, so the next change to each query
  re-reads and re-snapshots — and tells every member of every open topic that carries records
  `replay-gap` at a new epoch, so each re-runs its channel's catch-up read (`ChannelHub.invalidate`,
  24.0.0, #681). A bus that reconnected is the same repair, with no later message needed. **The
  producer also says its count with no change behind it** (`x.change.-tail`, `replicator-tail.ts`,
  `As of 2026-12`): at a run's start, each time its own bus connection comes back, and each time the
  slot is confirmed (10 s). A node short of that count repairs at once, so a change lost on a quiet
  app is never held until the next write. A node older than the tail drops the word and learns of
  the hole from the next change. Both fields are optional on the bus, so a publisher that does not sequence simply detects nothing.
  **A change too big for the bus never holds back the next one** (`replicator-fit.ts`, `As of
  2026-12`): over the server's own `max_payload` it goes out without its largest values, named in
  `omitted`, and each node re-reads the windows of that tenant and the topics that show the row.
  Said once per table (`realtime.change_oversized`: table, bytes, limit, columns), never a value.
  An event or a presence value over it is refused to its caller, with the size.
- **What a NATS connection cannot carry is refused before it is written** (`nats-wire.ts`): a subject
  over 3,900 bytes, holding whitespace or with an empty token is `X_TRANSPORT_PROTOCOL`; a topic
  over 2,048 characters is `X_TOPIC_FORBIDDEN`. The server hangs up on such a line, and a
  subscription is sent again on every reconnect: one was a node with no live updates at all.
  Data in a subject goes through `subjectToken`, one spelling per value: ordinary ids as they are,
  any other as `_b64_` and base64url (`_` and an id that itself starts `_b64_` included), and past 256
  characters a fixed-size digest (`~` and 43 characters). A node reads the table and the tenant from
  the envelope, never from the subject, so builds that spell it differently interoperate. What reads
  it is a consumer or a permission of your own.
- **No row, tenant or table stops the feed.** A change the bus refuses twice while it is up goes out
  bare, with its table and tenant and no row; refused again, the run's count goes out with a hole in
  it, every node reads its lists again, and the change is passed over (`stats().skipped`,
  `realtime.change_skipped` once per table: the table and the size, never a value;
  `replicator-refusal.ts`). A bus that will not take the count either has told nobody, and one that
  is away (`X_TRANSPORT_UNAVAILABLE`) has refused nothing: the change waits for both. A row its own entity
  refuses goes out as its key and its tenant (`realtime.change_unread`). A **table** with no entity or
  no text id still ends the stream: that is a declaration to fix, and it is said at the first change.
- **A session the node refuses reaches the page** (`client-refusal.ts`): a browser cannot read a 401
  on an upgrade, so the page's dial (`refused=frame`) is answered on the socket. After three in a row
  that span 30 seconds every live read and channel, a later one included, is `failed` with
  `X_SOCKET_UNAUTHENTICATED`, said once in the console. A refusal never resets the backoff and never
  ends it: the dials go on at the capped delay, and the first one let in heals them all. After a
  refusal an open socket is not `connected` until the node's first word, and the shared engine
  answers no tab's `hello` before that word.
- A `recordPublisher`'s changes are sequenced too (`source: 'publisher'`): a hole in one is a
  gap; a new publisher is not, because publishers run side by side. **A replicator restart
  chains — a deploy too** (envelope v2): a run's first envelope carries `from`, where its feed
  says it resumed (`ChangeFeedStartOptions.onResume`: the resume position, or the slot's
  `confirmed_flush_lsn`), and a clean `stop()` publishes a handover on `x.change.-handover` — its
  last `seq` and `through`, how far the slot was confirmed (`ChangeFeed.position()`). A node that
  read up to `from` (changes, or a handover) takes the new run as a continuation: a stop + start,
  or a new replicator process after a clean stop, re-snapshots nobody. A crash (no handover) whose
  slot was confirmed past what the node read, a lost tail, a new slot, a resync, a feed that does
  not implement `position`/`onResume`, and every older replicator or node still gap. So does a
  deploy that adds or drops a table (`carriesOf`, 33.5): the old replicator passed over what was
  written to a table it did not know and confirmed the slot past it, so a run says which tables it
  carries and chains only on one that carried the same. A `ChangeFeed` of your own says it with
  `tables`; one that does not is taken to carry them all — either roll
  order is safe; sync nodes first is what lets the replicator's own roll chain. Durable replay (JetStream) is a separate decision — retention,
  storage and replay window — and is deliberately not this mechanism.
- **A bulk write re-reads only the windows over its entity.** `updateAll`/`deleteAll` name a
  filter, not rows, so the in-process replicator calls `registry.invalidate(entity)`: windows whose
  shape reads that entity go stale and their subscribers desynced. The next change, or the retry a
  moment later, re-reads the window and re-snapshots every subscriber. The
  channels are told too — `ChannelHub.invalidate(entity)` — so every topic carrying that table
  sends its members `replay-gap` and they re-run the channel's catch-up read.
- **`desynced` has a reader.** A subscriber recorded as diverged — a dropped patch, a gate that
  failed, a window that lost its tail — is served a fresh snapshot out of the shared window on the
  next delivery, and only then is the mark cleared. A snapshot the socket refuses leaves it
  diverged, which is the state it is actually in.
- **The client's cursor advances on every patch, not only on a snapshot.** Left behind, `cursor.at`
  froze at the last snapshot and `shouldResnapshot`'s lag check answered "re-snapshot" for every
  client connected longer than `maxLagMs` — the delta resume the retained window exists for, dead
  exactly during the deploy storm it was built for.
- **The socket carries no writes (protocol 3, 21.0.0).** A write is HTTP; an `ack` is only ever a
  refusal, naming the subscription it refused (that window renders `failed`) or the socket for a
  frame the node could not read — including a `mutate` from a client one major behind.
- **Nothing on the client detects drift, and nothing ever did.** `verifyDigest()` claimed to and had
  no caller (deleted 2026-08-23); the `digest` it read went with it (2026-08-24), along with the
  `count` beside it. What detects drift is the server's `desynced` mark and the re-snapshot it
  triggers. Removing the two fields moved `PROTOCOL_VERSION` to **2** — `cursor()` decodes through
  readers that throw on an absent field, unlike the `list()` that made `hello.resume`'s removal free.
- **Backpressure drops patch frames.** That is safe *only* because a re-snapshot is cheap: the drop
  is recorded on the socket (`desynced`) and the next delivery re-snapshots rather than diverging.
- **A dropped `events` frame is not repaired** (a dropped `records` frame is: `replay-gap` once the
  socket drains). An event has no replay cursor or re-snapshot, so tier 1's live `events` are
  **at most once**. Every refusal is counted — the series
  `channel_frames_dropped_total` (no labels: a topic is client-chosen, so a per-topic label is
  unbounded series one socket can mint), the log line `channel.frames_dropped` at `warn` carrying
  `{ topic, dropped, total }`, and `node.sockets.droppedChannelFrames` for a test or a benchmark
  that cannot scrape. Node-wide and cumulative, because a socket past `maxDroppedFrames` is closed
  and removed — a per-socket count leaves exactly when loss is worst. Distinct from
  `SyncSocket.droppedFrames`, which counts every kind of frame one connection lost and dies with it.
  `records` frames carry a per-node `seq`/`epoch`, which is what lets them be repaired; `events`
  carry no records cursor. Application events always carry `eventPosition` metadata, including for
  legacy subscribers; only the join comparison is opt-in. It invalidates page state on a later join,
  but never replays lost events or repairs a dropped live frame immediately.
  **Anything that must arrive belongs on a live query or a `records` channel.**
- **Bun's native WS pub/sub is not used.** `subscribeTopic` does not call `ws.subscribe` and the
  websocket config declares no `publishToSelf`; every channel message is one filtered `send` per
  socket through `SocketRegistry.deliver`, reading a per-topic index rather than walking the socket
  table. A native publish cannot be refused per socket, cannot report the frame it dropped and
  cannot mark a subscriber desynced — which is to say it cannot do any of the three things above.
  `WsLike.subscribe`/`unsubscribe` stay **declared and unused**: the interface is structural and a
  tracked app implements it, so deleting the members breaks that app's typecheck.
- **Inbound frames are ordered per subscription, never per socket.** A
  global per-socket lane puts every frame behind the slowest one, and the slowest one is a
  subscribe's snapshot read — the round trip every reconnecting client pays in a restart storm.
  `subscribe` is one lane per sid, or per topic name; `hello` and
  the server-authored kinds are unlaned. A lane exists only while work is queued on it, because a
  lane keyed by a client-chosen sid that outlived its work is an unbounded map one socket can grow.
- **A window's `qid` is `@ultimat3/query`'s `queryHash(name, input)` over the PARSED input,
  qualified by the tenant it is read for** (`windowId`; a re-seat derives the new tenant's id from
  the held one, `retenant`, never re-hashing the input as sent) — `<name>:<first 16 hex of SHA-256(canonicalJson(input))>`, 64 bits
  `As of 2026-08` where it was a 32-bit FNV-1a. It is a *sharing* key: a hit is answered with the existing entry and the seated window, both holding the
  first subscriber's input and rows, and input is client-chosen, so a collision is one client served
  out of another's window. This package derives none of its own — `qidOf` was a second spelling of
  `queryHash` while `@ultimat3/query`'s `planResume` compares a cursor's `queryHash` against the
  query's, so the two had to be one function or every resume decision and every window lookup would
  be keyed differently the first time either moved. A rolling deploy across the *hash* change costs
  one bounded snapshot per subscription — a cursor minted under the old format names a ring entry
  the new node never held, so the resume falls back correctly rather than silently; the `qidOf`
  removal itself costs nothing, because every qid a node computes comes from a decoded frame and
  `JSON.parse` produces none of the values the two spellings disagreed about.
- **A topic guard that *fails* suspends the topic.** On the re-auth pass, only a denial
  (`X_TOPIC_FORBIDDEN`, or a policy denial) unsubscribes; anything else increments `hub.guardFailures`,
  logs `channel.guard_failed` and SUSPENDS the seat — kept, and sent nothing, until a pass
  succeeds; then the records it missed, or `replay-gap`. Every seat is suspended as the actor changes,
  unless `actorAuthority` tells the new one from the last by nothing. Two answers are denials before any rule runs: a `null` actor on a channel with a `row`
  loader, and a loader the tenant guard refused. `catch { unsubscribe }` reported a store that timed out as a
  revoked grant — every topic on every re-authenticated socket, silently, with the client never told
  to resubscribe. The initial `subscribe` is deliberately not split that way: there is no
  subscription to keep, so a guard that raises refuses that subscribe and the client hears about it.
- **An idle socket is swept, and the sweep is an APPLICATION budget, not Bun's.** Bun's own
  `idleTimeout` is renewed by its ping/pong, so a client whose frame loop is wedged answers pings
  and keeps its grant, its live subscriptions and its topic membership indefinitely. `start()`
  arms one `.unref()`ed pass every `idleTimeoutMs / 4` (floored at a second, derived rather than
  configured) and evicts anything past the budget the same way a close does — through the node's
  `teardown`, never `SocketRegistry.remove`. `SocketRegistry.idle()` is a *query* for that reason:
  the socket table is three of the five things a socket holds, and the other two are its live
  subscriptions and its presence membership on the shared set. `sweepIdle` — which closed and
  removed here, and had no caller at all — is gone. The budget is measured on `Clock.monotonic()`,
  so `SyncSocket.lastSeenMonotonicMs` is a duration's start and not an instant: an NTP step forward
  would otherwise evict every socket that is talking, and a step backward would spare every socket
  that is dead. `openedAt` stays on the wall clock — it is a value a human reads.
- **A `sync` node shuts down in two phases.** The `accept` phase calls `stopAccepting()`: `/readyz`
  answers 503 and a late upgrade is shed with `retry-after-ms`, while **every socket the node holds
  keeps its patch stream**. The `close` phase is `drain()` then `stop()`. Registered with no phase it
  all landed in `close`, and until that ran the node went on upgrading new websockets onto a process
  that was going away. Both hooks are unregistered by the listener's `stop()`.
- **`drain()` resolves once the presence leaves have LANDED**, not once they have been started —
  in bounded chunks of sockets, so a node holding tens of thousands does not open a write per topic
  per socket in one go. Started and not waited for, the process could exit with them still on the
  wire, and every other node would render every drained member for a full TTL: the rolling-restart
  double vision the leave exists to prevent.
- **A full presence frame is capped** at `maxMembers` (256) and carries `total`, so a 5,000-person
  room renders "and 4,744 others" instead of shipping 5,000 members to every joiner. The set itself
  is never capped — the sweep differences it — and one node per topic runs that sweep, elected
  through the shared store, rather than every node re-reading every room it has ever seen; the
  leader's lease carries its roster, so a takeover announces a dead leader's members. The sweep goes by
  what the shared store holds, a seat on its way in or out included; `roster()` leaves those of its own
  node out. A sweep on another node that reads in the moment a member is taken out and put back can say
  that they left after they came: each page is sent the roster anew, capped as above, with its next beat.
- **No presence frame outgrows `FRAME_LIMITS.members` (4,096)**, the most a client reads before it
  refuses the frame whole: `maxMembers` is clamped to it (`total` still names the room), and a
  sweep that finds more expired members than that announces them in several `leave` frames.
- **Deliveries are serialized per query id, not per node.** A change is fanned out inside that
  query's own FIFO lane, so two changes off the bus cannot interleave: the window one of them
  writes is the window every subscriber's gate reads, and patch frames leave in lsn order. Every
  lane is entered before any is awaited, so one slow policy pass never sets the node's pace, and
  across query ids there is no ordering and none is wanted — a qid pins both the query and its
  input. A lane that fails costs one query id: a window it left stale is read again soon, and one whose rows
  stand sends them to the pages marked for it, with no read (`live-retry.ts`). Every
  other query id still sees the change, and the failure still reaches the caller.
- **A cold subscribe reads once per query id.** Subscribers arriving during a read join it and each
  runs its own policy pass over the result. A read that resolves behind a change already fanned out
  is discarded rather than written back: the window only ever moves forwards. Two reads are ordered
  by a monotonic **read generation** and never by lsn — a definition with no lsn provider answers
  `''` for every read, and `'' >= ''` let the older of two concurrent reads land on top of the
  newer one's gap repair, with `stale` already cleared and therefore nothing left to re-read.
- **A denial drops a row, and so does a rule that throws on it** (`As of 2026-12`). A policy answer
  (`X_FORBIDDEN`, `X_UNAUTHENTICATED`) is a decision and costs the row, counted as `rowsDenied`. A row
  the declared rule throws an error about (`isAboutRow` in `@ultimat3/policy`) was not admitted: it
  costs that row alone, on every surface, counted the same and reported per query, rule and code or
  class (`query.policy.rule_threw`). What is no row's — a scope function that throws, any other
  error out of a rule, a rule that threw on more rows than it let through, a `visible` of a definition
  written by hand, an `authorize` whose lookup timed out — is counted as `gateFailures` and reported through `onGateFailed`, never as a
  denial: it raises out of `subscribe`, desyncs exactly the one subscriber it happened to during a
  delivery, and leaves a subscription standing at `reauthorize`, paused until the question is answered.
  Reading a timeout as "you may no longer see this" is an outage published as a permission change.
- **A change says that a window moved; the read says what is in it** (`As of 2026-12`). The change
  carries the row as it is stored, and `sql` may leave a column out, mask, shorten or compute it, on
  every row or on some, and nothing in a `LiveQuery` tells, nor that a row which leaves changes none of
  those that stay. So `matcherFor(live)` answers `reread` for any move (`matcher-bridge.ts`). The window is read in its
  lane (`live-reread.ts`) and what moved between the two reads goes out as patches
  (`window-diff.ts`): deletes, then inserts and updates by ascending index, a moved row as one delete
  and one insert, and so is one that lost a column, since no update says that. A page drops such a column
  as soon as none of its live queries shows it (`live-rows.ts`). Rows are told apart by record key. A read may be ahead of the change that asked for it: the window takes the position
  the read claims, a change the feed still brings from before it is not read for again
  (`coveredByRead`), and a keyed one sends the `id` of its row, so the page that made the write
  settles it. A node starts `REREAD_WIDTH` (8) reads at a time: one that takes over a second gives its place
  back and runs on, so more may be out. A page that opens a window whose read stands in that line takes it
  out: it begins in its query's own place, and a window whose pages are gone when its turn comes is not
  read. A query has `QUERY_READ_WIDTH` (4) out, slow ones included. A read
  given up at its deadline is cancelled (`SnapshotArgs.signal`) and keeps its place until it is over, but
  for two of them; one that never ends is counted for a minute (`read-places.ts`). Each node reads its own windows. Everyone gets a snapshot only from a truncate, an oversized change, a stale window, or more patches
  than a frame holds. A projection handed to `matcherFor` is the caller's word that its read returns
  those columns as they are stored, in every row; `query({ live: true })` hands none
  (`live-read-truth.test.ts`, `live-reread.test.ts`, `window-diff.test.ts`). A matcher of your own over a
  window that can hold two rows of one `id` gives `key` or `index` on a delete; without either, the row of
  the change leaves where the window holds it, else the first one of that `id`.
- **A window has one version, and a page holds it or is behind** (`window-version.ts`, `As of 2026-12`).
  A change position cannot name what a window shows: a read returns what is committed, and the change
  that tells of it may be on its way. So whatever read replaces the rows (a change, a page that opens,
  a repair) sends the pages that are open what moved, a page seated while they moved is sent the window
  at once, and the `lsn` of a frame and a cursor carries the version: `<position>~<node>.<version>`,
  a time, never a count of what moved. A row that another one passed is told to a page only where its
  place among the page's own rows changed (`forReader`). One
  that comes back is level with what was retained for it (`WindowState.retained`), not with the window: a
  read moves the rows before its patches are kept, so every move is retained or floors the ring
  (`live-resume-moment.test.ts`). It
  is opaque to the client. A cursor of another node names no version here and is answered with the
  window this node holds, if that is at the cursor's position or past it (`reaches`), else with a read. A definition whose matcher patches from the change (`matcher.byRead` unset)
  keeps bare positions.
- **A read may claim only what it holds** (`commit-door.ts`). The feed tells of a commit before other
  sessions see it, long before behind a synchronous standby. `deliver()` holds a change until
  `LiveQueryDefinition.commits` says a read begun now would hold its `txid`, in order, for at most
  `COMMIT_HOLD_MS` (1 s); past it the change goes on and its table's windows are read once more when the
  commit is seen. A change the node missed asks nothing: as it starts and after a gap in the bus it
  reads its windows again 1 s, 10 s and 65 s later (`MISSED_READS_MS`). A commit held for longer than that
  comes with the next change to its window, whenever that is. A node has two such questions out at most. `lastLsn` moves only as a change goes through. A `txid` of `''` is a write that is over.
- **What no change will bring is owed** (`live-retry.ts`): a stale window, a row rule that could not be
  asked on a delivery, a mark set as a page was seated. Paid after ~0.1 s, then backing off to about a second
  for as long as it fails, or to 2 ms for each window owed on the node where that is more
  (`CEILING_MS_PER_WINDOW`: 20 s for 10,000). The sweep is the net under it, not the repair. Whether a new actor may have the
  subscription is another question: it is asked once more at every pass of `reauthenticateIntervalMs`
  (30 s), and nothing is sent until it is answered.
- **A patch is authorized against the whole row or it is not authorized.** An update patch carries
  the changed columns only, so a rule reading a column the change did not touch would read
  `undefined` and answer as if the row had said so. A patch whose row the shared window does not
  hold is withheld — the window *is* the result set — and a subscriber holding that row gets the
  one `delete` that says so. It counts as neither a denial nor a gate failure: nothing decided.
- **A `delete` is withheld too, and `holds` is the whole decision** (`As of 2026-08`). It carries no
  row, so there is nothing to put in front of the rule — and it was forwarded unconditionally, so
  every subscriber learned the id and the instant of every *other* tenant's row as it was deleted,
  on a query whose `visible` rule had never let them see one. A subscriber that holds the row is
  told it is gone; one that does not gets nothing, counted as `rowsDenied`. The node keeps the names of
  all the rows a page was sent, also past the 512 its cursor has room for (`As of 2026-12`). A page
  that holds 512 rows or more of one live query is sent the window whole when it reconnects, instead of the
  changes alone: a cursor names 512 rows at most (`CURSOR_ID_LIMIT`). So is one that holds more than 512,
  when one of the first 512 leaves and none comes in its place.
- **`holds` is the node's word, not the client's: a live cursor is signed** (`As of 2026-11`,
  #1280). `holds` is read off `cursor.ids`, and on a resume the cursor is client data — a forged id
  was handed that row's `delete`, which says the row exists and when it went. Every cursor the node
  hands out carries `sig` (`cursor-sign.ts`, server-only): a keyed fingerprint, under the app's
  signing secret, of the window, the lsn, the ids and the subscriber's actor and tenant. It rides
  down in `snapshot.cursor.sig` and on each `patch.sig`; the client stores the last one and echoes
  it on `subscribe`, and never computes one. On a resume:

  | The cursor's `sig` | The resume | Counted as |
  |---|---|---|
  | this cursor's, for this subscriber | decided from the cursor, ids trusted — so a row really held and revoked while away is still withdrawn | — |
  | present, and not this cursor's — edited ids or lsn, another subscriber's, a rotated secret, a node with a different secret, or a value that is no sig at all (kept by the decoder as a marker, never read as absent) | a **cold start**: one snapshot, nothing replayed | `registry.cursorsRefused`, `onCursorRefused` (`sig: 'mismatched'`) |
  | absent — no `sig` key: a client built before 31.52.0, or one that stripped its own | a **cold start**, the same | `registry.cursorsRefused`, `onCursorRefused` (`sig: 'absent'`) |

  Anything but a matching `sig` cold-starts (32.0.0, #1280): `ResumeReason` `'signature-mismatch'`,
  and the event carries `reason` and `sig` but never the ids — they are the forgery. A different
  window (`qid`) or a stale window cold-starts before the signature check. A cursor reaching the
  check is verified before its lag is evaluated, so even an expired cursor can be counted.
  Check fleet signing-secret consistency before interpreting a sustained `'mismatched'` rate
  as tampering. Every `sync` node needs the same `ULTIMATE_CURSOR_SECRET`. A node with another
  secret refuses every cursor its peers signed. The ids
  are never intersected with what the policy admits now — that is the fix that loses the withdraw.
  A subscriber's own OLDER cursor still verifies: it is a position it really held. Signing costs
  one keyed fingerprint per subscriber per patch frame (≈ 11 µs, measured 2026-11-27); the id
  digest is cached per ids array, so an update re-signs only the lsn.
- **`postgresChangeFeed()` decodes `pgoutput` off a real slot** — its own Postgres v3 client
  (SCRAM-SHA-256, in-band TLS, CopyBoth), no driver dependency. It preflights `wal_level`, the
  publication, every entity's replica identity and the slot — in that order, because the identity
  check is worthless once the slot exists — creates the slot when there is none, and confirms the
  slot as it goes so the WAL does not grow without bound. **The publication is ensured, not merely
  checked** (`pg-publication.ts`): missing, it is created `FOR TABLE` every entity table; present,
  it gains the entity tables it lacks (`ALTER PUBLICATION … ADD TABLE`) and loses none. `FOR TABLE`
  because a table's owner may publish it without a superuser; a role that may not is refused with
  `X_REPLICATION_FAILED` and the statement to run as one that may. `memoryChangeFeed()` + `InProcessTransport` remain the
  defaults for `x dev` and every test. `START_REPLICATION` asks `messages 'true'`, which needs
  **Postgres ≥ 14**.
- **A replication stream that ends is restarted** (24.0.0). `ChangeFeed.start` takes
  `onEnd(reason)`, called when the pump dies on its own — the walsender ended the copy, a decode
  failed, the handler rejected — and never for a `stop()`. `changeFeedReplicator` answers it: `running`
  goes `false`, the feed is stopped, the advisory lock is released so a standby may take the slot,
  and the same process redials on `retryDelayMs(attempt)` (through `ReplicatorOptions.schedule`)
  until it holds the stream again or `stop()` is called. The restart resumes from the last lsn this
  process published, so one rejected `transport.publish` costs a redial and loses nothing.
  `stats()` carries `restarts` and `failure`; **`replicator.running` is what a readiness check
  reads**. Until 24.0.0 the death was recorded in `stats().failure`, which nothing read.
- **A row crosses the bus as the row it was** (`replicator-row.ts`, 24.0.0). The bus carries text;
  `parseEnvelope` revives each value through the column its entity declared (`entityForTable` +
  `$parse`) — a `timestamp()` is a `Date` again, `bytes()` (sent as base64) a `Uint8Array` — and
  decides by that declaration, never by what a value looks like. A table with no entity on the
  node, and a value its column refuses, cross as they arrived. Until 24.0.0 a `Date` reached the
  matcher as an ISO string and every window ordered by a timestamp mis-sorted on any deployment
  with a bus.
- **`ChangeEvent.omitted` names what an update could not carry** (24.0.0). Postgres logs no bytes
  for an out-of-line (TOAST) value an `UPDATE` did not touch. Under `REPLICA IDENTITY FULL` the
  value is copied from the old tuple and `after` is whole; under any other identity `after` lacks
  the property and `omitted` lists it (entity property names), so a consumer re-reads the row
  rather than adopting a partial one.
- **`selectChangeFeed(env, { entities })` decides which feed a boot installs** — same law
  `selectMailDriver` follows: an unset variable means the embedded default. It returns `{ feed,
  mode, detail, slot, lock }`: `mode` is `'embedded' | 'external'`, `detail` is the env key that
  selected it and never a credential, and `lock` is the `AdvisoryLock` for that feed — built here
  rather than by the caller, because constructing one needs the URL and the URL carries a password.
  Neither `DATABASE_URL` nor `REPLICATION_URL` set → `memoryChangeFeed()`,
  `mode: 'embedded'`. `REPLICATION_URL` wins when both are set, but naming a different host, port or
  database than `DATABASE_URL` is refused at boot with `X_CONFIG_INVALID` — a feed streaming the
  wrong database's WAL would be silently wrong forever. `REPLICATION_SLOT` (default `x_replicator`)
  and `REPLICATION_PUBLICATION` (default `x_changes`) name the slot and publication, both checked
  against `[a-z_][a-z0-9_]*` before they reach a replication command.
- **TLS follows libpq's `sslmode`** (`pg-tls.ts`, 22.1.0): `disable`; `allow`, `prefer` (the
  default) and `require` encrypt and verify **nothing**; `verify-ca` checks the chain;
  `verify-full` the chain and the host name. `sslrootcert=<path>` is the only trust anchor when
  set (and turns `require` into `verify-ca`, as libpq does); `sslrootcert=system` means the runtime
  store and `verify-full`. With neither, the runtime store is used — it honours
  `NODE_EXTRA_CA_CERTS`; libpq's `~/.postgresql/root.crt` is never read. `allow` is served as
  `prefer` (TLS offered first), never cleartext first. The runtime never rejects on its own
  (`rejectUnauthorized: false`); the handshake's report is judged per mode, and a failure is
  `X_REPLICATION_TLS` naming the check. Until 22.1.0 `prefer` verified — every private-CA server
  (CNPG) failed as a refused write — and the raw socket kept feeding ciphertext to the reader
  after the upgrade, so a trusted CA still hung the stream.
- **A password the network could use is sent only when the mode allows it** (24.0.0): a
  cleartext or md5 request is answered under `require`, `verify-ca`, `verify-full` (the session is
  guaranteed encrypted) or `disable` (the operator said it is not), and refused with
  `X_REPLICATION_FAILED` under `prefer` — the default — and `allow`, where a stripped upgrade falls
  back to cleartext without a word. SCRAM is answered under every mode. `require` encrypts to
  whoever answered and verifies no certificate: it protects the password from a passive listener
  only. An attacker on the path needs `verify-ca` or `verify-full` to be stopped; `require`
  answers a cleartext or md5 request for libpq parity, not because it is safe against one.
- **`REPLICATION` is a cluster-wide grant.** A `replication=database` session may also run
  `BASE_BACKUP` and `START_REPLICATION PHYSICAL` with no database check, so on a shared Postgres
  cluster the role could copy every database, `pg_authid` included, drop other slots and exhaust
  the walsenders. Run the replicator against a cluster dedicated to the app, or give it its own role
  through `REPLICATION_URL` with `pg_hba.conf`'s `replication` lines restricted to it — never grant
  `REPLICATION` to an app role on a shared cluster. Every fix line that hands the grant over says
  so (`REPLICATION_GRANT_WARNING`, `pg-wire.ts`) and links
  [`docs/ops/01-kubernetes.md`](../../docs/ops/01-kubernetes.md#replication-is-a-cluster-wide-grant).
- **A lock that is lost ends the stream** (24.0.0). The lock is a session, and a session can die
  while the replication stream stays up — Postgres then grants the lock to the next process that
  asks, and a holder that kept streaming would be one of two replicators. `AdvisoryLock.onLost(
  listener)` (required) reports it: `postgresAdvisoryLock()` watches its idle session through
  `PgConnection.watchIdle` (EOF, a read error or a server `FATAL`; no polling), and
  `changeFeedReplicator` answers exactly as it does a dead stream — `running` false, feed stopped,
  back into the takeover loop to compete for the lock again.
- **A recovery asks nothing, and a stop waits a bounded time** (24.0.0). A dead stream or a lost
  lock calls `ChangeFeed.abandon()` and then `AdvisoryLock.abandon()` (both required, both
  synchronous): the sockets are closed outright with no goodbye written, the feed first so it is
  silent before the lock is given up. `stop()` asks politely and gives each goodbye
  `STOP_DEADLINE_MS` (5 s) before abandoning it. The restart delay resets only once a change has
  been published, so a change the bus refuses every time backs off to `max` instead of
  redialling at the base; `stats().failure` names its entity and lsn, and `running` stays `false`
  until it goes out.
- **`postgresAdvisoryLock()` is the production `AdvisoryLock`** — `SELECT
  pg_try_advisory_lock(hashtext('x:replicator:<slot>'))` on its own session. Session-scoped, so a
  crashed replicator releases it automatically: no lease renewal, no fencing token, no split brain.
  `memoryAdvisoryLock()` remains the single-process default for `x dev` and tests.
- **`selectTransport(env)` decides the default transport a boot fans out on** — since 31.0.0 the
  ENVIRONMENT decides it: `NATS_URL` set (not blank) → a `NatsTransport` on the KV bucket
  `NATS_KV_BUCKET` names (default `x_presence`), validated here rather than on first connect; unset → `InProcessTransport`,
  `mode: 'embedded'`. Any other bus is `transport` in `apps/<app>/runtime.ts`, which the boot takes
  instead. `app.config.ts`'s `realtime.transport`/`urlEnv` (22.0.0–30.x) are gone. It returns
  `{ transport, mode, detail, bucket, presenceTtlMs, connect }`.
  `presenceTtlMs` supplies the registry TTL and a creation floor for a new presence bucket. Each
  NATS presence write or live refresh is held to the stream's current `max_age` before it goes out. An
  oversized TTL is refused with `X_TRANSPORT_PROTOCOL`; no existing stream is resized.
  The stream is asked once a second, not once a write (since 33.6: at 1,000 writes a second that halved
  what nats-server spent on them), so a lowered `max_age` is obeyed within a second of the edit. A
  raised one counts at once: no write is refused without asking again. A read of a channel position still
  asks each time.
  The in-process bus keeps a key for as long as it is told, so it takes what NATS refuses. By the same
  rule it says so, once: `fake.realtime.ttl` in the log in development, a `test warning:` line under
  `bun test`. The limit there is that of a bucket this boot would make, `presenceTtlMs` and at least 60 s;
  `new InProcessTransport({ presenceTtlMs })` for one you build yourself.
  Pause and drain every writer before changing stream age, then resume writers a second after the edit.
  Metadata checks and publishes are not atomic, so concurrent age edits are unsupported.
  Channel positions use `NATS_RETAINED_KV_BUCKET` (direct option `retainedBucket`), defaulting to
  `<NATS_KV_BUCKET>_retained`. Every role reading or advancing positions must agree on the same
  effective bucket. Use a distinct override if the default belongs to another app.
  Retained streams require `retention: limits` and no finite stream-wide cap unless `discard: new`.
  Reads revalidate this configuration. Upgrade and drain all `sync` nodes before upgrading
  position readers or writers: old sync nodes can confirm stale presence-only tokens despite
  the subject bridge. Keep `NATS_LEGACY_SUBJECTS` on until all position readers and writers
  use the retained bucket. On upgraded sync nodes, equal tokens compare as `unknown` while
  the bridge is on; captures made while it is on remain `unknown` after it is disabled.
  A fresh page read after cutover supplies a comparable token. Do not roll sync back while
  retained-only writers remain active. Full cutover: [Realtime](../../wiki/Realtime.md#two-apps-on-one-nats-account).
  Selection is pure; `connect()` is the dial. **What the process does with the bus decides whether
  that dial is waited for** — `selectTransport(env, { use })`, `BusUse`:
  `'sockets'` (a `sync` node; the default) awaits it and the presence bucket, retried on backoff for
  `connectWithinMs` (default `BUS_CONNECT_WAIT_MS`, 15 s) and then `X_TRANSPORT_UNAVAILABLE`;
  `'feed'` (the replicator) awaits it and asks JetStream for nothing; `'publish'` (`web`, `worker`,
  `scheduler`) starts it in the background and resolves at once. `selection.state()` answers
  `'up' | 'connecting'`.
- **Every subject and presence key on NATS names its app** (`bus-subject.ts`): `NatsTransport`
  publishes `x.app.<app>.<subject>` and hands a handler back `<subject>`; a presence key is
  `<app>.<room>.<member>`. `<app>` is `NatsTransportOptions.app` / `selectTransport(env, { app })`,
  else the installed service name, fixed at first use, each byte outside `[A-Za-z0-9_-]` escaped as
  `=XX` so distinct names stay distinct (`busNamespace`). `legacySubjects` (default on, and
  on until `NATS_LEGACY_SUBJECTS=0` turns it off, `legacySubjectsFromEnv`; only a major can change
  the default) bridges a rolling deploy: each
  publish also goes out bare, marked with the app twice — the `X-Ultimate-App` header and an
  `x-ultimate-app` key in its JSON payload (`bus-subject.ts`), so a client that drops headers
  delivers no duplicate; a payload that is neither JSON object nor array is not bridged — and each
  subscription also hears the bare subject and keeps only an unmarked message outside `x.app.`
  (`bus-subject.ts`). A bare copy the server refuses is reported (`onError`), never a rejected
  publish: the scoped copy already went out. While the bridge is on, the boot warns once
  (`ultimate bus bridges legacy subjects`). Table and rollout:
  [`wiki/Realtime.md`](../../wiki/Realtime.md#two-apps-on-one-nats-account).
- **Isolation: the namespace prevents accidental crosstalk only — it is not an authorization
  boundary.** Any client holding the account's credentials may publish or subscribe to
  `x.app.<other-app>.>` and read or write another app's presence keys. Against such a client, give
  each app its own NATS account, or per-app subject permissions over a bucket per app
  (`NATS_KV_BUCKET`; the shared default holds every app's keys): `publish` and `subscribe` allowed
  on `x.app.<app>.>` only, plus that bucket's own subjects and JetStream calls (wiki). And while the
  legacy bridge is on, the bare subjects cross apps sharing an account by design.
- **A reader that dies on a byte it cannot frame reconnects at once** (`nats-reader-watch.ts`):
  nats@2.29.3 ends its reader loop on a parser throw and leaves the socket open until the ping
  gives up on it; the watch wraps the parser per dial and calls `reconnect()`.
- **`NatsTransport` has two ways to open.** `connect({ withinMs, fix })` is for a node that cannot
  work without the bus. `connectInBackground()` is for a process that only publishes: retried on the
  transport's own backoff until it lands or `close()` runs, announced through `onReconnect`, and
  until then every `publish`/`subscribe` rejects at once with `X_TRANSPORT_UNAVAILABLE` — never
  parked, never queued. A publish made while the client is **reconnecting** is refused too: the
  `nats` client would buffer it without bound and replay it late. `presenceBucket: 'first-use'`
  asserts the presence bucket on first access instead of at the dial. Position storage is always
  asserted on first access, so a pure fanout publisher needs no JetStream. The first dial is ONE attempt of the library's — `waitOnFirstConnect` is not set,
  because under it nats@2.29.3 retries a failed first dial forever and the promise never settles.
  `scheduler` (a `Scheduler`, default `timeoutScheduler`) arms the re-dial loop's backoff wait: a
  test hands a manual one and fires each wait itself, so no test of the loop sleeps. The drop
  summary's window is armed on it too.
- **`close()` leaves nothing open behind it.** A dial asserting the bucket has its client closed
  at once — no bucket is created past the close — and is waited for, bounded by
  `STOP_DEADLINE_MS` (5 s). A dial still connecting is not waited for: it has no client yet and may
  hold the whole connect budget against a black-holed bus, so it closes its own client the moment
  it lands, before any request. Nothing reported after the close is logged or arms a timer.
- **`NatsTransport` runs on the official `nats` client** — `nats@2.29.3`, pinned exact, admitted at
  this transport seam and nowhere else
  ([`docs/idea/18-build-vs-wrap.md`](../../docs/idea/18-build-vs-wrap.md)). The package reaches it
  through one port, `NatsClient`, and exactly one file imports the library to implement it, so a
  test injects a client rather than a socket. Fanout is core NATS. `shared` routes positions and
  presence to separate JetStream KV buckets. One key per presence member expires on the **server** so a node
  that dies needs nobody to notice — that bucket and its direct reads stay the framework's, because
  the library's own KV abstraction expresses neither a per-message TTL nor a batch direct get.
  Reconnect and re-subscription are the library's: a lost connection is re-established underneath
  the caller, which is what makes `sync` stateless, and the jitter that spreads a restart herd is
  handed to it as its reconnect delay rather than re-implemented above it. The one loss the
  library does not recover is its own end: once its reconnect budget is spent it closes the
  client for good and says so through the port's `onClosed`. `NatsTransport` then re-dials in the
  background on the same backoff, one attempt at a time, until a client is up or `close()` runs;
  callers meanwhile get `X_TRANSPORT_UNAVAILABLE` at once. Every live subscription is bound again
  on the new client and the recovery is announced through `onReconnect`. Before 2026-10 the dead
  client was handed out until the process was restarted.
  `transport.onReconnect(listener)` — a required member of `Transport` since 24.0.0 — announces
  each recovery and returns the unsubscribe: fanout is at-most-once, so whatever was published
  during the drop never arrived. `InProcessTransport` has no connection to lose and never calls it. The bucket needs
  nats-server ≥ 2.11 (batch direct get, per-message TTL); an older one is `X_TRANSPORT_PROTOCOL` on
  the first dial, never a retry loop, because no amount of reconnecting makes a server newer.
- **A NATS connection is named `ultimate/<app>/<role>/<host>/<pid>`** (`natsConnectionName()`, read at
  each dial): the app is the installed service name (`serviceResource()`), the role `ROLE` (`web`
  unset), the host the pod's. It is what `nats server report connections` and a server's "Slow
  Consumer" line print; `new NatsTransport({ name })` overrides it. Until 2026-12 every connection
  of every app was `ultimate`.
- **A drop is a `warn`; repeats are one summary a minute; `error` is the budget spent.** A drop
  the library is still reconnecting from writes `nats transport error` at `warn` once, then
  nothing per drop: `nats transport outages` `{ outages, windowMs, longestMs, eventLoopLagMs }`
  once per `OUTAGE_SUMMARY_WINDOW_MS` (60 s) while drops keep coming. Only an outage that outlived
  the library's reconnect budget — the client given up on, the transport's own re-dials — is said
  at `outageLevel` (`error` on `sync` and the replicator). A drop while the event loop's p99 lag
  over the last 10 s (`loopLagWindow`: `@ultimat3/core`'s `process.event_loop_lag` events, heard
  while the transport is open; a stall still in progress counts, so it can fire with a p99 of 0
  when the socket callback beats an overdue sample) is over `DROP_LAG_WARN_MS` (1 s) also writes
  `nats transport dropped under event-loop lag` `{ eventLoopLagMs, thresholdMs }`. A correlation,
  not proof: a network drop during a stall writes it too. The server's `Slow Consumer` line for
  the connection confirms the loop stopped reading its socket — the app's stall, not the bus's.
  The port's `onDisconnect` carries the drop apart from `onError`.
- **The lsn is `<commit position><row position in the transaction>`, 24 hex characters.** Neither
  half works alone: every row of one transaction shares a commit lsn, and logical decoding emits
  *transactions* in commit order, so per-record WAL positions are not monotonic across them. The
  pair sorts in delivery order and is byte-identical on replay, which is what turns at-least-once
  redelivery into a drop instead of a duplicate.
- **A channel with params needs `REPLICA IDENTITY FULL` on its `records` tables** (24.0.0). It
  holds no window: a DELETE is routed to the topic the OLD row's params name, and under the default
  identity that image is the key alone — no topic, no `remove`, and members keep the deleted
  record. Preflight asks the catalog about exactly those tables (`paramsChannelTables()`, or
  `PostgresChangeFeedOptions.fullIdentityTables`) and logs `replication.channel_identity_partial`
  with the fix `x db gen "replica identity full"`: `x db gen` grants FULL to those tables beside
  the live queries' `subscribes:` ones, so an app that declares a params channel owes one migration.
- **For a live query, a keyed table does not need `REPLICA IDENTITY FULL`; a table with NO identity is warned**
  (`As of 2026-09-23`). Under DEFAULT an update carries no old tuple and a delete only the key, and
  neither decides a live query: the shared window holds the whole row, so a row leaving the result
  set is decided from the window and a delete by `holds(id)` — proved on real WAL by
  `pg-identity-window.live.test.ts` (out of the filter, into it, delete, a row never held).
  `preflight`'s fourth question, **before** `pg_create_logical_replication_slot`, names only the
  entity tables with no identity (`NOTHING`, or `DEFAULT` with no primary key), whose `UPDATE` and
  `DELETE` Postgres refuses once published: a **coded warning**, `X_LIVE_REPLICA_IDENTITY`, fix
  `ALTER TABLE <t> REPLICA IDENTITY FULL;` per table — not a throw. Until 22.1.0 it named every
  table not on FULL, on every boot. `ReplicationStreamStats.partialBefore` still counts changes off
  a non-FULL relation — a volume figure, not a correctness one.
- The record store is **per page**, in memory, and it is not a query cache: it answers "what is
  record X now", never "have I run this query before". Nothing evicts by time; size is bounded —
  a record lives while a reader, a joined channel or a pending write holds it, and an unheld row
  (an HTTP answer's before its reader holds it, a channel's) is also bounded by the per-type cap
  (`maxRowsPerType` / `maxRowsByType`, least recently written first). An eviction is a change like any other: the
  persister deletes the row from disk with it. Persisting it (IndexedDB) is plan 101 slice 12.

## Device sockets

`deviceSocket({ path, resolveToken, onFrame, onOpen?, onClose?, maxSocketsPerActor?, heartbeatMs?, allowedOrigins? })`
— a declared socket for a non-browser client, from `./server`. A factory over `route`: the value is
a websocket mount plus `request(ctx, deviceId, frame, { deadlineMs, socketId? })`, which reaches one connected
device from any process over the bus, scoped to `ctx.actor.orgId`, and `disconnect(ctx, deviceId,
reason)`, which closes one from any process. `deviceAgent({ url, token,
onRequest })` is the Bun client. Every rule (credential, caps, frame limit, beat, drain, codes):
[wiki/Realtime.md#device-sockets](../../wiki/Realtime.md#device-sockets).

| File | Job |
|---|---|
| `device-socket.ts` | the declaration, its screen, the registry, `request()` and `attach()` |
| `device-upgrade.ts` | the upgrade decision: origin, bearer token under a deadline, expiry, cap |
| `device-host.ts` | the sockets one node holds: frames, the lane, the sweep, the drain, a `disconnect()` |
| `device-hooks.ts` | `onOpen` / `onClose`, beside the socket path, one lane per socket |
| `device-ledger.ts` | the open sockets in the bus's shared set, so a dead node's still close |
| `device-bus.ts` | where a device is and how a request reaches it and comes back |
| `device-wire.ts` | both hops' frames, the frame limit and `DEVICE_WIRE_VERSION` — the node's `hello` carries it as `v`, and an agent older than the node — or meeting a hello with no `v`, never read as 1 — refuses with `X_DEVICE_WIRE_VERSION` (`DeviceWireVersionError`) rather than misread a frame |
| `device-agent.ts` | the device's half, on Bun |
| `device-errors.ts` | its refusals |
| `device-declarer.ts` | the file that called `deviceSocket()`, so `x dev` refuses another module taking a path |

## Errors

`X_TOPIC_FORBIDDEN` · `X_SUBSCRIPTION_LIMIT` · `X_SUBSCRIPTION_ID_TAKEN` ·
`X_PROTOCOL_VERSION` · `X_CURSOR_STALE` ·
`X_REBASE_CONFLICT` · `X_TRANSPORT_UNAVAILABLE` · `X_TRANSPORT_PROTOCOL` ·
`X_REPLICATION_FAILED` · `X_REPLICATION_PROTOCOL` · `X_REPLICATOR_SLOT_HELD` ·
`X_REALTIME_UNINSTALLED` · `X_SYNC_UNCONFIGURED` · `X_RECORD_REJECTED` ·
`X_LIVE_SERVER_RENDER` · `X_LIVE_QUERY_UNKNOWN` ·
`X_LIVE_REPLICA_IDENTITY` ·
`X_SOCKET_UNAUTHENTICATED` · `X_SOCKET_AUTH_UNAVAILABLE` ·
`X_DEVICE_OFFLINE` · `X_DEVICE_REQUEST_TIMEOUT` · `X_DEVICE_FRAME_TOO_LARGE` · `X_DEVICE_WIRE_VERSION` · `X_NOT_IMPLEMENTED` ·
`X_TIMEOUT`

`X_NOT_IMPLEMENTED` and `X_TIMEOUT` are **borrowed** from `@ultimat3/core`, which owns and titles
them — `REALTIME_BORROWED_ERROR_CODES`. Everything else on that list is realtime's own.

Topics deny by default: a topic no `channel()` declares is forbidden, and a `channel()` with no
`policy` is refused at declaration (`X_CHANNEL_DECLARATION_INVALID`) — a public channel writes
`policy: allow('public')`. An authz hole is not a config option someone forgot to set.

An upgrade `authenticate` refuses is `X_SOCKET_UNAUTHENTICATED` (401) and one it *could not decide*
is `X_SOCKET_AUTH_UNAVAILABLE` (503). Two codes, because the two have opposite instructions: the
first is the client's credential and pages nobody, the second is this node's dependency and pages
someone. Both are rendered as the error contract in the response body — there is no frame to carry
one, because the client never got a socket.

A `sid` belongs to the socket that chose it. A subscription is keyed by `(socket, sid)`, a drop
frame is scoped to the socket that sent it, and reusing a sid the same socket already holds is
`X_SUBSCRIPTION_ID_TAKEN` — one client can neither take over nor end another's live stream.

A `subscribe` frame naming a query this node never registered is `X_LIVE_QUERY_UNKNOWN`, not
`X_PROTOCOL_VERSION`: the frame parsed and the version matched, so "rebuild and redeploy the
client" is the one instruction that cannot help — a rebuilt client spells the name the same way.
The fix is `x queries list --json`, and the name the client sent is echoed back while the registry
never is.

A throw with no code — a live query's `TypeError`, a driver's error — is `X_INTERNAL` on the ack,
as `@ultimat3/http` labels it, never `X_PROTOCOL_VERSION`. Its cause is withheld from the socket as
HTTP withholds an unclassified 5xx's (a DSN, a row, a path); the node's error report holds the text.
`As of 2026-11`.

`As of 2026-07`: tiers 1–2 target v1, tier 3 targets v2.

### Error classes

Every error class `src/index.ts` exports, for `instanceof` inside one process. Across a wire or
a job boundary the class is gone and the `code` is what survives — match on that.

| Class | Code | Declared in |
|---|---|---|
| `OfflineQueueAbandonedError` (extends `RealtimeError`) | `X_OFFLINE_QUEUE_ABANDONED` | `src/page-errors.ts` |
| `RealtimeError` | any `RealtimeErrorCode`; the base of every other class here, thrown directly for a code none of them covers | `src/realtime-error.ts` |
| `ReplicatorSlotHeldError` (extends `RealtimeError`) | `X_REPLICATOR_SLOT_HELD` | `src/replication-errors.ts` |
| `SubscriptionLimitError` (extends `RealtimeError`) | `X_SUBSCRIPTION_LIMIT` | `src/errors.ts` |
| `TopicForbiddenError` (extends `RealtimeError`) | `X_TOPIC_FORBIDDEN` | `src/page-errors.ts` |
| `TransportUnavailableError` (extends `RealtimeError`) | `X_TRANSPORT_UNAVAILABLE` | `src/errors.ts` |
