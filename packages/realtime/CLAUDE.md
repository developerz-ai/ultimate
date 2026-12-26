# @ultimat3/realtime — agent notes

Tier 3 package. Channels, live queries, local-first sync. One protocol for all three.
`†`: full text in [`docs/history/realtime-rules.md`](../../docs/history/realtime-rules.md).

## Boundary

| May import | Must not |
|---|---|
| `@ultimat3/core`, `@ultimat3/query`, `@ultimat3/entity` (`/record` only, server-side) | anything tier 4+ (`render`, `pwa`, `mcp`, `ui`, `cli`) |
| `@ultimat3/policy` **only via** `@ultimat3/query`'s `guardQuery` for a decision (`policyCapability` / `policyPermissions` are display reads) | a second authz path of any kind |
| — | `solid-js` (each island bundle installs its own signal factory: `installRealtime`) |
| `nats` (the one external dependency, pinned exact) — from `nats-lib-{client,transport}.ts` alone | `nats` anywhere else: other files use the port, `nats-client.ts` |

## Entries and bundling

- **Two entries; a name lives in exactly ONE.** `.` is the client half (`use-*`, `page-*`,
  `reactivity`, `record-*`, `client*`, `browser-socket`, `live-rows`, `apply-patches`,
  `offline-queue`, `sync-protocol`, `json`, `cursor`, `errors`, the client half of
  `thundering-herd`). `./server` (`server.ts`) is everything touching `nats`, Postgres, the sync node,
  the hub, the registry or the fanout (`nats` needs `stream/web`, no browser build links it).
  `packages/cli/src/realtime-browser-barrel.test.ts` bundles one hook's entry;
  `barrel-split.test.ts` refuses a name in both. `./boot`, `./boot-reader` (no outbox),
  `./sync-worker`: page and SharedWorker entries; `./adapter` the bus driver's port and
  its installer.
- **`error-titles.ts` holds the PAGE codes and titles** (every code a browser raises or receives on
  the wire), **`error-titles-server.ts` the server-only ones** (replication, topology, producer
  conflict — never on the wire); `errors.ts` composes `REALTIME_OWNED_ERROR_CODES` /
  `REALTIME_ERROR_TITLES` from both. `page-errors.ts` browser refusals, `realtime-error.ts` the
  base class (TDZ), `replication-errors.ts` Postgres; all re-exported from `./errors`. No hook or
  channel ref loads `errors.ts` (`page-errors-bundle.test.ts`). A new code: `bun run new-error-code …
  --browser | --server-only`, exactly one (`scripts/lib/error-code-realm.ts`).
- **`sideEffects` is `["./src/error-titles.ts", "./src/error-titles-server.ts"]`**; the server one is
  imported bare by `errors.ts` and `server.ts`, never a page module (`error-titles.test.ts`: no
  server title in an island chunk); never `false` or absent.
- **Every `@ultimat3/realtime/<subpath>` written in shipped source must be a key of `exports`**,
  comments included — `fix-specifier.test.ts`.
- A browser file imports core from `@ultimat3/core/page` (`packages/core/src/page-bundle.test.ts`).

## Numbers and ceilings

- **Every numeric option is refused when it is not FINITE** — `@ultimat3/core`'s `finiteOption()`.
  `bun run finite-bounds` cannot see an option with no `??` default: read the option interfaces. `SyncGrant.expiresAt` is app DATA, deliberately unscreened.
- **A ceiling is refused where the object is BUILT**, never in a per-connection callback:
  `socketCeilings()` (`sync-node-bounds.ts`) runs once in `syncNode`; `SyncSocket` keeps its own
  screen because it is exported. `AcceptBudget`, `SyncSocket` and `SocketRegistry` throw
  `X_INVARIANT` at construction on `NaN`/`±Infinity`.
- **A ceiling per resource, and the wire's are not options** (table in `README.md`): the accept
  budget bounds the rate, `maxConnections` the count, `socket.frameBudget` an open socket (checked
  at the top of `routeFrame` **before `touch()`**), and `FRAME_LIMITS` in `decode` everything a
  client sizes (narrowable, never widenable). `list()` takes a required `max`. `input` is walked
  ITERATIVELY.
- **A `SubscriptionLimitError` names the knob**: every throw site passes `knob` explicitly;
  `channel.test.ts` asserts the hub's two against the option names.
