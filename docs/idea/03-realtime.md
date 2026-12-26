# Realtime

Three tiers, one ladder. Same mutator shape at every rung — climbing is a **declaration** change, never a rewrite.

**A tier is not a config value.** It is what the app declares: a `channel()` topic is tier 1, a `live: true` query is tier 2, and `persist: true` on the **entity** is tier 3 (21.0.0). `realtime.tier` was an `app.config.ts` key that accepted `1 | 2 | 3`, was read by nothing, and was deleted in 10.0.0 — the one config edit that major asks for ([`wiki/Upgrading.md`](../../wiki/Upgrading.md)). What remains in config is `realtime.enabled`, `realtime.transport` and `realtime.urlEnv`.

## The ladder

| Tier | Name | You write | Server owns | Client owns | Cost |
|---|---|---|---|---|---|
| 1 | **Channels** | `const org = channel('org', { params: ['orgId'], policy, events: true })`, then `publishChannelEvent(org, { orgId }, evt)` from a job or an action (`hub.publishEvent` on the node) — never a string topic (`X_CHANNEL_LITERAL`) | truth + fanout | subscription | ~0 — pubsub over WS |
| 2 | **Live queries** | `query({ live: true, sql })` | truth + change detection | a reactive result set | one replication slot, a matcher, and a read per window a change moves |
| 3 | **Local-first** | the same `mutator` + `entity(name, { persist: true })` | truth + rebase | a durable local store, offline writes | IndexedDB, keyed by principal, + one outbox |

Tier 1 for presence, typing indicators, toasts, cursors. Tier 2 for "the list updates when someone else edits". Tier 3 for offline-capable apps (21.0.0).

**Tiers 1–2 became multi-tenant-safe in this branch, and were not before.** Until it, the socket upgrade hardcoded `actorId: null`, so there was no way to authenticate a WebSocket at all: every channel guard, live-query gate, presence entry and tenant cap ran correctly against an actor that was always anonymous. The idiomatic guard `actor?.orgId === segments[1]` therefore denied everyone, and the only way to ship was `hub.guard('org.>', () => true)` — which is what this repo's own benchmark server does. `syncNode({ authenticate })` closes it, and re-authorization on a timer closes the second half: a socket is no longer authorized forever once accepted.

Two things stay **open**, and they are one plan rather than two: JetStream-backed durable fanout, and an **entity**-keyed resume window that would revive the delta path across nodes. Both are a `ResumeSource` shape change fed from the change stream every node already subscribes to, so "later" means one piece of work, not two.

## Same mutator at every rung

The mutator from [`02-primitives.md`](./02-primitives.md) is unchanged across tiers:

