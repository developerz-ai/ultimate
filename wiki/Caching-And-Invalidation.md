# Caching and invalidation

Four tiers, one invalidation graph. You declare what a write touches; the framework decides what to evict.

`As of 2026-08`. Stable API — semver from here ([Upgrading](Upgrading)).

## The four tiers

| Tier | Store | Lifetime | Hit cost | Use |
|---|---|---|---|---|
| 1 | **Request memo** | one request (AsyncLocalStorage) | ~0 | the same `query` called by three components resolves once |
| 2 | **In-process LRU** | process lifetime, size-bounded | ~microseconds | hot rows, policy lookups, compiled templates; per-instance, so treat as a probabilistic hit |
| 3 | **Redis** (`redisClient()`, `@ultimat3/core/redis`) | cross-instance, TTL + tag sets | ~1ms | shared query results, rendered fragments, session-adjacent data |
| 4 | **CDN / HTTP headers** | client + edge | `Cache-Control`, `ETag`, `stale-while-revalidate` | static + ISR pages, images, assets |

Read order is **1 → 2 → 3 → origin**. A tier is never consulted for a request whose `policy` has not already passed.

**A cached value is JSON + `Date`, `bigint`, `Map`, `Set`, bytes and `URL`, and every tier answers the same shape.** `As of 2026-10`, tiers 1–3 store one encoding (`@ultimat3/cache`'s `value-codec.ts`) and decode a fresh copy per hit: a `Date` is a `Date` whether the memo, the LRU or Redis answered, and mutating a hit never reaches the next reader. A `Uint8Array` or any other typed array, a `Buffer`, a `URL`, `NaN`, `±Infinity`, `-0` and `undefined` in an array come back as themselves too (`As of 2026-12`). A class instance comes back as a plain object. An `Error`, a `RegExp` or another built-in with no plain content comes back as `{}`, with one `cache.value.lossy` warning per kind; the next major refuses it. A cycle is `X_CACHE_VALUE_UNENCODABLE` at the write.

**A cache key is framework-generated, never hand-built.** `As of 2026-11` it is the query name, the read's **authority**, a fingerprint of the parsed input and the read's sorted tag keys — `cacheKeyFor` in `@ultimat3/query`. The authority is `cache: { scope }`: `actor` by default (one key per caller: identity, grants and, `As of 2026-12`, the sign-in session, the saved language and zone, and a fingerprint of `actor.facts`), `tenant` (one per org; an org-less actor narrows back to itself) or `global`. Widening is a written statement that every member of the org, or everyone, sees the same rows. It is not honoured for a `scoped()` policy, nor for a `live: true` query whose rule holds a function of yours that is handed the row (`can(permission, predicate)`; `canActor()` and `canInput()` are handed none): those rows are the actor's, and so is the key. Facts are plain data — objects, arrays, `Set`, `Map`, `Date`, primitives, and their order counts, that of the facts themselves too, so put an `order by` under a list you read for one; one holding a function, a class instance, a getter or a cycle has no key, nor have facts of more than 1,048,576 characters in all, so that actor's reads kept per actor skip the tiers, and `actor.fact_unrendered` names the fact once. `tenant` with an org and `global` hold no fact in their key, and are cached as declared. Tier 1 goes by the same key: a `Set` changed within the request is another read, and for an actor whose facts have none a read asked twice in one request runs twice. **An answer is kept only under an identity that held wherever the read looked at it**: when the key is made (one step with the rule, the scope and `sql`), right before your `from()` function starts, before the rule is asked about the rows, and at the end. Where one of these finds another fact no tier keeps the rows. Whatever answered, a tier, another request's read or its own, each caller's own facts are looked at last: where they are others by then, the read is made or found again under the facts the caller has now, up to three times, and then once for that caller alone. A fact that your `from()` function reads after an `await` of its own, itself or through another query, and that changes and changes back before the read ends, is not noticed: take the fact into a const before the first `await`. A fact that changes on every request (a `lastSeenAt` in a member row) is a new entry each time. Policy still runs on every read before a tier is consulted; tier 1 is keyed by `Ctx` identity.

**A null holds for its own lease.** `query({ single: true, cache: { ttlMs, negativeTtlMs } })`: a `single` read that matched no row is stored as `null` and kept `negativeTtlMs`, so a lookup that missed 40 ms before its row landed says "does not exist" for that long and not for the whole `ttlMs`. Only `single: true` answers `null` — an empty list is a list and keeps `ttlMs`. Non-positive or non-finite is `X_QUERY_CACHE_TTL_INVALID` at `query()`, the tiers' own rule. `As of 2026-11`

**A read may answer 304.** `query({ etag: true })` adds tier 4 to a read: `private, no-cache`, a strong `ETag`, and a bodiless 304 for a held validator — after the policy and the rate limit ([Queries](Queries-And-Live-Queries#fields)).

| Tier | Opt-out / requirement |
|---|---|
| 1 | always on; no configuration |
| 2 | optional per entry — `local: false` for large or per-tenant-unbounded values |
| 3 | **required** for any entry an ISR page depends on, because regeneration happens on a different instance than the write |
| 4 | emitted from the route's render mode; never hand-set on a response |

## Entity tags are the invalidation graph

A tag is a typed handle the app declares once: `CacheTagRegistry` types `tag.post`, `declareTags` is the runtime list `X_CACHE_TAG_UNKNOWN` checks. No cache key is written by hand.

```ts
// packages/db/src/tags.ts — the type registry and the runtime list name the same strings
import { declareTags, tag } from '@ultimat3/cache';

declare module '@ultimat3/cache' {
  interface CacheTagRegistry {
    post: true;
    feed: true;
  }
}

declareTags(['post', 'feed']);

export { tag };   // tag.post — the collection · tag('post', postId) — one row
```

| Tag form | Scope | Example |
|---|---|---|
| `tag.post` | all posts | a schema-level change |
| `tag('post', postId)` | one row | the common case; narrowest eviction |
| `tag.feed` | a name of its own. Tags do not cascade: a write that stales it lists it | list views that a post membership affects |

| Declared where | By |
|---|---|
| Queries | `cache: { tags: [...] }`. Nothing derives them from the `sql`; undeclared is `[]` |
| Routes | `revalidate: { tags: [...] }` |
| Actions / mutators | `cache: { invalidates: [...] }` |

The graph is a build-time artifact in `x.manifest.json`, so it records exactly what a write will evict — before you run it. `x cache graph --json` reads it (since 31.17.0), as does `x dev` → the `/_x` cache panel. Tag typing comes from the app's own `CacheTagRegistry` augmentation, written by hand beside `declareTags` (`examples/dummy/packages/db/src/tags.ts`); nothing generates it, `As of 2026-11`.

## One hop, all tiers

```ts
// action
import { action, t } from '@ultimat3/action';
import { tag } from '@ultimat3/cache';
import type { Actor } from '@ultimat3/core';
import type { JobHandle } from '@ultimat3/jobs';
import { can } from '@ultimat3/policy';

declare module '@ultimat3/cache' {
  interface CacheTagRegistry {
    post: true;
    feed: true;
  }
}
declare module '@ultimat3/core' {
  interface CtxServices {
    readonly posts: {
      publish(id: string): Promise<{ id: string; orgId: string; title: string }>;
      like(id: string): Promise<{ likeCount: number; likedByMe: boolean }>;
      body(id: string): Promise<string>;
    };
  }
}

declare const notifySubscribers: JobHandle<{ postId: string; orgId: string }>;
declare function ownsPost(actor: Actor | null, postId: string): boolean;
const PostView = t.object({ id: t.uuid, orgId: t.uuid, title: t.string });

export const publishPost = action({
  input:  t.object({ postId: t.uuid, notify: t.boolean.default(true) }),
  output: PostView,
  policy: can<{ postId: string }>('post:publish', ({ input, actor }) => ownsPost(actor, input.postId)),
  cache:  { invalidates: [tag.post, tag.feed] },
  mcp:    { expose: true, description: 'Publish a draft post' },
  async handle({ input, ctx }) {
    const post = await ctx.posts.publish(input.postId);
    if (input.notify) await notifySubscribers.enqueue({ postId: post.id, orgId: post.orgId });
    return post;
  },
});
```

`invalidates: [tag.post, tag.feed]` fans out on commit:

| Target | Mechanism | Timing |
|---|---|---|
| Tier 1 request memo | drop entries carrying the tag | immediate, same request |
| Tier 2 in-process LRU (**all instances**) | tag-invalidation message on NATS | ~ms, best-effort; a missed message costs a stale read until TTL, never a wrong write |
| Tier 3 Redis | paged `ZSCAN` over the tag's sorted set, `ZREM` of what was read, `UNLINK` per value key, re-`ZADD … GT` (at its read score, never lowering a later fill's; Redis ≥ 6.2) of any member whose `UNLINK` was refused. Sweep before delete, `As of 2026-11`: a fill from another replica landing mid-bust can no longer be left in no bucket, stale for its whole TTL. An inbound broadcast skips this shared tier only when the sender's frame names the same namespace (same build); another build's, or an older pod's, busts it. `As of 2026-11-19` | immediate, inside the fan-out; 10k keys in 25 round trips |
| ISR pages | routes whose `revalidate.tags` include the tag are marked stale → regenerated in background | next request serves stale, regen enqueued as a job |
| CDN | purge by surrogate key through the configured `PurgeDriver` — a row bust purges `post:1` and `post`, a collection bust `e:post` and `post` | seconds; `stale-while-revalidate` covers the gap |
| Live queries | the same commit already flows through logical replication | **independent path** — realtime does not depend on cache invalidation |

Fan-out runs **after the handler resolves, in the same call** — `bustAfterCommit` awaits `invalidateTags()` directly (`packages/action/src/cache-gate.ts`), never through the outbox `As of 2026-08`. A handler that throws never reaches it, so a rolled-back write never purges; a process that dies between the commit and the fan-out leaves those entries until their TTL. An action invoked **inside `withTransaction`** — an app's own unit of work, or another action's — hands the fan-out to the root transaction's `onCommit` instead `As of 2026-10-02`: it runs once the root `COMMIT` is answered and never for a rollback, so a concurrent read cannot refill an entry from rows that are not yet durable.

**A cached query read inside an open transaction uses no tier** (`As of 2026-12`): the transaction answers, its own writes included, and nothing it reads is stored. Inside another cached query it asks only the tier every process shares. **With a read replica, an entry on a tag is filled from the primary**, one read per miss, because a replica still replaying the write behind the bust would refill it with the old row. Both: [Queries](Queries-And-Live-Queries#a-cached-query-inside-a-transaction-or-behind-a-read-replica). `memoPerRequest` cannot tell: do not call one inside a transaction for a row that transaction writes, because after a rollback the request keeps the value. Nor inside a cached query, for a row a bust may just have changed: it answers what the request read before, and the entry serves that to everyone for its `ttlMs`. Call its `forget` first, or read the row itself.

> **Tier 3 invalidation is slot-local as of 2.0.0, and was not through 1.2.0.** The Lua script `DEL`ed keys it never declared in `KEYS`, which single-node Redis tolerates and **Dragonfly and Redis Cluster reject** — a cluster cannot route a key it was not told about. The script now returns the member list and the tier deletes the value keys client-side, one key per `DEL`, so every delete is slot-local. On 1.2.0 and earlier: use single-node Redis, or drop the shared tier → [Known gaps](Known-Gaps).
>
> **As of 31.0.0 a bust runs no script at all**, and every command names one key. Tag buckets are sorted sets (`t2:`/`e2:`) scored by the member's expiry plus 60 s; every write prunes members past their score, so a bucket holds live keys only. Before, only a bust removed members: an entity written constantly and never invalidated collected every key it ever wrote, and its first bust read millions in one reply. A value over `redisTier({ maxValueBytes })` (1 MiB) is refused with `X_CACHE_TOO_LARGE`.

**Across replicas without NATS.** `As of 2026-11-09`. The tier-2 message rides whichever bus reaches the other processes, decided once at boot ([`runtime-cache-bus.ts`](https://github.com/developerz-ai/ultimate/blob/main/packages/cli/src/runtime-cache-bus.ts)):

| Configured | Invalidations ride | `cache.broadcast` log line |
|---|---|---|
| `NATS_URL`, or a `transport` in `runtime.ts` | that transport | `bus: 'nats'` (the transport's name) |
| no NATS, `REDIS_URL` (else `VALKEY_URL`) | Redis pub/sub (`redisPubSubAt`) | `bus: 'redis', source: 'REDIS_URL'` |
| neither | the in-process bus: this replica only | `bus: 'in-process'` |

Never both: a second hop beside NATS would deliver every bust twice through two systems that fail independently. A replica whose Redis subscription dropped flushes its own tiers on reconnect rather than serve what it may have missed. This is what makes rung 1 of the [scale ladder](https://github.com/developerz-ai/ultimate/blob/main/docs/idea/17-scale-ladder.md) — roles split, Redis, no NATS — safe with two web replicas.

There is exactly one fan-out entry point in the implementation (`invalidateTags()`); no caller reaches a tier directly. Tier failures are collected into an invalidation report — **a cache tier may never fail a business write.**

The write side holds the same rule one layer up: a fan-out that refuses outright — a tag no entity declared, `X_CACHE_TAG_UNKNOWN` — is absorbed rather than raised: one `action.invalidate.failed` error line, entries live until their TTL, and the caller keeps the write it already made. A replayed idempotent call (`idempotent: true` + a repeated `Idempotency-Key`) busts nothing at all: no handler ran, and the first call already did.

**N concurrent misses on one key are ONE `load()`.** The stack holds a single-flight map, per stack
rather than per module — two stacks are two ladders and must not join each other's loads. A `load()`
may hold its key for `loadDeadlineMs`, default **30 s**, after which a later reader is allowed to
start its own instead of joining a promise that may never resolve. The deadline frees the **key**
and nothing else: `load()` is your function and the stack holds no signal that could abort it, so
the wedged load runs on and the readers already holding its promise still get whatever it answers.
Worst case is one duplicate fill, which the ladder's last-write-wins `set` already tolerates —
against a key pinned for the life of the process. 30 s because `@ultimat3/http` abandons the request
waiting on that read at the same bound; a load still running past it has no reader left to serve.
`As of 2026-08-23`. Set it per stack: `cacheStack(tiers, { loadDeadlineMs })`.

**Who shares that load, and who does not** `As of 2026-11`. A read joins it unless the load's fence was
moved: after a `drop`, a `write` or a tag bust covering the key or the reader's own tags, the next
read leads a fresh load, so a read-your-write never answers from data loaded before the write. A
reader that joined before the bust keeps the load it joined. And a load whose leader was aborted
(`ctx.signal`, a closed tab) does not fail the readers who joined it: the first one with a live
signal loads again under its own context and the rest join that. A load that fails with its leader
still live fails its joiners too.

**A cached query that asks another cached one** `As of 33.5`. An entry in Redis keeps which busts it was built after. It is a miss from the moment a bust of one of its tags begins, not from the moment its value is deleted, so neither an outer entry nor another server's in-process tier is filled from it. It stays a miss if the process that ran the bust died before it deleted anything. It costs no round trip where the read declares the entry's tags: the question goes out beside the read. Before 33.5 an outer entry filled in the 0.6 ms between the two kept the old rows for its whole `ttlMs`.

**Redis down is a slow miss, never a hang** `As of 2026-11`. A paused server accepts a command and never answers it; unbounded, that hung a read 45 s and a bust 20 s on an action's commit path.

| Redis is | A read | A bust (`invalidateTags`) |
|---|---|---|
| up | answers in milliseconds | answers |
| paused | one command misses `redisTier({ commandTimeoutMs })` (default 150 ms) → a miss, the source answers; the value path parks 5 s, every read there an immediate miss with nothing sent | its own 1,000 ms deadline, never parked — a skipped bust is stale rows until TTL; past it, `report.errors` |
| stopped | refused at once → a miss | refused at once → `report.errors`; the same tags again once it answers |
| restarted | every pod reconnects on its own, no restart | answers |

A missed deadline or a park is a `cache.tier_failure` event with `X_CACHE_DRIVER_UNAVAILABLE`; a stopped server's refusal is recorded with Bun's `ERR_REDIS_CONNECTION_CLOSED` message and no `code`. While the store is gone each pod still collapses its own concurrent misses to one `load()`; across pods, Postgres takes one load per pod per key — the rung's known cost. The jobs queue on the same client refuses an enqueue with `X_DRIVER_UNAVAILABLE` instead of waiting ([Jobs](Jobs-And-Workflows)).

The read ladder keeps the same rule with no report to hand back: a tier that throws on `get`, `set` or `del` is a tier that did not answer, so the walk continues and the source is still returned. A value too large for the in-process LRU or the Redis tier (`X_CACHE_TOO_LARGE`) costs the entry, never the read. Every absorbed refusal is one `cache.tier_failure` event on core's instrumentation bus — `subscribe('cache.tier_failure', …)`, carrying the tier, the operation, the key and the `X_*` code — plus one `cache.tier.failed` warn; a subscriber that throws is contained by the bus and logged once, never the read's failure. Every rung a read asks is a `cache.hit` or `cache.miss` event, and every bust a `cache.invalidate` event. `As of 2026-11` (v31). The one call left to throw is the load itself: it *is* the business read.

## Failure modes removed

The bug is never "the cache is wrong". The bug is that invalidation is a *decision made at a distance*: the developer editing `publishPost` must remember which of nine cached things this write affects, including two added last month by someone else.

| Failure mode | Cause | Removed by |
|---|---|---|
| Stale page after publish | forgot one `revalidate` call | tags are declared on the route, resolved from the graph |
| Purging too much | uncertainty → `flushAll` | narrow `tag('post', x)` is the ergonomic default |
| Tier drift | Redis purged, CDN not | one fanout, all tiers |
| Leak across tenants | hand-built cache key missing the tenant | keys are framework-generated from the query name, the read's authority (`cache: { scope }`, default `actor`), its parsed input and its tags |
| Stale forever | a query whose tables no tag covers | the tag rule — **not yet a gate**: `X_CACHE_UNTAGGED_QUERY` is reserved `As of 2026-08` and nothing raises it, so a cached query no tag covers is cached and never invalidated ([Error codes → Reserved codes](Error-Codes#reserved-codes)) |
| Silent typo | `invalidates: [tag.pots]` | a compile error against `CacheTagRegistry`; at runtime `X_CACHE_TAG_UNKNOWN`, which a write logs as `action.invalidate.failed` rather than failing the commit it followed |

Agents are measurably bad at *distant* invariants — "edit here, remember to also edit there" is where LLM-written code regresses most. Declaring `invalidates` at the write site is local, checkable, and typed.

## The CDN leg

The CDN is the one tier Ultimate never reads back from, so the emitted header and the purge call
are the whole contract. An edge purges by exact key, so the two-way rule every other tier keeps —
a collection bust reaches its rows, a row bust reaches the lists that held it — is built from two
key lists, `As of 2026-10`:

| | Row tag `post:1` | Collection tag `post` |
|---|---|---|
| a response carries (`cacheHeaders()`, `surrogateKeys()`) | `post:1` `e:post` | `post` `e:post` |
| a bust purges | `post:1` `post` | `e:post` `post` |

`e:<entity>` is the entity index: `len(entity) + 3` bytes per distinct entity in each header (7
for `post`, 14 across both). A
key carrying whitespace or a comma is refused at emission (`X_CACHE_PURGE_FAILED`), not on the
purge — a CDN splits it into keys nothing ever names.

Which responses carry keys, `As of 2026-10-02`:

| Response | `Surrogate-Key` / `Cache-Tag` |
|---|---|
| an `isr` document whose route declares `revalidate.tags`, answered as a shared (`public`) response | yes — those tags through `surrogateKeys()`, on a miss, a hit and a served-stale answer |
| an `isr` document with `revalidate.ttl` only | no — nothing purges it; `s-maxage` is its whole lease |
| the same `isr` document answered to a **signed-in** visitor | no — the `cache-headers` stage rewrites it to `private` and strips both headers |
| any response that sets a cookie, for anyone | no — the same rewrite to `private`, `immutable` included (`As of 2026-12`). A visitor's cookie is one visitor's |
| `static`, `ssr`, `stream` documents; assets; action and query responses | no — none is a tagged shared response (`ssr`'s `cache` takes no `tags`; actions and queries are `no-store`) |
| a response your own handler tags (`ctx.cache = { mode: 'public', tags }`, or `cacheHeaders()`) | whatever you pass — hand `CacheHint.tags` the output of `surrogateKeys(tags)`, which `@ultimat3/http` emits verbatim |

Before this date **no shipped response carried a key at all**: the purge drivers were called with
keys nothing at the edge had ever been tagged with, and answered success. An unpurgeable tag in
`revalidate.tags` is refused when the route registers (`X_ROUTE_MODE_INVALID`, naming the file).

| Driver | Purge | Purge all | Per call |
|---|---|---|---|
| `noopPurgeDriver()` | echoes the keys back | resolves | — |
| `fastlyPurgeDriver({ apiToken, serviceId })` | `POST /service/<id>/purge` with `surrogate_keys` | `POST /service/<id>/purge_all` | 256 keys |
| `cloudflarePurgeDriver({ apiToken, zoneId })` | `POST /zones/<id>/purge_cache` with `tags` | same call with `purge_everything` | 30 tags |

Which one a process installs is decided from the environment — `FASTLY_SERVICE_ID` +
`FASTLY_API_TOKEN`, or `CLOUDFLARE_ZONE_ID` + `CLOUDFLARE_API_TOKEN`; the id selects, and a token
without its id purges nothing through its provider and logs `X_CACHE_PURGE_PARTIAL` once; the other provider's complete pair still installs. See
[Configuration → CDN purge](Configuration#cdn-purge). With neither pair set, nothing is purged and
no `cdn` line appears in the invalidation report: a tier that reported keys an edge that does not
exist had accepted would be worse than no tier at all.

A refusal is `X_CACHE_PURGE_FAILED` with `meta.retryable`, collected into `report.errors` — a dead
CDN never fails the write that triggered the bust, and the entry expires by TTL instead.

## Semantic cache for LLM calls

Model calls are slow and metered; exact-match caching almost never hits because prompts differ by a word.

```ts
import { t } from '@ultimat3/action';
import { llm, type Prompt } from '@ultimat3/ai';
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

declare const summarizePrompt: Prompt<{ body: string }>;

export const summarize = llm({
  model: 'claude-sonnet-5-5',
  input:  t.object({ postId: t.uuid }),
  output: t.object({ summary: t.string }),
  policy: can('post:read'),
  prompt: summarizePrompt,      // versioned artifact, see 09-ai-first.md
  vars: async ({ input, ctx }) => ({ body: await ctx.posts.body(input.postId) }),
  cache: {
    semantic: { threshold: 0.97, ttl: '7d' }, // partitions on the ACTOR by default
  },
});
```

| Aspect | Rule |
|---|---|
| Store | one `SemanticCache` per prompt version, locale and scope. Default `memorySemanticCache()`, per process; the `semanticCache` port replaces it |
| Key | store: prompt ref + **prompt hash** + **request locale** + scope. Entry: matched by the embedding of the rendered prompt. The model id is in neither |
| Hit | cosine similarity >= `threshold`, any value from 0 to 1. Undeclared: the store's default, 0.92 in `memorySemanticCache()`. Below ~0.9 unrelated prompts collide; nothing enforces that floor |
| Scope | optional — the calling **actor** by default, so one org never reads another's completion. Widening is written down: `scope: () => 'global'` |
| Bypass | omit `cache`. There is no `cache: false`, and `temperature` is not consulted |
| Invalidation | no tag reaches it, `As of 2026-11`: `LlmCache` has no `invalidates` (`packages/ai/src/llm-cache.ts`). Bumping the prompt version moves to a different store; `ttl` ends the rest |
| Metrics | every `llm()` call emits `ai.llm` on the instrumentation bus with `cacheHit`, `inputTokens` and `outputTokens`; hit rate and tokens saved are a subscriber's sum, and `gen_ai_client_token_usage` is on `/metrics` → [Observability](Observability) |

**The locale is part of the key, and not part of the scope** — `As of 2026-08-24`. A prompt that takes `locale` as a var differs by one token between languages while carrying a whole document, so the two rendered prompts are near-identical to an embedder: measured over the reference app's summarize template, **0.9986**, against the `threshold: 0.97` in the snippet above. Before this, whichever language asked first was served to everyone — an English reader got the Spanish summary, and the model had done nothing wrong.

No threshold fixes that, because the same number has to keep an honest repeat *above* it. So the locale sits in the unconditional half of the store key, beside the prompt version: a `scope` answers *who may share this answer*, and a locale is part of what the answer **is**. A written-down `scope: () => 'global'` is still partitioned by locale — declaring a shared store says your callers may read one another's summaries, never that a Spanish one will do for an English reader. Pages key by locale for the same reason ([ISR](Routes-And-Render-Modes)).

Also cached exactly (tier 3, not semantic): embeddings themselves, keyed by content hash + model. Re-embedding unchanged text is pure waste. See [MCP and AI](MCP-And-AI).

## CLI — `x cache`

Ships since **31.17.0** (`graph`, `bust`, `clear`); `stats` is still **planned** and exits `X_NOT_IMPLEMENTED` with `x dev` → the `/_x` cache panel as its `fix:`.

| Command | Does |
|---|---|
| `x cache graph --json` | the tag graph off the app's manifest: per declared tag, the actions whose `invalidates` name it, the queries cached under it and the ISR routes it revalidates. Build-time truth, no runtime call |
| `x cache graph --tag post --json` | the blast radius of one tag |
| `x cache bust <tag> --json` | the real fanout for one tag — the app's own tiers booted as a role boots them, then `invalidateTags`: shared tiers dropped, the edge purged, the bus told — and the invalidation report |
| `x cache clear --json` | the same bust over every tag the app's modules declare |
| hit rates | not a command: `stats` left `x cache` `As of 2026-11-15` — each serving process emits `cache.hit` / `cache.miss` on its own bus and nothing aggregates them ([Known gaps](Known-Gaps#open-by-decision)) |

From code: `invalidateTags([...])` from `@ultimat3/cache`, the call `x cache bust` makes.

## Errors

| Code | Cause | Fix |
|---|---|---|
| `X_CACHE_UNTAGGED_QUERY` | **reserved, nothing raises it** `As of 2026-08` — a query's tables are covered by no tag, so it could never be invalidated ([Error codes → Reserved codes](Error-Codes#reserved-codes)) | declare the entity tag, then `x manifest` |
| `X_CACHE_TAG_UNKNOWN` | `tag "<name>" is not declared by any entity` | `declareTags(['<name>'])` beside the app's other declared tags, plus the name in its `CacheTagRegistry`; for a typo, correct the tag |
| `X_CACHE_TOO_LARGE` | `entry "<key>" is <n>B, over the <tier> budget of <m>B` | `cacheTiers: [lruTier({ maxBytes: <n> })]` / `cacheTiers: [redisTier({ maxValueBytes: <n> })]` in `apps/web/runtime.ts` ([limits](Configuration#cache)), or cache a projection instead of the row |
| `X_CACHE_DRIVER_UNAVAILABLE` | `cache tier "<driver>" is unavailable` — a Redis command missed its deadline, or the tier is parked after one; or a purge driver built without its token | the error carries the exact config or command to fix |
| `X_CACHE_PURGE_FAILED` | `<driver> refused the purge (HTTP <status>)` — a wrong token, a zone without tag purge, a throttle, or a key a CDN would split | `meta.retryable === true` → the identical purge can land again; otherwise set the env key the `fix` names |

Verbatim shapes: [`packages/cache/src/errors.ts`](https://github.com/developerz-ai/ultimate/blob/main/packages/cache/src/errors.ts). Full index: [Error codes](Error-Codes).

## Rules

- Cache keys are framework-generated. A hand-built key is a rejected PR.
- Every cached `query` carries at least one tag. Review catches it `As of 2026-08`, not the gate — `X_CACHE_UNTAGGED_QUERY` is reserved and no `x verify` step reads a query's tags.
- Never cache a value whose policy scope is not in its key.
- `flushAll` has no shipped caller: `x cache clear` busts every declared tag through `invalidateTags`, never a flush, and there is no runtime API for it.
- Cache misses must be correct and merely slower — no code path may depend on a hit.
- Prefer `tag('post', x)` over `tag.post`. Narrow eviction is the default, not an optimization.
- A cache tier may never fail a business read or write. Tier errors land in the invalidation report, or in a `cache.tier_failure` event on the read ladder.
- Realtime is not a cache tier. Live queries flow from logical replication on their own path ([Realtime](Realtime)).