- **Retained memory is bounded by BYTES** (`RingChangeBuffer`: patch count bounds replay, bytes
  bound memory). `forget(qid)` runs when the last subscriber goes and from `#dropIfUnheld`.
- **The ring floor is one rule (`change-buffer.ts`, `Ring`)**: only a read that LANDED floors it
  (`fillWindow().landed`), a forced one exclusively; a position-less read is marked with the
  node's origin and answers that cursor alone below its first patch; a stale entry serves cold
  starts only.
- **Every question a hot path asks is indexed**: `SubscriptionBook` keeps `#bySocket`;
  `SocketRegistry` keeps `#byTopic`, changed only by `joinTopic`/`leaveTopic`.
- **A cap is a RESERVATION taken before the first await**: `SubscriptionBook.reserve(socket, sid)`
  decides the sid claim, `maxPerSocket`, `maxPerTenant` and `maxPerActor` in one synchronous step;
  `TopicBridges.reserve` (`channel-bridge.ts`) for a topic, `maxTopicsPerActor` counting DISTINCT ones. Released in a `finally`.
- **Readiness AND the connection cap are functions on `UpgradeDeps`**, re-asked after
  `authenticate` and right before `server.upgrade`: the recheck sheds with the same 503 +
  `retry-after-ms`, no second `tryAccept()`.

## Live queries

- Policy is evaluated **once per subscriber**, never once per query (`live-query.test.ts`,
  `live-definition.test.ts`); every policy call in `live-query.ts` takes a `Subscriber`.
- **An unregistered name is `X_LIVE_QUERY_UNKNOWN`** (`x queries list --json`); the registry is
  never enumerated over the wire.
- **One build per `(query, input)`**: `target.live()` returns the descriptor and runs the read
  (`LiveQuery.execute`), unmemoised.
- `liveQueryDefinition` caches per query id the compiled source, shape, matcher and shared window —
  never a decision: the shared half is `enforce: false`, `authorize` runs per socket.
- **The row policy sees the WHOLE row from the shared window.** A patch whose row the window does not
  hold is WITHHELD (not denied, not a failure). A delta resume onto an unread entry fills it first
  (`entry.lsn === ''`).
- **No row of a declared live query comes out of a change**: the window is read once that holds the
  commit, or at 1 s and again (`commit-door.ts`), what moved sent (`live-reread.ts`).
- **A window has one VERSION** (`window-version.ts`): `moveRows` alone writes `rows`, and whoever calls
  it tells every page or marks it. What no change will bring is owed (`live-retry.ts`).
- **A denial is a decision, as is a rule's error about a row; the rest fails** (`isPolicyDenial`): a denied
  re-check ends, a failed one keeps the subscription (`gateFailures`). †
- **One serial lane per query id (`WindowLock`) is the only thing that orders a fanout**; a lane at
  `maxLaneDepth` (1,024) sheds: window staled, `changesShed` counted. †
- **Two reads of one entry are ordered by a READ GENERATION**, never an lsn (`QueryEntry.lsn` may be
  `''`); the lsn guard is for a read that resolved behind a change already folded.
- **One in-flight read per entry**: cold subscribers join it. The share clears on settle and the
  lane applies the result in generation order.
