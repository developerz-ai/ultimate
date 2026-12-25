# Caching

Four tiers, one invalidation graph. You declare what a write touches; the framework decides what to evict.

## The four tiers

| Tier | Store | Lifetime | Hit cost | Use |
|---|---|---|---|---|
| 1 | **Request memo** | one request (AsyncLocalStorage) | ~0 | the same `query` called by three components resolves once |
| 2 | **In-process LRU** | process lifetime, size-bounded | ~microseconds | hot rows, policy lookups, compiled templates; per-instance, so treat as a probabilistic hit |
| 3 | **shared** (core's `redisClient()`) | cross-instance; jittered TTL, leased tag sets, the build in each value's key; a stalled store is a miss within 150 ms, not a hang | ~1ms | shared query results, rendered fragments, session-adjacent data |
| 4 | **CDN / HTTP headers** | client + edge | `Cache-Control`, `ETag`, `stale-while-revalidate` | static + ISR pages, images, assets |

Every tier is read in order 1 → 2 → 3 → origin. A tier is never consulted for a request whose `policy` has not already passed.

**Cache keys carry the read's authority**, so that a cache hit cannot leak across tenants. `As of 2026-11` `cacheKeyFor` in `packages/query/src/cache.ts` is the query name, the authority, a fingerprint of the parsed input and the read's sorted tag keys. The authority comes from `cache: { scope }` through `readAuthority`: `actor` (the default — the narrowest key, always correct), `tenant` (one key per org; an org-less actor narrows back to itself) or `global`. Widening is a written statement about what the rows are, visible in the declaration. Tier 1 is keyed by `Ctx` identity, and the build in a tier 3 value's key separates deploys, not tenants — a different problem.

Tier 2 is optional per entry (`local: false` for large or per-tenant-unbounded values). Tier 3 is required for any entry an ISR page depends on, because regeneration happens on a different instance than the write.

### Tier 3's key layout is the portability

The shared tier speaks plain single-key commands — `GET`, `SET … PX`, `PTTL`, `ZADD`, `ZREMRANGEBYSCORE`, `ZSCAN`, `ZSCORE`, `ZREM`, `UNLINK` — plus one lease script ([`packages/cache/src/redis-buckets.ts`](../../packages/cache/src/redis-buckets.ts)). Every constraint the tier used to fail is answered by the key shape rather than by a server setting, `As of 2026-12`:

| Key | Shape | Why that shape |
|---|---|---|
| namespace | `<prefix>:dev` — `x:dev` for every build | the tag buckets live in it, so a write on one build clears the copies of all |
| value | `<ns>:c2:<build>:<key>`, the build `APP_VERSION+BUILD_ID`, whichever are set, percent-encoded | capped at `maxValueBytes` (1 MiB). Two builds sharing one Redis never read each other's payloads. `JSON.parse` does not validate, so an old pod reading a renamed field back gets `undefined` on half the fleet for the length of a rolling deploy. `buildId: null` opts out (`<ns>:c:<key>`), for a team that versions its own payloads |
| collection tag bucket | `<ns>:t2:{<entity>}` | `{entity}` is a Redis Cluster **hash tag** |
| row tag bucket | `<ns>:t2:{<entity>}:<id>` | the same hash tag, so a row's bucket and its collection's land in one slot |
| entity index | `<ns>:e2:{<entity>}` | every key of the entity — what a collection bust reads; a row bust never does |

A bucket is a **sorted set scored by its member's expiry plus a 60 s skew grace**. Every write joins it, prunes everything already past its score, and grows its lease — so a bucket holds live keys only, whether or not anything ever busts it. A bust reads its buckets with `ZSCAN`, ~1,000 members a page — every member present for the whole scan comes back, whatever a concurrent write prunes or re-scores — `UNLINK`s each value key on its own, and `ZREM`s exactly what died. No command names two keys, so no command can be `CROSSSLOT`; 10k members clear in 25 sequential round trips.

| Engine | Result |
|---|---|
| Redis / Valkey, single node | works — this is the tested path (`redis.live.test.ts`, Redis 8) |
| **Dragonfly** | works — the one script declares the one key it touches, so `CheckKeysDeclared()` is satisfied and `allow-undeclared-keys`, whose price is a global lock per invalidation, is not needed |
| **Cluster mode** — Redis Cluster, Dragonfly `--cluster_mode=yes` | **satisfied by construction** `As of 2026-11`: every command names one key. Asserted by [`redis-ordering.test.ts`](../../packages/cache/src/redis-ordering.test.ts) against the emitted keys — no test runs against a real cluster node, so treat it as unmeasured, not unsupported |

### Three behaviours a shared tier needs and most do not ship

| Behaviour | What it does | Knob |
|---|---|---|
| **Single-flight** | N concurrent misses on one key are one `load()`. Joiners share the leader's write-back too, so 200 readers produce one `set` per tier. A rejection clears the entry, so one failure is never cached as a permanent rejection ([`single-flight.ts`](../../packages/core/src/single-flight.ts)) | none — always on |
| **TTL jitter** | A rolling restart warms 40,000 keys in 30 seconds on identical leases, and they all expire in the same 30-second window five minutes later; single-flight only merges the loads that overlap. Shaving a random slice off each lease turns the cliff into a ramp. Folded into `assertTtl`, the one choke point no tier can bypass | `jitterFraction`, default `0.05`; `0` disables |
| **Bounded tag buckets** | Value keys die on their TTL; membership used to outlive them, so a month-old bucket held millions of dead keys and one publish became an outage. Each write prunes members past their score, and a script gives the bucket its newest member's TTL plus 60s grace, **raised only when longer** — a short-lived member must never shorten a bucket a long-lived one is in | grace is fixed at 60s |

Full option list: [`packages/cache/README.md`](../../packages/cache/README.md). [`17-scale-ladder.md`](./17-scale-ladder.md#dragonfly-honestly) has the operational detail on Dragonfly itself.

## Entity tags are the invalidation graph

A tag is a typed handle the app declares once, by hand: `CacheTagRegistry` types `tag.post`, and `declareTags` is the runtime list `X_CACHE_TAG_UNKNOWN` checks. Nothing generates either, `As of 2026-11`.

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

Queries declare tags in `cache.tags` (default `[]`). Routes declare them in `revalidate.tags`. Actions declare them in `cache.invalidates`. The graph is a build-time artifact in `x.manifest.json`; `x cache graph --json` prints what a write will evict before you run it.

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
| Tier 2 in-process LRU (**all instances**) | tag-invalidation message on the bus: NATS, or Redis pub/sub | ~ms, best-effort; a missed message costs a stale read until TTL, never a wrong write |
| Tier 3 shared | paged `ZSCAN` over the tag's buckets, `UNLINK` per value key, `ZREM` of what died; every command names one key | immediate, inside the fan-out, on its own 1,000 ms deadline |
| ISR pages | routes whose `revalidate.tags` include the tag are marked stale → regenerated in background | next request serves stale, regen enqueued as a job |
| CDN | purge by surrogate key — the same tag strings — through the configured `PurgeDriver`: `selectPurgeDriver(env)` picks Fastly or Cloudflare from the credential set, refuses both at once, and is a no-op with neither; any other edge implements the interface | seconds; `stale-while-revalidate` covers the gap |
| Live queries | the same commit already flows through logical replication ([`03-realtime.md`](./03-realtime.md)) | independent path — realtime does not depend on cache invalidation |

Fanout runs **after the commit, in the same call** — `bustAfterCommit` awaits `invalidateTags()` directly (`packages/action/src/cache-gate.ts`), never through the outbox, and inside `withTransaction` it waits for the root `COMMIT`. A rolled-back write never purges; a process that dies between the commit and the fan-out leaves those entries until their TTL. A tier that is down lands in the report's `errors` and never fails the write. `As of 2026-11`

## Why removing the manual decision matters

The bug is never "the cache is wrong". The bug is that invalidation is a *decision made at a distance*: the developer editing `publishPost` must remember which of nine cached things this write affects, including two added last month by someone else.

| Failure mode | Cause | Removed by |
|---|---|---|
| Stale page after publish | forgot one `revalidate` call | tags are declared on the route, resolved from the graph |
| Purging too much | uncertainty → `flushAll` | narrow `tag('post', x)` is the ergonomic default |
| Tier drift | Redis purged, CDN not | one fanout, all tiers |
| Leak across tenants | hand-built cache key missing the tenant | keys are framework-generated from the query name, the read's authority (`cache: { scope }`, default `actor`), the parsed input and the tags `As of 2026-11` |

This is [wrap, don't reinvent](./00-thesis.md#wrap-dont-reinvent) applied to eviction: the tiers are Bun's own Redis client and standard CDN headers, and what the wrapper deletes is the decision about which of them to clear. A wrapper that only renamed `DEL` would have earned nothing.

Agents are measurably bad at *distant* invariants — the pattern "edit here, remember to also edit there" is where LLM-written code regresses most. Declaring `invalidates` at the write site is local, checkable, and typed: an unknown tag is a compile error. The other half is **not** a gate `As of 2026-08` — a cached query whose tables no tag covers is caught in review, because `X_CACHE_UNTAGGED_QUERY` is reserved and no `.ts` file raises it ([Error codes → Reserved codes](../../wiki/Error-Codes.md#reserved-codes)).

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

`As of 2026-11`, from `openCache` (`packages/ai/src/llm-cache.ts`):

| Aspect | Rule |
|---|---|
| Store | one `SemanticCache` per prompt version, locale and scope (`semanticCacheFor`). Default `memorySemanticCache()`, per process; the `semanticCache` port replaces it |
| Key | store: prompt ref + **prompt hash** + **request locale** + scope. Entry: matched by the embedding of the rendered prompt. The model id is not in either |
| Hit | cosine similarity >= `threshold`, any value from 0 to 1. Undeclared: the store's default, 0.92 in `memorySemanticCache()`. Below ~0.9 unrelated prompts collide; that floor is advice, nothing enforces it |
| Scope | optional — the calling **actor** and its grants by default, so one org never reads another's completion. Widening is written down: `scope: () => 'global'` |
| Bypass | omit `cache`. There is no `cache: false`, and `temperature` is not consulted |
| Invalidation | no tag reaches it: `LlmCache` has no `invalidates`. Bumping the prompt version moves to a different store; `ttl` ends the rest |
| Metrics | every `llm()` call emits `ai.llm` on the instrumentation bus with `cacheHit`, `inputTokens` and `outputTokens`; hit rate and tokens saved are a subscriber's sum, and `gen_ai_client_token_usage` is on `/metrics` ([Observability](../../wiki/Observability.md)). A CLI report of them is not planned, `As of 2026-11-16` |

Also cached exactly (tier 3, not semantic): embeddings themselves, keyed by content hash + model. Re-embedding unchanged text is pure waste.

## Rules

- Cache keys are framework-generated. A hand-built key is a rejected PR.
- Every cached `query` should carry at least one tag — an entry stored without them is reachable and undroppable until its TTL. **A convention, not a rule**: `As of 2026-08` `tags` defaults to `[]` (`packages/query/src/cache.ts:185`) and no step checks it.
- Never cache a value whose policy scope is not in its key.
- `flushAll` has no runtime API. `x cache clear` busts every declared tag through `invalidateTags`; an entry cached under no tag waits for its TTL.
- Cache misses must be correct and merely slower — no code path may depend on a hit.