```ts
// mutator (action + optimistic local twin)
export const likePost = mutator({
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
| 2 | applies to the in-memory live result immediately, reverted on server echo | runs, DB change flows back through the live query |
| 3 | applies to the durable local store, queued while offline | runs on reconnect, result rebases the local log per `conflict` |

Because `local` is a pure function of `(tx, input)`, it is replayable — hence the rule: no I/O, no `Date.now()`, no `Math.random()` inside `local`.

## Tier 2 → tier 3 is a flag

The tier-2 query is the canonical one:

```ts
// query
export const liveFeed = query({
  input: t.object({ orgId: t.uuid }),
  policy: can('feed:read'),
  live: true,
  sql: ({ orgId }) => db.posts.where({ orgId }).orderBy('createdAt').limit(50),
});
```

Tier 3 adds one field, and it goes on the **entity**, not the query: `entity(name, { persist: true })`.
A record is private data by default, and disk is a decision per record type, not per read.
`As of 2026-09-22` (21.0.0) the store, the persister and the outbox are in the tree
and wired. The 20.x OPFS `createOpfsLocalStore` is deleted: the durable store is
**IndexedDB**, the portable browser store.

| Piece | Rule |
|---|---|
| keying | every entry by `[scope, type, key]`. Scope is `p:<principal>`, or `anon` for the anonymous visitor; an **unscoped** page (rendered for nobody) persists nothing |
| what persists | the types the server lists in a private document's `<meta name="ultimate-persist">`; the page cannot import the `entity()` declarations to ask |
| what is written | **synced** rows only, never an optimistic overlay: a write the server later refuses must not survive a reload as if it had landed. Debounced 250 ms, and flushed on `pagehide` and when the page goes hidden |
| restore | before the socket connects. A restored row is stale until confirmed, and the first server row for that key wins outright |
| the outbox | a write the network took nothing of is queued, its overlay kept, and `useMutation` resolves `undefined`. One queue, replayed **in order** over HTTP to `actionPath(name)` through `clientTransport`, each write with its original idempotency key: when the page socket (re)connects, on `online`, and on the service worker's `OUTBOX_DRAIN_MESSAGE` |
| a failed replay | a retryable failure stops the pass, so nothing behind it overtakes it. A refusal is final: kept for the UI, never resent, and its optimistic overlay is rolled back |
| a principal change | within one page (`rescope()`), wipes the previous scope's rows **and its queue**; writes still queued are **lost**, deliberately, because sending them as the next principal would be worse. A sign-out that **navigates** is covered at the next page's boot, which wipes every stored scope except the current principal's before restoring. Two principals in two tabs of one browser: the newer boot wipes the other's disk, and that tab keeps its records and queue in memory until its next write re-persists them |
| IndexedDB blocked | falls back to memory with one `X_LOCAL_STORE_UNAVAILABLE` warning. The page works, and remembers nothing across a reload |

No new mutators, no new authz, no new server code. That is the whole promise of the ladder: teams
adopt tier 2 in week one and can afford tier 3 in year two without a migration project.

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
| WAL decode | `replicator` (1 per DB) | ordered by LSN, at-least-once |
| fanout | NATS | subject = table + tenant (`x.change.<table>.<org>`, under the app's own prefix); no per-socket state on the bus |
| matcher | `sync` | a change to a table no open window reads costs one lookup |
| read | `sync` | one per window that moved, however many sockets show it, eight at once per node; none for a row that leaves a window that is not full (`As of 2026-12`) |
| socket | `sync` (stateless, no sticky sessions) | client re-subscribes anywhere; scales on connection count |
| authz | `policy` on the `query` | evaluated at subscribe **and** re-checked on row delivery — a row that fails the policy is dropped, never sent. True `As of 2026-08`, and newly so: the socket carries a real actor via `syncNode({ authenticate })`, and re-authorization runs on a timer, so a revoked role closes the socket instead of leaving it authorized for its lifetime |

Every frame carries an LSN. The client's last-seen LSN is what makes reconnect a delta instead of a refetch.

## The reconnect risk — called out explicitly

**Reconnect is the expensive part of any sync engine, and it is where naive designs fall over.** A deploy or a network blip drops N sockets at once; each client then asks "what changed since LSN X?" If the answer requires replaying arbitrary WAL history or re-running every query, a rolling restart becomes a self-inflicted thundering herd that outlasts the deploy.

Mitigation, in order:

| # | Mitigation | Detail |
|---|---|---|
| 1 | **Prototype before locking topology** | done `As of 2026-08`, on **one node over `InProcessTransport`**: 50k sockets, forced `sync` restart, all 50,000 reconnected, 49,981 of them had received a channel patch inside the window at p50 54.0s / p90 105.5s — reachability, not consistency — and 156,851 connect attempts shed before any query path. Delivery is a separate run: 10,000 clients, 1,666,882 patches, 0 observed sequence gaps (a lower bound — a hole is only visible between two frames one connection received) ([`14-roadmap.md`](./14-roadmap.md), [`scripts/bench/restart-bench.ts`](../../scripts/bench/restart-bench.ts)). A channel's recovery is bounded by the `AcceptBudget`, so the topology below is frozen on a measured number — a **per-node** one. No live query, no database and no NATS fanout was in the path, so neither the matcher nor DB load was measured |
| 2 | **Bounded per-query change buffer** | a ring of recent patches per query hash, held **per `sync` node** — not on the `replicator`, and it could not be: a patch is query-scoped, so producing one needs that query's compiled shape, matcher and current window, none of which the entity-scoped replicator has. Reconnect within the window on the **same** node is delta replay, zero DB work. Reconnect onto a node that never served that `qid` finds no ring and takes the snapshot path — a real gap, at a smaller price than it sounds: `fillWindow` joins every subscriber arriving during a read, so the cost is one **shared** read per (query, node), not one per client ([`change-buffer.ts`](../../packages/realtime/src/change-buffer.ts)) |
| 3 | **Snapshot fallback, not WAL replay** | outside the window the client gets a fresh snapshot at a current LSN. Cost is one bounded query, never history traversal |
| 4 | **Jittered reconnect-with-backoff, server-directed** | draining `sync` nodes send a `reconnect` frame with a per-client delay so clients redistribute instead of stampeding ([`11-topology.md`](./11-topology.md)) |
| 5 | **Per-tenant subscription caps** | a registered-query explosion is a load-shedding decision, made with a limit and a typed `X_SUBSCRIPTION_LIMIT` error, not by falling over. **Reachable, not yet wired** `As of 2026-08`: the per-tenant cap reads `socket.actor`, which was hardcoded `null` at upgrade until authentication landed, so it could not fire at all; the boot does not pass a tenant cap yet. The per-socket cap does apply ([`subscription-book.ts`](../../packages/realtime/src/subscription-book.ts)) |
| 6 | **Consider wrapping an existing protocol** | if the benchmark says our matcher is the bottleneck, adopting Zero's protocol beats inventing one ([`15-risks.md`](./15-risks.md)) |

## Why tier 2 covers ~90% of "realtime app"

What people mean by "make it realtime" is almost always: the list updates without a refresh, and my own click feels instant. Tier 2 delivers both — server-authoritative truth, optimistic local application, automatic reconnect — with **no client database, no schema versioning on the client, no conflict-resolution UX, and no offline-write semantics to design**.

Tier 3 buys exactly one additional property: **writes that survive being offline**. That property is worth real money for field apps, note-taking, and mobile-first tools — and it costs a durable local store, an outbox replayed in order, and a conflict story per mutator. Charging every app for it is how "realtime frameworks" become slow frameworks.

So: tiers 1–2 shipped first; tier 3 shipped in 21.0.0, opt-in per entity: no record of an entity without `persist: true` is written to disk. See [`14-roadmap.md`](./14-roadmap.md) for the sequencing and [`15-risks.md`](./15-risks.md) for why this is the single largest line item.

## Rules

- Truth is always the server. A client is never the merge authority.
- One authz system — the `query`'s `policy`, re-evaluated per delivered row.
- `sync` is stateless. Any state that must survive a restart lives in Postgres or NATS.
- A live query must be bounded: a `live: true` read whose `sql:` declares no `.limit()` is refused `X_QUERY_LIVE_UNBOUNDED` wherever its source is built (`packages/query/src/live-bounds.ts`, called by `read.ts`) — the subscribe, the route, and `x verify`'s `exercise` step, which reads every query once. Its order is deterministic by construction: the declared `orderBy` keys, then `id`.
- Presence and typing indicators are tier 1 forever — never model ephemeral state as rows.