- **The shared read carries a deadline** (`readDeadlineMs`, 30 s, no "off"; a re-read's is 10 s): joined
  callers get `X_TIMEOUT`. A query has 4 reads out at most (`read-places.ts`).
- The retained change window stores **pre-policy** patches; resume re-filters them per subscriber,
  outside the lane, against the live window.
- **`cursor.ids` needs the node's `sig`** (`cursor-sign.ts`, server-only): checked after window
  identity and staleness, before replay. Mismatch/none cold-starts (`cursorsRefused`).
- **`desynced` is a mark with a reader**: the next delivery, the drain, the retry or `repairMarked` (at
  once on a bus reconnect or a resync); `result.refill` is checked BEFORE it.
- **A change the window already holds is refused** (`change.lsn <= entry.lsn`, `staleChanges`).
  **A gap is detected** (`producer` + `seq`, `x.change.-tail`; `SeqGapDetector.#chain`, `replicator-{tail,handover}.ts`). †
- **`stop()` reads the walsender's goodbye before `Terminate`** (`pg-replication-goodbye.ts`). †
- **A bulk write stales only its entity's readers** (`onBulk`); a stale re-read re-snapshots all. †
- **`startLiveReplicator` SUBSCRIBES to `entity.row`/`entity.bulk`**, never a slot: `stop()`
  releases its own; two both hear a write (`live-replicator.test.ts`). Its handlers never throw.
- **A window is keyed by the PARSED input** (`LiveQueryDefinition.queryId`): a stripped junk key
  opens no window. An entry is built from what `prepare` returned (`PreparedWindow`), never a
  re-lookup. A cold window is staled only by a table it reads.
- **A WINDOW is per TENANT** (`windowId(queryHash, tenant)`, `live-tenant.ts`); the read runs as a
  service actor carrying ONLY that org, never the subscriber. †
- **A change's tenant is its entity's `$tenantColumn`, on every producer and in `normalize`** (`change-tenant.ts`, `replicator-tenant.test.ts`),
  never a property assumed to be `orgId`; a window's org is its TENANT alone, `null` untenanted —
  never the input's `orgId` (`query-window-tenant.test.ts`); a window lists its tenanted tables (`shape.tenantTables`)
  and `canAffect` refuses a tenant-less insert/update on one for an org-scoped window; a
  tenant-less DELETE (key-only image) passes, and `bridgeChange` keeps a delete only for an id
  the window holds (`live-tenant-column.test.ts`, `tenant-less-delete.test.ts`).
- **A `sid` is CLIENT data: a subscription is keyed by `(socket, sid)`** (`subscription-book.ts`);
  reusing one the same socket holds is `X_SUBSCRIPTION_ID_TAKEN`.
- **`rateLimit:` is spent once per NEW subscription** (`live-spend.ts`).
- Truth is the server. A client is never the merge authority.

## The node, the bus and presence

- `sync` is stateless: no sticky sessions, nothing on a socket survives a restart.
- **`selectTransport(env, { use })` is the one place env becomes the DEFAULT bus**: `NATS_URL` set
  is NATS, unset in-process (bucket and presence TTL come back); any other bus is `runtime.ts`'s
  `transport`, installed with `installChannelTransport` from `./adapter` — never a setter. `use`: `'sockets'`/`'feed'` await a 15 s dial, then
  `X_TRANSPORT_UNAVAILABLE`; `'publish'` dials in background. Never `waitOnFirstConnect`
  (retries forever). A publish with no live connection is refused.
- **`nats` is imported by `nats-lib-{client,transport}.ts` alone**; its reconnect re-subscribes. GIVEN UP
  (`onClosed`), `NatsTransport` re-dials on backoff and re-binds; the backoff wait is armed on
  its `scheduler` option, so a test fires it by hand (`ManualScheduler`) and never sleeps.
- **Nothing leaves `NatsTransport` uncoded** — `#translating` wraps `publish`/`subscribe` refusals
  as `X_TRANSPORT_UNAVAILABLE`. `#ensure` reuses a mid-reconnect client on purpose;
  `Transport.onReconnect(listener)` (required) announces each recovery.
- **A NATS subject names its app** (`bus-subject.ts`); a parse error reconnects (README).
- **A bucket name is checked before interpolation** (`assertBucket`, `X_TRANSPORT_PROTOCOL`); a
  presence key or member id is base64url-encoded (`encodeToken`).
- **A socket closed during its presence write takes the write back** (`joinPresence`, asked after the
  awaits; `sync-frames.test.ts`).
- **An upgrade from another origin is `403 X_SOCKET_ORIGIN_REFUSED`** before `authenticate`
  (`sync-origin.ts`); `allowedOrigins` is the WHOLE list. Detail: `docs/history/realtime-agent-notes.md`.
- **A socket the node evicts ITSELF goes through `evict(socket, code, reason)`** (the full
  `teardown`), never `sockets.remove`. **`drain()` waits for the presence leaves it started** —
  `evictInChunks` (`drain-evictions.ts`, `DRAIN_EVICT_CHUNK`, `allSettled`).
- **The idle sweep is armed by `start()`**, on `Clock.monotonic()`; `SocketRegistry.idle()` is a query.
- **`drain()` and `stop()` both call one idempotent `release()`**; `drain()` releases after the
  sockets are gone and before `hub.close()`.
- **Refusing and draining are two phases**: `stopAccepting()` is `accept`, `drain()` + `stop()`
  `close`; `listenSyncNode` unregisters both on `stop()`.
- **A hub that closed opens nothing**: `TopicBridges.open` closes a late subscription and RAISES
  `X_TRANSPORT_UNAVAILABLE`; `release` takes the reserved bridge, never a name alone.
- Presence lives in `transport.shared`; the sync node is `PresenceRegistry`'s only caller, and
  **one node per topic sweeps**. Detail: `docs/history/realtime-agent-notes.md`.
- **A socket's actor comes from `syncNode({ authenticate })` only**, run before
  `server.upgrade`. `null` or a thrown session refusal (`isSessionRefusal`) = 401
  `X_SOCKET_UNAUTHENTICATED`; any other throw = 503 `X_SOCKET_AUTH_UNAVAILABLE`. Absent = anonymous, and `start()` warns. The actor lives only in the
  `GrantBook`.
- **The grant is recorded BEFORE `server.upgrade`**; `onUngranted` is REQUIRED on `UpgradeDeps`. †
- **A grant expires; a socket does not**: expired grants are re-decided on an interval
  (`hub.onActorChange`, `registry.reauthorize`). No `refresh` = close `1008`; one that raises retries,
  except a session refusal, which closes `1008` like `null`. So does a re-decision silent for
  the deadline: some seats still stand on the old actor's answer.
- **Inbound frames run in a lane, never the socket**: `subscribe` is `sub:<sid>` or `topic:<name>`,
  everything else unlaned (`frame-lanes.ts`).
- **A dropped `records` frame is counted AND repaired**: per-node `seq`/`epoch` per channel; a refused
  frame marks the socket gapped, and the `drain` handler sends `replay-gap`
  (`channel_replay_gaps_total`). The client re-runs `catchUp`, holding frames meanwhile.
- **A channel is a DECLARATION, no primitive** (docs/history/primitive-factories.md):
  `channel(name, { params, policy, catchUp, records?, events? })`, deny by default; `policy`
  REQUIRED (`X_CHANNEL_DECLARATION_INVALID`; public: `allow('public')`). Presence: `events`.
- **A `$tenantColumn` param is the subscriber's org; elsewhere a tenanted row reaches only its
  tenant** (`channel-tenant.ts`); a channel listing no `records` only warns (33.x). †
- **A guard that FAILS on re-auth SUSPENDS the seat** (`guardFailures`): kept, silent until a pass.
  A `null` actor on a `row` channel and a tenancy refusal are DENIALS.
- **A seat is decided for the actor ON the socket when the guard resolves** (`#settle`); a denied
  re-ask on a suspended seat is refused and latched. The latch is capped at `maxTopicsPerSocket`.
- **A missed change reopens every records topic** (`ChannelHub.invalidate()`, beside both
  `registry.invalidate()` sites; `sync-bus-handlers.test.ts`).
- **A `recordPublisher` change (`source: 'publisher'`) feeds channels ONLY** — no commit position:
  never `registry.deliver`, its gap stales no window; a new publisher is no gap. One producer KIND
  per table per node (`ProducerKinds`, `X_REALTIME_PRODUCER_CONFLICT`); the x dev bridge skips a
  claimed table (`isPublishedTable`). `ChangeEvent.table` is the relation on every producer.
- **An error never renders a credential**: `parsePgUrl`/`parseNatsUrl` name the variable.
- **`deviceSocket()`**: `wiki/Realtime.md#device-sockets`.

## Replication

- Exactly one `replicator` per DB, by a session-level advisory lock. **`start()` and
  `PostgresAdvisoryLock.tryAcquire` are MEMOISED**; `stop()`/`release()` await the in-flight one. A start
  that FAILS hands the lock back; `running` is set once the feed pumps.
- **The pump has one way out, `#die`**; a silent walsender is dead (`pg-replication-liveness.ts`). †
- **A stream that ENDS, or a LOST lock, is restarted** (`replicator-reconnect.ts`). †
- **A slot is asked its `wal_status`** (`X_REPLICATION_SLOT_INVALIDATED` / `_RECREATED`). †
- **A slot still held is waited for before START_REPLICATION** (`pg-slot-release.ts`). †
- **A row crosses the bus through its entity's columns** (`replicator-row.ts`): `parseEnvelope`
  revives by `entityForTable` + `$parse`, bytes as base64 — by declared kind, never by shape.
- **Cleartext/md5 auth is answered only under `sslmode` `require`, `verify-*` or `disable`**.
- **The replicator ensures its publication** (`pg-publication.ts`): `CREATE … FOR TABLE` every
  entity table, or `ALTER … ADD TABLE` the missing; never a DROP, never `FOR ALL TABLES`.
- **TLS is libpq's `sslmode`** (`pg-tls.ts`): only `verify-*` verify; the runtime never rejects,
  `judgeHandshake` decides; the raw socket is DEAF after `upgradeTLS`.
- **Every session pins `datestyle=ISO`, `intervalstyle=postgres`, `extra_float_digits=3`, `TimeZone=UTC`**,
  and asks for TCP keepalives (10 s/5 s/3): a lock holder lost without a FIN frees it in ~25 s.
- A change lsn is `<16 hex commit position><8 hex row position>`; never order by one half, a wall
  time or a counter.
- Slot, publication and entity names match `[a-z_][a-z0-9_]*` before interpolation — a security
  boundary (`pg-identifier.ts`). A SQLSTATE is data: `FIXES` is read with `Object.hasOwn`.
- **A live row equals a repository row**: `pg-entity-row.ts` decodes by `@ultimat3/entity`'s
  `decodeRow` / `entityForTable`.

## The page

- **A timed re-read is `useQuery`'s `poll: pollEvery(ms)`** (`query-poll.ts`), non-live by type, through core's `visibleInterval`. Full rule: `docs/history/realtime.md`.
- **One record store per PAGE (`record-store.ts`)**, keyed `type:key` with the SERVER's key
  (`live-record-type.ts`); the browser never derives one. SYNCED truth plus an OVERLAY of pending
  optimistic writes, REPLAYED over synced truth whenever it moves. Installed as core's `RecordSink` on
  `pageClient().store`.
- **Page state lives on `globalThis[Symbol.for('ultimate.realtime')]` (`page-store.ts`)**, never module
  scope — every island is its own bundle (`page-client.test.ts` builds two islands). Never
  `instanceof` across copies.
- **Every `use*` hook wraps its release in `ownedRelease` (`reactivity.ts`)**: run once, and
  registered with the installed `cleanup` (Solid's `onCleanup`, passed by `island-realtime.ts`), so a
  disposed component lets go with no `onCleanup` in the island. `use-hooks-cleanup.test.ts` holds it.
- **One mutator's online writes go one at a time** (`enterLane`, `page-store.ts`): a write's network
  leg waits on the previous one of that name; an idle lane sends in the same tick (tests read the
  POST synchronously). `use-mutation-lane.test.ts`.
- **The signal factory is per BUNDLE**: `installRealtime({ signal, sync, cleanup })` (`reactivity.ts`). No
  install and a DOM is `X_REALTIME_UNINSTALLED`; no DOM is a server render — hooks answer
  `pending`/online and create no page state. `useRecord` and `useQuery` return `AsyncState` accessors.
- **The page runtime (`page-runtime.ts`) is installed once per page, never in an island**;
  hooks call `installedPage(hook).services`. One socket per page (`page-socket.ts`);
  `browser-socket.ts` holds the only `new WebSocket`. `rescope` clears the store, redials.
- **One socket per ORIGIN and principal, in a SharedWorker** (`socket-engine.ts`); none, or its
  script gone → the same engine in-page. †
- **The socket is READ-ONLY (protocol 3)**. A write is `useMutation`: the twin into the overlay, then
  the stamped pin (`renderedActionPin`) or `POST actionPath(name)`, via `clientTransport`, keyed;
  the answer's records are adopted inside the transport call, before `settle`. An `ack` is only a refusal.
  KNOWN offline, it is queued with no POST and painted once on disk (#777).
- **`LiveClient` holds no signal** — plain reads plus `onStatus` / `onChange`; hooks wrap them.
- **An answer that did not carry a touched row keeps that row's overlay** until the server's next row
  for it, bounded by `DEFAULT_AWAIT_SERVER_MS` (10 s).
- **A catch-up read waits for the page's writes in flight over its types**
  (`RecordStore.afterWrites`): it lands once each is answered or echoed, within that bound; a row
  moved meanwhile is kept (#778).
- **A frame names the write that produced it** (`writeDigest(key)`, from a REQUIRED `ChangeEvent.write`; `write-echo.test.ts`). Full rule: `docs/history/realtime.md`.
- `local(tx, input)` is pure and CONVERGENT: no I/O, no `Date.now()`, no `Math.random()`.
- **One conflict vocabulary**: `ConflictPolicy` from `@ultimat3/core`, resolved by core's
  `resolveConflict(overlayRow, serverRow)` in `RecordStore.settle`. A server delete is not a conflict.
- Anything a component reads is a getter or accessor. `MutatorLike.local` uses method syntax.
  `useQuery`'s input is read once, at call time.
- **`useRecords(type, selection)` holds the TYPE** (`retainType`): `ready` at once, recomputed per
  change to that type, no row of it released away while held; the last type hold evicts what it spared.
- **Read hooks answer the SAME object until what they show moved** (`keptAnswer`); a `where`
  reader hears only keys it shows or keeps (history, 2026-10-29).
- Every subscription handle is `Disposable`; `[Symbol.dispose]` IS the release. Type claims go in
  `type-pins.ts`.
- **The outbox**: only `pending` is sendable, one chained `drain()` at a time, one tab drains; a `rescope` abandons it.
  While writes wait EVERY tab holds a timer (`outbox-ask-again.ts`). Full rule: `docs/history/realtime.md`.
- **The outbox's promise is atop `page-outbox.ts`: a write is saved once, or the person is told.**
  `outbox-send.ts` says whose an answer is, `outbox-verdict.ts` what.

## The client connection

- **The client owns its reconnect**: ONE timer through the injected `Scheduler`; `close()`
  cancels. Detail: `docs/history/realtime-agent-notes.md`.
- **`connect()` closes the socket it replaces**; all three handlers carry the identity guard.
- **A refusal `ack` is revived as a branded `UltimateError`** (`refusalError`). One that may pass carries
  `retryAfterSeconds` (`live-refusal.ts`) and is asked again (`client-retries.ts`); else it is a decision.
- **A reconnect replays registrations AND topics** — one `hello`, one `subscribe` per registration
  (with its cursor) and per topic.
- **The client beats** (`DEFAULT_HEARTBEAT_MS` 10 s = default ttl / 3, pinned by
  `client-heartbeat.test.ts`; `0` disables): a `hello` plus one subscribe per topic. Two silent
  windows after an UNANSWERED beat close with `4000`. **The node names the beat: `hello.heartbeatMs`**
  (`Heartbeat.follow`); the engine `ping`s a port silent for 3 beats, then reaps it.
- **There is ONE `backoffDelay`, `@ultimat3/core`'s, counted from 1** — `policyDelay()` passes a
  `ReconnectBackoff` (core's `RetryPolicy` minus `attempts`/`timeBudgetMs`) to it; `bun run flight-copies` refuses a second curve.
- Never `Date.now()` — take a `Clock` (`monotonic()` for durations).

## The page boot

- **The disk boot is ONE page script (`boot.ts`)**, at `/_x/assets/page-boot/<hash>.js`
  on a document with the scope tag and a realtime island; it installs the runtime, wipes every other
  principal's stored scope (read at the wipe), then restores. `booted` reads its promise off
  `Symbol.for('ultimate.page-boot')`. No boot: islands load its chunk.
- **An island never carries the outbox**: `boot.ts` builds it; `useMutation`, `useOutbox`, the page socket
  read it through `outbox-slot.ts` after `page.booted`. No boot ⇒ a refused write is rejected, not queued.
- **The outbox's ceiling is `realtime.maxQueued`**, read by `boot.ts` off `<meta name="ultimate-outbox-max">`.

## Map

`index.ts` / `server.ts` are the two barrels. Server side: `sync-*.ts`, `channel*.ts`, `presence.ts`,
`socket.ts`, `live-*.ts` (`policy-gate.ts` is the only authz seam), `replicator*.ts`, the Postgres
client (`pg-*.ts`, `pgoutput.ts`), the bus (`nats-*.ts`, `transport-env.ts`, `fanout.ts`). Client
side: `client*.ts`, `socket-*.ts`, `sync-worker.ts`, `record-*.ts`, `page-*.ts`, `catch-up-hold.ts`,
`boot.ts`, `offline-queue.ts`, `use-*.ts`, `reactivity.ts`. Shared: `sync-protocol.ts` (the wire),
`cursor.ts`, `change-buffer.ts`, `thundering-herd.ts`, `live-contract.ts`, `json.ts`, `type-pins.ts`.

## Commands

```
bun test ./packages/realtime/ # REPO ROOT; ./ keeps examples/dummy out
```

Changing a frame shape means a fixture in `sync-protocol.test.ts` and bumping `PROTOCOL_VERSION`
**when an old frame becomes unreadable in either direction**. `decode` is a whitelist: an
additive optional field, or removing a field read through `list()`, is free; removing a field read through `str()`/`num()` (which throw) is a bump.

Why, bytes per hook: [`docs/history/realtime.md`](../../docs/history/realtime.md).
