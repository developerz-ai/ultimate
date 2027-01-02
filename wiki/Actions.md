# Actions

The load-bearing primitive. A mutation or command, server-authoritative, declared once.

```ts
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

Declared one per file in a feature's `actions/` (`actions/publish-post.ts`, what `x g` writes). Named export, never default. The export name is the identity, and it must be globally unique. Only the HTTP path is *derived* from it (`publishPost` → `POST /api/posts/publish`); the OpenAPI `operationId` and the **MCP tool name are the export name verbatim** — `publishPost`, never `publish_post`. `As of 2026-08` that holds on every surface at once: what `tools/call` accepts, what `defineAppMcp`'s `scopes:` map is keyed on, what the LLM tool list offers, what `openapi.json`'s `x-ultimate.mcpTool` publishes, and what `describe().mcp.tool` reports.

## Fields

| Field | Type | Required | Meaning |
|---|---|---|---|
| `input` | Standard Schema (`t` from `@ultimat3/schema`) | yes | parsed before anything else runs; drives the TS type, JSON Schema, OpenAPI request body, MCP tool schema. `t` is the shipped dependency-free builtin provider; ArkType, Zod and Valibot are optional swaps behind `configureSchemaProvider` and ship no adapter |
| `output` | Standard Schema | yes | the response contract; drives the typed client return type and the OpenAPI response. A `.sensitive()` field reachable from it is `X_SCHEMA_SENSITIVE_OUTPUT` at registration: an output is sent back |
| `policy` | `Policy` from `can(...)` | yes | the one authz decision, evaluated on every surface. Omitting it is a build error |
| `cache.invalidates` | `readonly CacheTag[]` | no | tags dropped from every cache tier after `handle` settles — and, for an action invoked inside `withTransaction`, only once the root transaction **commits** (never on rollback). Unknown tag = compile error |
| `mcp.expose` | `boolean` | no (opt-in) | only a literal `true` makes the action a tool; silence exposes nothing. One predicate answers it everywhere — the tool, the LLM tool list, `describe().mcp.expose`, and `openapi.json`'s `x-ultimate.mcpTool` (which is `null` when there is no tool). Listing an un-exposed action in `defineAppMcp` is `X_MCP_TOOL_UNDECLARED` at boot |
| `mcp.description` | `string` | no | the tool description an agent reads, and the OpenAPI `summary`. Contract text, so it stays outside `t()` — `openapi.json` must not depend on a locale. Write it for a stranger |
| `mcp.visibleTo` | `readonly string[]` | no | roles that may see the projected tool; a caller whose role is not named gets ToolNotFound, never Forbidden — the policy still decides every call |
| `rateLimit` | `{ limit: number \| (({ ctx }) => number \| Promise<number>); windowMs: number }` | no | `limit` may be resolved **per call** from `ctx` (the tenant's plan, read by the app), before any bucket is touched; a resolver answering `NaN`, `0`, `Infinity` or a non-number is `X_RATE_LIMIT_INVALID`, never allow-all. A per-call limit publishes as `rateLimit: null` + `rateLimitPerCall: { windowMs }` in `describe()` and `x-ultimate.rateLimit.limit: 'per-call'` in `openapi.json`. Spent **inside `invoke`**, so the HTTP route, the MCP tool, the in-app agent's tool call and `.job()` draw on ONE bucket — the third call to a `limit: 2` action is `X_RATE_LIMITED` whichever surface it came through; a direct in-process call spends nothing. Keyed actor → org → IP; counted in `@ultimat3/http`'s installed store — the `rateLimitStore` adapter port, filled by the boot on every role, `postgresRateLimitStore` unless `apps/<app>/runtime.ts` names one ([Adapters](Adapters#ratelimitstore)). Over HTTP the refusal is `429` + `Retry-After` and `RateLimit-*`, and the route is not also capped by the `default` bucket; the same `toBucket` conversion feeds `openapi.json`, so the published numbers are the enforced ones. `/mcp` additionally buckets by verb class (`MCP_RATE_LIMITS`, read 120/min, write 20/min per token) |
| `meter` | `{ name, period: 'hour' \| 'day' \| 'month', limit, warnAt?, onWarn? }` | no | a durable per-period allowance — see [Usage meters](#usage-meters-meter); an amount measured after the work is [`drawMeter`](#programmatic-draws-drawmeter). Drawn on **every** surface, `server` included, after the policy and before `handle`; spent, `X_METER_EXCEEDED` (429) |
| `idempotent` | `boolean` | no — **required `true` on a `mutator`** | marks the action safe to retry with an `Idempotency-Key` header — over MCP, the tool's optional `idempotencyKey` argument. Inside a transaction the Postgres store settles the record with the write's own `COMMIT`, so a rollback never leaves a `settled` record behind. A retry is the same request when what was sent is the same, or parses to the same input: a release that adds a field with a default replays the writes saved before it (`As of 2026-12`). One that changes how a field already sent is read (a trim, a unit) may refuse a retry that crosses it. A field core redacts by name (`apiKey`, `password`, `*Token`…) or a `Secret` is stored as `[redacted]`, and the replay of such an answer is `X_IDEMPOTENT_REPLAY_REDACTED` |
| `idempotencyRelease` | `{ release, beforeEffects }` | no | with `idempotent: true`, lets a caller [retry a pre-effect refusal](#retry-a-pre-effect-refusal) with the same key |
| `http.path` | `string` | no | pins the URL whatever the app's `pathStyle` derives — for a path a caller already holds (`'/api/uploads/signed'`) or a resource-shaped one (`'/orders/:id/refund'`). Lowercase static segments and `:param`s, never `/_x`; each `:param` a REQUIRED `t.string` key of `input:`, else `X_ACTION_HTTP_PATH_INVALID` at registration. The URL's value joins the body before the input is parsed, so the schema, the policy, `row` and the handler read one object; a body naming the key with another value is **400** `X_HTTP_PATH_INPUT_CONFLICT`, never overridden. Under a bearer mount the pin is served at the prefix (`/v1/orders/:id/refund`) — and still at its own path, with the cookie session, as every pin is; the policy decides both. `derivePath(name)` refuses a template; `actionHttpPath(name, { id })` fills it. A `deprecated.replacedBy` naming one is `X_ACTION_DEPRECATION_INVALID`. An inbound webhook is not this door: it is `webhookReceiver()` ([Jobs and workflows](Jobs-And-Workflows#inbound-webhooks)) |
| `http.method` | `'POST'` · `'PUT'` · `'PATCH'` · `'DELETE'` | no — `'POST'` | the verb the pin answers; needs `http.path`. `X_ACTION_PATH_DUPLICATE` keys on method and path, so `PUT /orders/:id` and `DELETE /orders/:id` are two actions. `action.client()` sends it and fills the URL from the input (each value one encoded segment, the key left out of the body); `rpc()` by name cannot see a pin. In `openapi.json`: `{id}`, an `in: path` required parameter, the key gone from the request body, the operation under the declared verb. `x.manifest.json` writes `http: { path, method }` for a pin only; moving it is breaking. `As of 2026-11`. A pinned query on the same template shares the path item, merged PER METHOD (`As of 2026-12`: before, the query's item replaced the actions' operations in the spec and the typed client); one method both declare is `X_OPENAPI_METHOD_CLASH`, and so are two pins spelling one template with different parameter names (`/orders/:id` beside `/orders/:orderId`, whatever their methods): OpenAPI reads them as one path, so name the parameter the same on every pin (`As of 2026-12`) |
| `errors` | `readonly string[]` | no — `x g action` writes `errors: []` | the refusals a caller may branch on, each a registered 4xx code listed once (`X_ACTION_ERRORS_INVALID` otherwise, at `action()`). Declared, the list is CLOSED — see [Declared refusals](#declared-refusals-errors). Absent: today's open contract, bytes unchanged. `As of 2026-11` |
| `native` | `{ success: (output) => path; refusal?: (refusal) => path; echo?: string[]; download?: (output) => NativeDownload \| undefined }` | no — expected on an action a `page.tsx` `<form method="post">` posts to, unless its handler reaches `setRedirect()`: `X_NATIVE_FORM_UNANSWERED` is a warning on `main`, a refusal planned for `next` | the answer a browser's own form submission gets: `303` to a path, the outcome in a one-read flash — or, when `download(output)` answers a file, a `200` text attachment with no redirect and no flash ([below](#a-file-instead-of-a-page)). A fetch or MCP caller is answered exactly as before — see [Native forms](#native-forms-native). `As of 2026-11` |
| `handle({ input, ctx, decide, idempotencyKey })` | `(args) => Promise<Output>` | yes | the body. Parsed `input`, ambient `ctx`, [`decide(rows)`](Policies-And-Authz#many-rows-in-one-action--deciderows), and the caller's [`idempotencyKey`](#a-dry-run-and-the-idempotency-key). Returns `output`-shaped data |

**`.sensitive()` on an input field** — `cardPan: t.string.sensitive()` — means sent in, never
written down by the framework, never sent back (JSON Schema `writeOnly`). Reach, exactly: the
`audit: true` record's `input` and `x jobs show` hold `[redacted]`, read from THIS action's own
schema, so another action's `cardPan` and the idempotency store are untouched. Not your own
`logger.info('x', input)`: that line holds no schema — use `redactKeys` or a `Secret` there.
A refusal's issue carries `rule` (`string.min`, `enum`, … — `SCHEMA_RULES`) and `params`
(`{ min: 3 }`) on the wire, so a form translates on the rule, never the English message.

`ctx` members an action may use:

| Member | Type | Use |
|---|---|---|
| `ctx.actor` | `Actor` | `{ kind: 'user' \| 'service' \| 'agent' \| 'anonymous', id, orgId?, roles, scopes }`. Read-only; authz already ran |
| `ctx.<service>` | app-augmented | repos and services (`ctx.posts`, `ctx.orgs`, `ctx.mail`) — declared via `CtxServices`, registered with `defineService`. On an HTTP request each is built **lazily, on first read, for the authenticated actor**, and rebuilt if the actor, locale or time zone changes (`packages/http/src/request-services.ts`). From 13.0.0 until 21.0.0 they were built before the `auth` stage and acted as the anonymous actor |
| `ctx.jobs` | job client | the facade `<job>.enqueue(input)` resolves; enqueue is transactional via the outbox |
| `ctx.requestId` / `ctx.traceId` | `string` | W3C trace id; the same value crosses HTTP → job → live query |
| `ctx.locale` / `ctx.tz` | `string` | BCP-47 and IANA. Never format a date without `ctx.tz` |
| `ctx.clock` / `ctx.now()` | `Clock` / `Date` | frozen and advanceable in tests. Never `Date.now()` |
| `ctx.logger` | `Logger` | structured, role-tagged, correlated to the span |
| `ctx.signal` | `AbortSignal` | client disconnect / drain / the request deadline; pass it to long calls. A write past the deadline rethrows `X_TIMEOUT` and rolls back; an `idempotent` action called with a key runs to its end instead, on a fresh signal with no deadline, so the retry replays success (`runToCompletion`), under a hard ceiling: twice `requestTimeoutMs` by default (60 s), `configureIdempotency({ scope, ceilingMs })` to change it. Past it the handler is aborted and the key replays `X_IDEMPOTENCY_RUN_CEILING` |
| `ctx.role` / `ctx.buildId` | `Role` / `string` | which runtime role is executing, and which build |

### A dry run and the `Idempotency-Key`

`handle` gets `idempotencyKey`: the `Idempotency-Key` the caller sent, as sent (over MCP, the
tool's `idempotencyKey` argument). `null` when none was sent, and always `null` on an action that
is not `idempotent: true`, which ignores a key. `As of 2026-11`.

Under a key, the first answer is the key's answer: a dry run (an input flag the app defines) sent
with a key rests under it, and the real call sent later with the same key replays the dry run.
Send a dry run with no key. To make that a rule, refuse a keyed dry run with a declared error:

```ts
import { action, t } from '@ultimat3/action';
import { defineError } from '@ultimat3/core/page';
import { allow } from '@ultimat3/policy';

export const DryRunKeyed = defineError({
  code: 'X_DRY_RUN_KEYED',
  title: 'a dry run is sent without an Idempotency-Key',
  status: 400,
  cause: 'a dry run answered under a key is what the real call with that key would replay',
  fix: 'send the dry run with no Idempotency-Key, then the real call with a fresh one',
});

export const refundOrder = action({
  input: t.object({ orderId: t.string, dryRun: t.boolean.optional() }),
  output: t.object({ refunded: t.boolean }),
  policy: allow(),
  idempotent: true,
  errors: [DryRunKeyed.code],
  handle: ({ input, idempotencyKey }) => {
    if (input.dryRun !== true) return { refunded: true }; // in an app: the write
    if (idempotencyKey != null) throw new DryRunKeyed();
    return { refunded: false };
  },
});
```

It is on the handler's arguments, not on `ctx`: `Ctx` is shared by every primitive, and only an
action call carries a key. The store keys on the namespaced key (action + actor + this value), so a
handler never sees or builds that one.

### Retry a pre-effect refusal

Put a temporary blocker check in `idempotencyRelease.beforeEffects`. The hook receives parsed
`input` and `ctx` after authorization, before the usage draw and handler. It runs inside a fresh
reservation's deadline, never on a replay or conflict. Without a key it runs once per admitted call.

`release` must name at least one registered 4xx code, each listed once. If `errors:` is declared,
include every release code in that list too. A listed hook refusal returns the original error and
attempts to release the current reservation. On successful release, the same actor can retry with
the same key and input. If the store rejects release, the original error still returns, but the
key stays in flight and a retry gets `X_IDEMPOTENCY_CONFLICT`.
Unlisted refusals settle and replay. A handler or output validator throwing the same code still
settles and replays: it may follow a write.

```ts
import { action, t } from '@ultimat3/action';
import { defineError } from '@ultimat3/core/page';
import { allow } from '@ultimat3/policy';

const OrderOnHold = defineError({
  code: 'X_ORDER_ON_HOLD',
  title: 'order is on hold',
  status: 409,
  cause: 'the order has a temporary hold',
  fix: 'retry with the same Idempotency-Key after the hold clears',
});

declare function isOnHold(id: string): Promise<boolean>; // the app's read-only lookup
declare function ship(id: string): Promise<void>; // the app's write

export const releaseOrder = action({
  input: t.object({ id: t.string }),
  output: t.object({ shipped: t.boolean }),
  policy: allow(),
  idempotent: true,
  errors: [OrderOnHold.code],
  idempotencyRelease: {
    release: [OrderOnHold.code],
    async beforeEffects({ input }) {
      if (await isOnHold(input.id)) throw new OrderOnHold();
    },
  },
  async handle({ input }) {
    await ship(input.id);
    return { shipped: true };
  },
});
```

The hook is a read-only contract, not a sandbox. Do not write, enqueue jobs or make effectful calls
there. Keep any invariant that can change between the check and write enforced at the write itself.

## Usage meters: `meter:`

A meter counts calls per tenant per period, durably, inside `invoke`. Prices, plans and the payment provider stay with the app: the framework resolves a number from `ctx` and counts the draw. `As of 2026-11`.

```ts
import { action, t } from '@ultimat3/action';
import { allow } from '@ultimat3/policy';

const PER_DAY = new Map([['org-free', 500]]);
const quotaWarning = { enqueue: async () => undefined }; // in an app: a job({ input: MeterWarning, … })

export const callTool = action({
  input: t.object({ prompt: t.string }),
  output: t.object({ ok: t.boolean }),
  policy: allow(),
  rateLimit: { windowMs: 60_000, limit: ({ ctx }) => (ctx.actor.orgId === undefined ? 10 : 60) },
  meter: {
    name: 'calls',
    period: 'day',
    limit: ({ ctx }) => PER_DAY.get(ctx.actor.orgId ?? '') ?? 0,
    warnAt: 0.8,
    onWarn: quotaWarning,
  },
  handle: () => ({ ok: true }),
});
```

| Rule | What happens |
|---|---|
| where | drawn **once per call, inside `invoke`**, on HTTP, MCP, an agent's tool call, `.job()` and an in-process call — after the actor half, the rate limit, the parse and the policy, before `handle`. A call refused by any of those uses none of the allowance |
| whose counter | the tenant (`ctx.actor.orgId`), else the signed-in actor, else one shared `anonymous` counter — refused together, never unlimited. A job run carries its org (`jobRunActor`) |
| period | **UTC** boundaries (`hour`, `day`, `month`); the stored key spells the zone (`day@UTC`), so a zone-aware period added later is a new counter, never a reinterpreted one. Two actions naming one meter with one period share the counter |
| limit | a whole number ≥ 0 (`0` refuses every call), or a function of `{ ctx }`, sync or async, resolved per call — a plan change applies to the next call. Anything else is `X_METER_INVALID` (500), at `action()` for a number, per call for a resolver |
| atomic | one conditional increment: `insert … on conflict … where used + 1 <= limit` in Postgres, a synchronous check-and-add in memory. N parallel calls at the edge admit exactly the remainder |
| retries | an idempotent call draws inside its reservation: a replay of a success or settled failure draws nothing. With `idempotencyRelease`, only a confirmed meter denial attempts to release the key; a resolver or adapter throwing `X_METER_EXCEEDED` settles and replays. Without that hook, a pre-handler meter failure attempts release. A successful release permits the same key to run once the period resets; a rejected release leaves it in flight. A non-idempotent retry draws again |
| refusal | `X_METER_EXCEEDED`, 429, `meta: { meter, limit, resetsAt, retryAfterSeconds }`; over HTTP `Retry-After` is the seconds to the period's end and the problem document carries `meta: { meter, limit, resetsAt }` — `@ultimat3/http`'s reviewed framework row (`problem-meta-framework.ts`), every other key stays server-side. `retry: 'retry-after'`, so a job waits rather than spending attempts |
| `warnAt` + `onWarn` | both or neither. Crossing `warnAt × limit` claims the period's warning once per tenant (deduplicated across replicas and restarts), then calls `onWarn.enqueue(warning, { outbox: false, tenantId })` — a `job({ input: MeterWarning, … })` satisfies it. An enqueue that fails is logged, never fails the call, and the claim is released for the next draw |
| store | `memoryMeterStore()` by default (`scope: 'process'`, bounded); the CLI boot installs `postgresMeterStore({ executor })` over `x_meter`, one row per tenant × meter × period declaration rolled over in place — bounded by tenants, so it ships no purge. No usage history: an app that bills on usage records its own |
| published | `describe().meter` (`{ name, period, timeZone: 'UTC', limit, warnAt }`, `limit: null` for a resolver), `x-ultimate.meter` in `openapi.json` (absent when undeclared) — with `defineApi({ openapi })`, a 429 naming `X_METER_EXCEEDED` with `Retry-After`, public operation or not — and `actions[].meter` in `x.manifest.json`, the same shape |
| contract diff | breaking when a call pattern the old meter admitted is refused: a meter introduced, a lower limit, a longer period not covering the old one at full use (100/day → month needs ≥ 3,100), a rename (`meta.meter` is on the wire), a move to or from a per-call limit. A shorter period at the same limit admits MORE (100/day → 100/hour): additive, as are a higher limit and a removed meter. `warnAt` is internal. `As of 2026-11` |
| tests | the app preload resets the meter store at every file boundary, as it does the rate-limit store: a test file never resets it itself |

### Programmatic draws: `drawMeter`

Work measured after the fact — tokens a model spent, bytes exported, rows synced — is drawn with `drawMeter(ctx, { meter, period, amount, limit, key })` from `@ultimat3/action`, inside the handler that measured it. Same counters, same store, same caller as `meter:`. `As of 2026-11`.

```ts
import { action, drawMeter, t } from '@ultimat3/action';
import { allow } from '@ultimat3/policy';

const PLAN_TOKENS = new Map([['org-free', 100_000]]);
const tokensFor = (orgId: string | undefined) => PLAN_TOKENS.get(orgId ?? '') ?? 0;
// The app's own model client, whatever it is: it answers the run's id, its text and its usage.
declare const model: {
  complete(text: string): Promise<{ id: string; text: string; usage: { totalTokens: number } }>;
};

export const summarise = action({
  input: t.object({ text: t.string }),
  output: t.object({ summary: t.string, used: t.number.int() }),
  policy: allow(),
  // Admission, before the model runs: a caller with no token allowance — anonymous, or on a plan
  // without one — is refused here, or every call would bill the provider and record nothing.
  meter: {
    name: 'summaries',
    period: 'day',
    limit: ({ ctx }) => (tokensFor(ctx.actor.orgId) > 0 ? 1_000 : 0),
  },
  handle: async ({ input, ctx }) => {
    // The handler does the work, so it measures the usage: never a count or an id the caller sent,
    // which would let any member spend the tenant's allowance without running anything.
    // Accounting after the fact, NOT a spend cap: the model has run before the draw is judged, so a
    // tenant past its tokens still costs one run per admitted call, refused here and unrecorded.
    // Bound that with the admission meter's call count and the model's own max-tokens setting.
    const run = await model.complete(input.text);
    const drawn = await drawMeter(ctx, {
      meter: 'tokens',
      period: 'day',
      amount: run.usage.totalTokens,
      limit: ({ ctx }) => tokensFor(ctx.actor.orgId),
      key: run.id, // the run's own id: a retry of this draw for the same run counts once
    });
    return { summary: run.text, used: drawn.used }; // also: limit, replayed, resetsAt
  },
});
```

| Use | When |
|---|---|
| `meter:` on the action | the unit is **the call**, known before the handler runs: refused before any work starts — also the admission gate in front of a costly handler, a limit of 0 for a caller with no allowance |
| `drawMeter` | the unit is an **amount known only after the work**, or one action draws several meters. It records and refuses what was spent; it cannot stop work already done, so it bounds spend only together with a pre-work gate (a `meter:`, a per-call cap on the work) |

| Rule | What happens |
|---|---|
| amount | a positive safe integer, added whole or not at all: an amount that would pass `limit` counts nothing and throws `X_METER_EXCEEDED` (429, the same `meta` and `Retry-After`). One larger than the whole limit fits no period: its refusal says so, names no `retryAfterSeconds` (no `Retry-After`) and is `retry: 'terminal'`, so a job dead-letters it instead of waiting out a reset. `limit` judges new charges: a remembered key replays even after its limit drops below its amount |
| key | required, 1–255 chars, no NUL or lone surrogate (Postgres `text` cannot hold either as written): the unit of work's own id, never one the caller made up. A second draw under it — a retry, a duplicate on another replica, a parallel one — adds nothing and answers `replayed: true`. Remembered for the period it counted in and the next, so a retry just after the reset still counts once; a lagging replica's draw counts in, and is remembered by, the counter's period. A refused draw leaves no key. Replicas share keys only through a shared store: `memoryMeterStore()` remembers per process, and either bound ends that early: `maxDrawKeys` (default 200,000 across every counter, the period before dropped first) or `maxKeys`, whose eviction of a counter takes its keys with it. A durable guarantee is the Postgres store's |
| counter | a `meter:` with the same name and period counts on the same counter; units are the app's to keep consistent |
| transaction | the draw is written outside the caller's transaction and stays counted if it rolls back — retry with the same `key` |
| store | the installed `MeterStore` with `amount` and `drawKey` on `MeterDraw`, declaring `keyedDraws: true` (one that does not is `X_METER_INVALID` before it is drawn on: a store written before keyed draws would count one call and never replay): memory in one process, `x_meter` + `x_meter_key` in Postgres (the counter row locked, then the key claimed under it). A store of your own passes `meterStoreConformance` |
| no warning | `warnAt`/`onWarn` are `meter:`'s; read `used` and `limit` off the answer |
| malformed | a bad name, period, amount, key or resolved limit is `X_METER_INVALID`, its fix naming the `drawMeter` call |

## Streaming: `stream:` and an async generator

An action that answers in pieces declares `stream: <chunk schema>` and writes `handle` as `async *handle({ input, ctx })`: each `yield` is a chunk, the `return` is the output.

| Caller | Gets |
|---|---|
| `accept: text/event-stream` on its route | `event: chunk` per yield (parsed by `stream` first), then one `event: done` (output) or `event: error` (problem document). Each `chunk` and the `done` frame carry their instants on a `dates:` field, which a reader that does not know it ignores. A fault after the first chunk is recorded as the JSON path's is — monitor (5xx), `hooks.onError`, log line — once (`reportLateFault`, `@ultimat3/http`); a reader's cancel is not a fault; `x-accel-buffering: no`, a `: keep-alive` every 2 s |
| anything else — JSON, MCP, `.job()`, `.as()`, a direct call | the generator drained, the output alone: one contract |
| refused before the handler starts (policy, input, rate limit) | the ordinary problem response, never a stream |
| the client leaves mid-stream | `ctx.signal` aborts inside the handler |
| the client reads slower than the handler yields | the handler waits at its `yield` with at most 64 KiB made ahead, and goes on as the client reads. One that stops reading altogether is cut by the socket's idle limit (the request deadline plus 2 s, 32 s by default), which aborts `ctx.signal`. So never `yield` inside `withTransaction`: a slow reader would hold its connection. `As of 2026-12` |
| a browser | `api.summarize.stream(input)`, the typed client's: an async generator of the chunks whose return is the output. `fetch`, never `EventSource`. [It ends with its page](#a-page-that-is-left-ends-its-streams) |
| a `Date` in the output | a `Date` again in `clientStream` and the typed client: the server names each instant's path (`x-ultimate-dates` on the plain and the enveloped 200, `dates:` on each `chunk` and the `done` frame) and the client revives it. The body and OpenAPI are unchanged; a client ignoring the header reads the ISO string. `As of 2026-11-19` (`packages/action/src/record-wire.ts`, `packages/action/src/http-stream.ts`). The header is capped at 1,536 bytes (`WIRE_DATES_MAX_BYTES`): an answer whose instants need one path each — a `string \| Date` column, a `[label, instant]` tuple — past that is sent with no `x-ultimate-dates` (and no `dates:` line), the client reads those instants as ISO strings, and the operation is logged once at `warn` as `http.wire_dates_dropped`. `As of 2026-11-19`. |

A chunk its schema refuses, or `stream:` beside a handle that is not a generator, is `X_ACTION_STREAM_INVALID`. The OpenAPI 200 lists `text/event-stream` beside `application/json` for a streaming action only. `agent()` streams this way.

### A page that is left ends its streams

A browser keeps a page somebody left whole, for the back button (the back/forward cache), and its open streams with it: the handler goes on for nobody, and over HTTP/1.1 six such streams leave the next page no connection to load by. So the typed client ends a stream when the browser puts its page into that cache. `As of 2027-01`, Chrome 159.

| | |
|---|---|
| on the server | `ctx.signal` aborts, and with it an `llm()`'s or an `agent()`'s call to the model |
| a reader waiting for a chunk | its read throws `X_ABORTED` before the page is put away, so the `catch` has run when somebody comes back |
| a reader paused between two reads | its next read throws `X_ABORTED`, on the page that came back |
| your own `signal`, aborted first | its reason is what the read throws, whatever the page does after it |
| back on the page | what the `catch` left there. Nothing is asked again by itself: that is a second call, billed like the first |
| with an `idempotencyKey`, on an action declared `idempotent: true` | the reader is told the same, and the run goes on to its end on the server. The same call under the same key is then answered at once: no chunks, the output alone. Made while the run still goes, it is `X_IDEMPOTENCY_CONFLICT`. On any other action the key changes nothing here; an `llm()` and an `agent()` are such actions |
| a page the browser does not keep | as ever: it closes its connections itself |

```ts
import { stringField } from '@ultimat3/core/page';

declare const summarize: { stream(input: { postId: string }, options?: { signal?: AbortSignal }): AsyncGenerator<{ text: string }, { summary: string }, undefined> };
declare const button: HTMLButtonElement;
declare const output: HTMLElement;
declare const status: HTMLElement;
declare const labels: { stopped: string; failed: string };

export async function write(postId: string, signal: AbortSignal): Promise<void> {
  button.disabled = true;
  try {
    const stream = summarize.stream({ postId }, { signal });
    for (;;) {
      const step = await stream.next();
      if (step.done) {
        output.textContent = step.value.summary;
        return;
      }
      output.append(step.value.text);
    }
  } catch (error) {
    // Left, and back: the words that arrived are still there, and the button asks again.
    status.textContent = stringField(error, 'code') === 'X_ABORTED' ? labels.stopped : labels.failed;
  } finally {
    button.disabled = false;
  }
}
```

- **Abort `signal` in the island's disposer too.** The client router swaps a page without leaving the document, so no stream ends by itself there.
- **Six streams open on the page somebody is looking at** hold its next navigation up all the same: the browser says a page is left once the next one has answered. Serve HTTP/2, or keep fewer open.
- **Work that must outlive the page is a job** → [Jobs and workflows](Jobs-And-Workflows).
- `clientStream({ url, body, signal })` from `@ultimat3/core/page` is what the typed client reads by. Called on its own it ends by its `signal` alone, so abort that yourself when the page is kept: `addEventListener('pagehide', (event) => event.persisted && controller.abort(), { signal: controller.signal })`.

## Native forms: `native:`

A `<form method="post" action>` with scripting off gets a page back, never `{"ok":true}`. One declaration on the action; the action, its route and its JSON answer are unchanged.

```ts
import { action, t } from '@ultimat3/action';
import { can } from '@ultimat3/policy';

export const createPost = action({
  input: t.object({ title: t.string.min(3) }),
  output: t.object({ id: t.string }),
  policy: can('post:create'),
  errors: [],
  native: {
    success: (post) => `/posts/${post.id}`,
    refusal: () => '/posts/new', // omitted: back to the form's own page (a `Referer` on this host)
  },
  handle: async ({ input }) => ({ id: input.title }),
});
```

| Caller | Answer |
|---|---|
| a browser form POST — `accept` names `text/html`, or the browser marks it a navigation (`Sec-Fetch-Mode: navigate`) and asks for no JSON, and the body is `application/x-www-form-urlencoded` or `multipart/form-data` (the client router's submit included) | succeeded: `303` to `success(output)`; a `setRedirect()` inside `handle` still wins for that request (a sign-in's `next`). Refused with a 4xx other than `X_UNAUTHENTICATED` (a sign-in's own 401, a wrong password, included): `303` to `refusal(refusal)`, else the path and query of a `Referer` on this host (`http`/`https`, the request's own host and port). Either way a flash cookie carries the outcome |
| the same POST landing on another origin (`https://pay.example/…`, an OAuth client's callback) | sent by the browser itself: `303` to `/_x/leave?id=<id>`, a page of this origin that leads on by itself and has a link, `As of 2026-12`. A `303` straight there is stopped by the baseline `form-action 'self'`, after the handler ran. The target waits 60 s in an `HttpOnly` cookie, never in the address; to a browser that sent no cookie, or for a target too long for one, the page answers the post itself. Sent by the client router: handed to it as ever |
| the same POST refused with `X_UNAUTHENTICATED`, a 5xx that `native.shows` does not name, or a refusal with no `refusal` and no `Referer` on this host | the ordinary error path: the sign-in redirect, the error page |
| `fetch` / the typed client / `rpc()` / MCP / `.job()` / a direct call | unchanged — JSON, the problem document, the output. `native` is read by the HTTP projection alone |

**The flash.** One cookie per submission, `x_action_answer_<id>`: `HttpOnly`, `SameSite=Lax`, `Max-Age=60`. The 303 carries the same id as `?x_answer=<id>` (12 random base64url characters, added to a target on this site; a target on another origin gets neither id nor flash), and `useActionAnswer` reads the cookie that id names, so two tabs that post a refused form before either reloads each read their own answer, and one tab's read leaves the other's in place. A page URL with no id, or a value without an id's shape, reads `null`. The reader checks that shape and that the cookie it names holds a well-formed flash, never that this package minted the id: a flash is a hint the page draws, not an authenticated fact. Every other byte of the target, a signed query and its empty segments included, is kept as written. One flash is at most 1024 octets (field issues past it are dropped and `truncated` is `true`), and unread flashes together stay within 4096 octets of the `Cookie` header: a new one clears the oldest unread ones past it, and their tabs read `null`. Submissions that leave one browser at the same moment each write theirs before seeing the others, so only the per-flash cap bounds them. `As of 2026-11` (#1455). The flash holds the action's name, the outcome and, for a refusal, its `code` and each field issue's `path`, `rule` and `params` — never a submitted value or an English message. Read it once, in the next page's `load`:

```ts
import type { ActionAnswer, AnyAction } from '@ultimat3/action';
import { useActionAnswer } from '@ultimat3/action';

declare const createPost: AnyAction; // the action above

// `load:` of the form page's `defineRoute({ render: 'ssr', … })`
export const load = async (): Promise<{ readonly answer: ActionAnswer | null }> => ({
  answer: useActionAnswer(createPost),
});
// answer: null | { action, outcome: 'success' } | { action, outcome: 'refusal', code, issues, truncated }
```

| Rule | Why |
|---|---|
| read in `load`, never in a component | the read clears the cookie, and a header after the first flush is `X_STREAM_ALREADY_FLUSHED` |
| `native.echo: ['title', 'body']` gives a refused form those fields back as `answer.values`, for the page to put in its boxes (`As of 2026-12`) | a browser with no script loses the form with the page it leaves. They travel in the flash cookie: text as sent, never validated; a field too long for it is absent, and a credential's name (`password`, `token`) is never sent back, listed or not |
| `native.shows: ['X_MAIL_UNAVAILABLE']` brings a 5xx back to the form as a refusal, with its code (`As of 2027-01`) | the service behind the action is down, and an error page says that to nobody. Each code is registered and answers 500 or over, else `X_ACTION_ERRORS_INVALID` at `action()`. Every other caller still gets the 5xx, and the monitor and the log hear of it |
| `useActionAnswer(createPost)` answers only that action's outcome — or by name, `useActionAnswer('createPost' satisfies keyof Api['actions'])`, from a page that may not import the action; `useActionAnswer()` any | two forms on one page |
| a cookie that is not one this package wrote reads as `null` | it arrives from the browser: parsed, bounded, never trusted |
| `static` / `isr` pages read `null` | a shared document is rendered as nobody, with no inbound cookie |
| outside a request (the `llms.txt` build runs `load` with none) reads `null`, never `X_NO_REQUEST` | no request, no answer |
| translate on `code` and `issues[].rule` with `t()` | the flash carries no prose, so no locale |
| a field's text reaches its declared type | a form posts text; the route coerces it toward `input` as a query route coerces a query string — `ok=on` is `true` for `t.boolean`, `count=7` is `7`, one value fills a `t.array`, the last of a repeated scalar wins (a hidden `false` before its checkbox). A field-path name fills a nested object input: `<input name="route.mode">` is `route: { mode }` where `input` declares `route` a `t.object`, at any depth; a dotted name no object claims stays as sent. A JSON body is never coerced. `As of 2026-12` |
| field values are not carried back | a password or a card number does not belong in a cookie; the form re-renders empty, or the page keeps a draft |
| `ctx.submission?.id` in `handle`, `refusal.submission` in `native.refusal`, `useSubmissionId()` on the page | the same id the redirect carries and the flash cookie ends in when the post lands on a path on this site (a landing on another origin carries neither, so only the handler and `native.refusal` see the id), `As of 2026-12` (#1576): key app state that rides with a submission (a short-lived sealed echo of what was typed, say) to it, and the page that `?x_answer=` names reads its own, never another tab's. `ctx.submission` is absent, as a key, for a JSON, MCP or job call and for a direct call; it is set only on a browser's own form post to an action declaring `native`, and a child scope inside `handle` keeps it. `refusal.submission` is set for every refusal, including one by the input schema, which runs no handler. `useSubmissionId()` returns the id the URL names, or `null` (no id, not an id's shape, no request); it reads and clears nothing, so ask as often as needed. Like `useActionAnswer` it needs the request's own context: inside a scope derived from it (`withChildContext`) it is `X_NO_REQUEST`, not `null`. Nothing proves the framework minted a URL's id: state keyed to it is a hint, not an authenticated fact |

### One submission per rendered form

With no script on the page, a double click on a submit button sends the form twice. Give the form a key and the two are one submission:

```tsx
// app/posts/new/page.tsx
import { derivePath, useFormKey } from '@ultimat3/action';
import { FORM_KEY_FIELD } from '@ultimat3/core/page';
import { t } from '@ultimat3/i18n';

// `load:` of the page's `defineRoute({ render: 'ssr', … })`
export const load = async (): Promise<{ readonly formKey: string | null }> => ({
  formKey: useFormKey(),
});

export const NewPost = (props: { readonly data: { readonly formKey: string | null } }) => (
  <form method="post" action={derivePath('createPost').path}>
    <input type="hidden" name={FORM_KEY_FIELD} value={props.data.formKey ?? ''} />
    <input name="title" aria-label={t('posts.titleLabel')} required />
    <button type="submit">{t('posts.create')}</button>
  </form>
);
```

| The form is posted again | Answer |
|---|---|
| while the first post is still running | waits for it, then lands where it landed. Never `X_IDEMPOTENCY_CONFLICT` |
| within 10 seconds after the first was accepted, unchanged | the same `303`; nothing runs |
| later than that, unchanged (Back, and send again) | runs. By then it is a person's new post: a card that was fixed, a post published again after it was withdrawn |
| edited | runs: other content is another submission |
| after a refusal, a 5xx or a timeout that wrote nothing | runs |
| from a second tab, or the page loaded again | runs: each render has its own key |
| after the first write changed who may post (published the draft, used up the grant, moved the person to the org it made) | the same `303`. It is answered before the policy, and holds only the address the first post was sent to: that page runs its own policy |
| after the person switched to another org in another tab | runs, in that org. The one exception: they switched, and sent the same page again, while the first post was still running. That is taken for a copy, for a first post that makes an org and moves them there looks the same |

In doubt both run, as with no key. An identical post from the same page is taken for a copy in two spans only: while the first one runs, and for 10 seconds after it. The browser shows the answer to its LAST post, so after a double click the page that opens reads `repeated: true`:

```ts
import { type AnyAction, useActionAnswer } from '@ultimat3/action';

declare const createPost: AnyAction; // the action the form posts to

// in the `load:` of the page the form lands on
export const load = async () => {
  const answer = useActionAnswer(createPost);
  return {
    saved: answer?.outcome === 'success',
    // Say "already received" here, or treat it as any success. Nothing in the framework shows it.
    alreadyReceived: answer?.outcome === 'success' && answer.repeated === true,
  };
};
```

| Rule | Why |
|---|---|
| the action needs a `native:` answer, and no `idempotent: true` | what is kept is where the post landed. The key is the `Idempotency-Key` of a client that cannot set a header, in the same store; a post that sends the header uses the header alone |
| call `useFormKey()` in `load`, once: one key serves every form on the page (the invite page `x g invite` writes does) | for an anonymous visitor it sets a cookie (`__Host-x_form`, random, `HttpOnly`, for the browser session), and a header after the first flush is `X_STREAM_ALREADY_FLUSHED` |
| only a key this app made counts | it carries the app's own mark (its signing secret, `ULTIMATE_CURSOR_SECRET`). An invented one, or one from before that secret rotated, is ignored: the form is sent, unprotected |
| a key names nobody's answer by itself | the member, or the anonymous browser's cookie, is part of the record: two visitors handed one page each get their own. The cookie also makes an anonymous page `private`, so a CDN no longer holds it |
| `null` on a `static` or `isr` page, and the server log says so (`action.form-key.shared-document`) | one document for every visitor. The form works, unprotected; make the page `ssr`. Never bake a row id into such a page instead: every visitor would send the same one |
| leave the key out of a form a person sends twice on purpose from one page ("+1", "add another") | the same content within 10 seconds is a copy, and writes nothing |
| **upgrade in one deploy, add the field in the next** | a pod still on the release before refuses the hidden field as undeclared (`X_INPUT_INVALID`), and the visitor cannot see why. The same after a rollback |
| not covered: an answer that sets a cookie or a header of its own (sign-in, sign-up, sign-out), a `download`, a landing on another origin | landing there again would not say all the first answer said. The copy waits its turn, then runs. For a sign-up, a unique column is still what refuses the second. Where the first renewed the session (an accepted invite), the copy finds it over and the person is signed out: [Known Gaps](Known-Gaps) |
| not covered either: a landing with a `#fragment`, a query member named as a credential or a signature (`token`, `x-sig`), at any depth (`?next=/reset?token=…`) | the address rests in `x_idempotency` for a day. A secret in the PATH (`/reset/abc`) or under an innocent name (`?code=abc`) is not recognised, and does rest there: do not land on one |
| a copy writes no `audit` record and spends no rate limit or meter | nothing was attempted. At most 4 copies of one post wait in a process; the rest run as if they had no key, so a flood meets the limit |
| several web processes: nothing to do with a database | the boot installs the Postgres store whatever `configureIdempotency` says. `configureIdempotency({ scope: 'shared' })` makes a boot without one an error (`X_IDEMPOTENCY_NOT_SHARED`); `x new` leaves it as a comment in `apps/web/server.ts`. With no database each process keeps its own records, and a copy that reaches another one runs |
| a store of your own needs `endLost` | without it the form of a killed process would be held for a day, so the key changes nothing and the log says so once (`action.form-key.store-unfit`) |

One small row is kept per accepted post for the idempotency window (24 h), and none for a refused one. A form left open longer than that still sends. If the process running a post is killed, the form is held until the run could no longer be going: the run ceiling plus 15 seconds, 75 s by default. Until then each press waits and ends in the request deadline's 504; the first one after it runs. `As of 2026-12`.

| Two writes can still happen when | What prevents it |
|---|---|
| the database takes the write and then refuses to record it (it fell over between the two). The visitor lands; a press 75 seconds later finds no accepted post, and runs | a unique column on what must exist once |
| a handler ignores `ctx.signal` and writes after the form was given up on, 75 seconds after it began | `withTransaction` around the write: past the ceiling its statements are refused |

### A file instead of a page

Something shown once — recovery codes after `enrolTotp` — is saved by posting a form, with scripting off and no `data:` URL (`safeUrl` refuses one). Declare `download` beside `success`: a successful native post is answered with the output as a text file, or, when `download` answers `undefined`, lands on `success(output)` exactly as without it.

```ts
import { action, t } from '@ultimat3/action';
import type { Ctx } from '@ultimat3/core';
import { can } from '@ultimat3/policy';

declare function codesShownOnce(ctx: Ctx): Promise<string[]>; // the app's own

export const recoveryCodesFile = action({
  input: t.object({}),
  output: t.object({ codes: t.array(t.string) }),
  policy: can('account:security'),
  errors: [],
  native: {
    success: () => '/settings/security', // where the post lands when download answers undefined
    download: ({ codes }) => ({
      filename: 'recovery-codes.txt',
      type: 'text/plain',
      body: `${codes.join('\n')}\n`,
    }),
    refusal: () => '/settings/security', // omitted: back to the form's own page
  },
  handle: async ({ ctx }) => ({ codes: await codesShownOnce(ctx) }),
});
```

```tsx
// app/settings/security/page.tsx — a native form, no island: the browser saves the file
import { derivePath } from '@ultimat3/action';
import { t } from '@ultimat3/i18n';

export const SaveCodes = () => (
  <form method="post" action={derivePath('recoveryCodesFile').path}>
    <button type="submit">{t('security.codes.save')}</button>
  </form>
);
```

| Caller | Answer |
|---|---|
| a browser form POST (as above, the client router's submit included), succeeded, `download(output)` a file | `200`, `content-type: <type>; charset=utf-8`, `content-disposition: attachment; filename="<ascii>"; filename*=UTF-8''<exact>`, `cache-control: no-store`, `x-content-type-options: nosniff`, `content-security-policy: default-src 'none'; sandbox`, `referrer-policy: no-referrer`. No redirect, no `?x_answer=`, no flash cookie. A `setRedirect()` inside `handle` still wins, as for `success`. The client router saves the bytes it received under that name, never posting again |
| the same POST, succeeded, `download(output)` `undefined` | `303` to `success(output)` with the flash, as without `download` |
| the same POST, refused | as without `download`: `303` to `refusal(refusal)` or the form's page, with the flash |
| a request that is not a native form post — a `fetch` of JSON, the typed client, `rpc()`, MCP, `.job()`, a direct call | the output as data; `download` is never run. A `fetch` that sends a form body and accepts `text/html` IS a native form post, and gets the file |

| Rule | Detail |
|---|---|
| `type` | one of `NATIVE_DOWNLOAD_TYPES`: `text/plain`, `text/csv`, `text/markdown` — text a browser saves, never one it renders or runs |
| `body` | a string, at most `NATIVE_DOWNLOAD_MAX_BYTES` (1 MiB) as UTF-8; a lone surrogate is sent as U+FFFD |
| `filename` | neutralised, never refused: path separators, quotes, `;:*?<>\|`, control and format characters (CR/LF, a bidi override) and lone surrogates become `_`; leading dots and spaces and trailing ones are dropped; past 120 characters the stem is cut and an extension of at most 16 characters, its dot included, kept (a longer tail is cut as part of the stem), and the cut name trimmed again; nothing left is `download.txt` / `.csv` / `.md` |
| a file it will not send | another `type`, a body that is not a string or is too large: `X_ACTION_DOWNLOAD_INVALID`, a 500. `download` runs after the write committed, so keep it a pure function of the output |

`As of 2026-12`.

**Enforced.** The `manifest` step of `x verify` reads every component under `apps/*/{app,site,shared}/` (`page.tsx` alone until 2026-12; a test and an island excepted) for a `<form method="post">` whose `action` names an action — a literal path, `derivePath(name).path`, `actionHttpPath(name, …).path`, or a `const` in the same file holding one — and reports one with no `native` whose handler reaches no `setRedirect()` (followed by name through the app's own files, eight names deep) as `X_NATIVE_FORM_UNANSWERED`, the `file:line` and the fix. On `main` it is a **warning** — listed under the step's `warnings` in `--json`, the step stays green — because refusing it would turn an app's gate red between two minors (`X_BREAKING_ON_MAIN`); the refusal is planned for `next`. `As of 2026-12`.

## The fluent surface

Every projection this package owns is a method on the action — `publishPost.openapi()`, never `toOpenApiOperation(publishPost)`. The MCP tool is the exception by tier: `@ultimat3/mcp`'s one projection, `toolFrom(publishPost)` (`As of 25.0.0` there is no `.tool()`). Exactly four declared fields are lifted onto it as readable properties: `input`, `output`, `policy`, `mcp`. The rest of the declaration is structured metadata, reachable through `describe()` and nowhere else. An action has no `.def`.

| Member | Is | Rule |
|---|---|---|
| `publishPost(input, options?)` | the mutation | parse `input` → load `row` → evaluate `policy` → `handle` → parse `output` |
| `.as(actor, input, options?)` | the same mutation, as someone else | keeps the surrounding context whole — services, clock, locale, trace — and swaps only the actor. `null` is the signed-out caller |
| `.openapi()` | the OpenAPI 3.1 operation | byte-stable; `x verify` diffs it for contract drift |
| `.client({ baseUrl })` | the typed RPC method | derives `POST /api/posts/publish` by string math, so the browser imports no server code |
| `.job()` | the raw action-job projection | exposes `invoke` and a payload-derived idempotency key, not `.enqueue()`; wrap the action in a queueable job below |
| `.contract({ exercise })` | the generated assertions | garbage rejected, anonymous denied, spec present, and the handler run 16 times on generated legal input ([Testing](Testing#the-exercise-assertion)) |
| `.describe()` | the manifest row | `kind`, `name`, `verb`, `resource`, `method`, `path`, `capability`, `input`, `output`, `invalidates`, `idempotent`, `mutator`, `mcp`, `rateLimit` — and the only reader for the declared metadata that is not lifted |
| `.input` `.output` `.policy` `.mcp` | the declaration, lifted | the whole lifted set — readable, and `.mcp` present only when declared. `cache.invalidates`, `rateLimit` and `idempotent` are not properties: read them off `describe()`, where `cache.invalidates` flattens to `invalidates` |

`handle` and `row` — the declaration's two functions — are unreachable by design: neither lifted nor described. The declaration lives in a private store inside `invoke.ts` and `@ultimat3/action` exports no reader for it, so `invoke` is the only thing that can run them — one execution path and one authz path, structurally rather than by convention. A hand-rolled object with `kind: 'action'` is `X_ACTION_FOREIGN`, never a registered action.

Every projection needs the name `defineApi({ actions })` stamps on at boot. It names the export in place, so `import { publishPost }` is the action that projects once the app has booted — there is no second, differently-named twin to remember.

## Six generated artifacts

| # | Artifact | Derived from | Notes |
|---|---|---|---|
| 1 | **HTTP route** | name + `input` | `POST /api/posts/publish` — first word is the verb, the rest is the pluralized resource (the default `pathStyle: 'resource'`); `defineApi({ http: { pathStyle: 'readable' } })` makes it `/api/publish-post`, the kebab-cased name, and `http.path` pins one. Body parsed by `input`, errors are `UltimateError` JSON |
| 2 | **OpenAPI operation** | `input` + `output` + `mcp.description` | `publishPost.openapi()`, emitted into `x.manifest.json` and `openapi.json`; contract diff runs in `x verify` |
| 3 | **Typed client function** | `input` + `output` | one map-wide client, `export const client = rpc<Api['actions']>({ baseUrl })`, then `await client.publishPost({ postId })` in `app/`; or `publishPost.client({ baseUrl })` for a single method. `rpc` is the only name for the map-wide client — no `createClient` alias, no fetch, no codegen step to remember. `x new` writes it as `apps/web/shared/browser-client.ts` (`browserClient`, beside `browserQueries`); it typechecks at any app size (pinned at 300 actions in 100 modules). **`rpc` and `queryClient` do not reach a mount**: under `baseUrl: '…/v1'` they derive `/v1/api/…` and a valid token answers 404. A machine caller uses the mount's OpenAPI document |
| 4 | **Raw action-job projection** | the whole declaration | `publishPost.job()` exposes a namespaced name, an `idempotencyKey` from the payload, and an `invoke` for the same handler. It is not queueable; use the bridge below |
| 5 | **MCP tool** | `mcp` + `input` + `policy` | `toolFrom(publishPost)` from `@ultimat3/mcp` — one tool named `publishPost` per exposed action, exactly the `tools/list` entry, JSON Schema from `input`, every call through this action's `invoke` (authz unchanged) |
| 6 | **Test** | `input` + `policy` + `handle` | `publishPost.contract({ exercise })`, handed `apps/web/exercise.ts`'s export, where `x g` declares its entry — schema round-trip, a denial test per policy branch, and the handler on generated legal input, generated green, not as a `TODO` |

**Queue an action.** `registerJobs` rejects a raw `.job()` projection supplied as a job export with `X_ACTION_JOB_UNBRIDGED`. The generic bridge is `agentJob(action, { name, tenant, retry })` from `@ultimat3/ai`. The app supplies the durable name, tenant and retry policy. The bridge uses the wrapped action's input schema.

The `publishPost` policy above checks `post:publish` and ownership. `agentJob(publishPost, { name, tenant, retry })` alone runs as the anonymous worker, not the requester, and `postId` and `notify` do not identify that requester. Instead, bridge a wrapper action that takes the original publish input plus the requester member ID and delegates to `publishPost`. When enqueueing, derive the member ID on the server from the authenticated requester, never from a client field. Pass an `actor` resolver that reloads that member within the job's tenant and returns their actor on every attempt. The app does the lookup; `publishPost` checks the resolved actor against its policy. Register the wrapper action as `publishPostForRequester` alongside the returned job in the app's `defineApi({ actions: { publishPost, publishPostForRequester }, jobs: { publishPostLater } })`: the bridge needs the wrapper's registered name for its `.job()` projection. Then call `await publishPostLater.enqueue(input)` on the server with the requester ID included. See [`agentJob()` and acting for a user](Agents#agentjob--an-agent-as-durable-background-work).

Alternatively, declare a `job()` from `@ultimat3/jobs`, register its export the same way, and enqueue that job. In `run`, call the projection's `invoke`; read `.job()` lazily after boot, not at module scope. If the job acts for a user, reload the user within the job's tenant on every attempt and invoke the action as that actor so its policy re-authorizes the call.

**A client for code that cannot import the app.** `rpc` needs the app's action types, so a customer's TypeScript never had one. `x client customer --out <dir>` compiles the committed `openapi.json` (or a bearer mount's own document, `--mount /v1`) into `index.ts` + `types.ts` with no import beyond the platform: `createClient({ baseUrl, headers })`, one method per `operationId`, a non-2xx as `ProblemError`, and `refusalOf(error, 'publishPost')` narrowing to the codes that operation declares under `errors:`. The calling direction is `x client vendor <name>` — `outbound()` and `t` schemas from a third party's document. One compiler for both, never a second way: [CLI reference](CLI-Reference-Tools#x-client). `As of 2026-11`.

**A bulk endpoint is one action.** `hive({ member, split, onMemberError })` (`@ultimat3/ai`) runs `member` once per item under its own policy and answers per-item outcomes — `{ index, status: 'ok' | 'failed', … }` — so a bulk operation is in OpenAPI, the typed client, the customer client and MCP by construction, with no batch route to hand-write.

Plus cache invalidation: `cache.invalidates` fans out to request memo, in-process LRU (all instances, over NATS), Redis, ISR pages, and the CDN purge webhook in one hop ([Caching and invalidation](Caching-And-Invalidation)).

There is **one execution path**. HTTP, MCP, jobs, and direct server calls differ only in the surface they declare, which selects how a denial is rendered — never whether authz runs and never how input is validated.

## The API as a whole — `defineApi({ http, openapi })`

`As of 22.6.0`. Declared once, beside the primitives, and read by the boot and `x manifest`:

| Key | Effect |
|---|---|
| `http.pathStyle` | `'resource'` (default — every existing URL stays) or `'readable'`: `signIn` → `/api/sign-in`, `health` → `/api/health`. A browser states nothing: the server stamps a non-default style into every document (`<meta name="ultimate-path-style">`) and `rpc({ baseUrl: '' })`, `useMutation` and the outbox replay derive under it. A caller with no document — a script, another service — passes `rpc({ baseUrl, pathStyle: 'readable' })`; the wrong one is answered 404 `X_CONTRACT_DRIFT` naming the style served and the action's real path, never a bare `X_ROUTE_NOT_FOUND`. The module scan evaluates `apps/web/api/index.ts` first, so a module-level `derivePath(name)` anywhere else sees the declared style; one evaluated earlier (inside the index's own imports) is refused at the declaration, `X_ACTION_PATH_DERIVED_EARLY` — derive inside the function that uses it |
| `http.mounts[]` | `{ prefix: '/v1', scopes, resolveToken, rateLimit?, openapi?, tenant? }` — a second door onto a cut of the same routes. Only `Authorization: Bearer` authenticates there (a session cookie reaches nothing, so no CSRF proof is needed); a primitive outside the token's scopes answers **404** like MCP's unknown tool; no/invalid token **401** with `WWW-Authenticate: Bearer`; a per-token `rateLimit` answers `RateLimit-*` and **429** + `Retry-After`, and it **replaces** the `default` bucket on the mount's routes (no `rateLimit`, `default` stands; a route's own bucket and the tenant allowance still apply). A `Link: rel="successor-version"` names the mounted path, and is dropped when the successor is outside this token's cut. `scopes` is the map `defineAppMcp` takes; `resolveToken` the same resolver. `/api/create-case` → `/v1/create-case`, `/_x/query/case-list` → `GET /v1/case-list` |
| `http.mounts[].tenant` | `{ arg, resolve, list }` — the shape `defineAppMcp({ tenant })` takes, with MCP's three outcomes. The token resolves to a person; every call to a mounted primitive names its tenant in the query string, `?org=org_a`, read after the per-token allowance (an exhausted token is **429** before its tenant is read) and before the pipeline's tenant-aware rate limit, the body and the policy, never from the body; `resolve({ person, value })`'s actor is the caller, so policy, the tenant allowance and a meter see one org per call. None named: **400** `X_BEARER_TENANT_REQUIRED`, fix `GET /v1/tenants`. One the person is not in: the **404** a primitive outside the token's scopes gets, byte for byte. `resolve` threw the app's own 4xx other than 404 (`defineError({ status: 402 })`, for a member who may not act now): that refusal, with its own status (`As of 2026-12`). Any other throw, or no actor: **500** `X_BEARER_TENANT_UNRESOLVED`. `GET <prefix>/tenants` answers `{ tenants }` from `list({ person })` to any valid token, and is the exception: no scope, no tenant; a listed value that `isTenantValue` (`@ultimat3/http`) refuses — not a string, empty, over 256 characters (code points), or holding a lone surrogate — is **500** `X_BEARER_TENANT_LIST_INVALID`. A successor link keeps the tenant the call named. The mount's document requires the parameter on every primitive operation (keeping a read's own schema for it) and adds the `tenants` path beside any operation already there. `As of 2026-11-23` |
| `http.mounts[].openapi` | a file (`'openapi.v1.json'`) `x manifest` writes with only the cut, bearer-secured; `x verify` refuses it stale or missing. Each operation's `security` is `[{ bearer: ['<its scope>'] }]` — the one scope of `scopes` that names it (also `x-ultimate.scope`) — and `components.securitySchemes.bearer` lists every scope with the operations it unlocks, in its `description` and as `x-ultimate.scopes` (`{ scope: [names] }`). `As of 22.12`; before, every operation said `bearer: []` |
| `openapi` | `{ title, version, description, servers, sessionCookie }` — any key makes `openapi.json` complete: `info`, `servers`, `securitySchemes` (`cookie`, plus `bearer` with a mount), `401` + `429` (with `Retry-After`) on every operation its route authenticates, `RateLimit-*` on rate-limited ones. Absent, the bytes are unchanged |

## One authz system

`policy` is evaluated for the HTTP call, the typed client call, the job execution, the MCP tool call, and the live-query subscription — the same function, the same actor resolution, the same denial error.

> **Two authz systems is how every Meteor-like framework died.** Meteor had `allow`/`deny` rules for the client sync path and plain method bodies for the server path; the two drifted, and the drift *was* the security model. Anything that lets an agent expose data through a second door — a "public" MCP tool, an "internal" RPC, a sync rule table — is a rejected design, not a config option.

Rejected by that rule: an MCP-specific permission table, a "trusted tool" mode, a broad-rights service account for agents, and an internal RPC surface that skips `policy`. Details in [Policies and authz](Policies-And-Authz).

## `action` must never

- read the request object, headers, or cookies directly — actor and tenant come from `ctx`.
  One exception is a caller whose credential is a **signature over the raw body** — a signed
  upload. `useRequestBodyBytes()` from `@ultimat3/http` returns the exact bytes the body was
  parsed from (the same size-capped, cached read). Off HTTP (a job, MCP) it is `X_NO_REQUEST`.
  A vendor's **webhook** never comes through an action: the input schema answers 400/422 before
  the signature is checked, and `application/xml`, `application/octet-stream` or no content type
  is `X_BODY_INVALID` with the handler never reached. The one door is `webhookReceiver()`
  ([Jobs and workflows](Jobs-And-Workflows#inbound-webhooks))
- render, redirect, or return HTML
- perform its own authorization inside `handle` — that belongs in `policy`
- do slow work inline — enqueue a `job`
- share a file with another primitive — one per file, in the feature's `actions/`

Logic lives in `service.ts`; `actions/` holds declarations. An action whose `handle` is more than a few lines of orchestration is a service waiting to be extracted.

## `mutator` — action + optimistic twin

Same declaration surface as `action`, plus a local half that runs client-side against the local store while the server call is in flight.

```ts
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

| Aspect | Rule |
|---|---|
| Projects to | everything `action` does, plus a local-store transaction and a rebase entry |
| Owns | conflict strategy: `'server-wins'`, `'last-write-wins'`, or `custom(merge)` |
| Authz | the `server` half carries the policy; the `local` half is presentation only and never a security boundary |
| Idempotency | `idempotent: true` is required — a compile error, and `X_MUTATOR_NOT_IDEMPOTENT` at declaration. The client replays a mutator's write under one `Idempotency-Key` (a retry, the offline queue draining), and the replay answers the first result instead of running `server` again |
| Never | let `local` do I/O, randomness, or `Date.now()` |

**Replayability rule:** `local` is re-executed on every rebase — after each server confirmation, on reconnect, and when a conflicting remote write arrives. It must be a pure function of `(tx, input)`. I/O, `Math.random()`, `crypto.randomUUID()`, or a wall-clock read makes the local timeline diverge from the server's, and the divergence surfaces as flicker, then as wrong data. Ids and timestamps come from the input, generated once at call time. Tier 3 local-first (`persist: true`) has **not shipped**, `As of 2026-08`; mutators work today at realtime tiers 1–2 ([Realtime](Realtime)).

## Errors

| Code | When | Fix |
|---|---|---|
| `X_ACTION_POLICY_MISSING` | an action registered without `policy` | add `policy: can('<resource>:<verb>')` (a permission `definePermissions()` declares, never the action's name) or `policy: allow('public')` to the declaration |
| `X_ACTION_DUPLICATE` | two actions share an export name | rename one — names are globally unique |
| `X_INPUT_INVALID` | body fails the `input` schema — including a string (or a `t.record` key) carrying U+0000, which every string-backed `t` refuses because Postgres `text`/`jsonb` cannot store it. Tabs, newlines and the other C0 controls are accepted. `As of 2026-09-29` | `x actions show <name> --json` prints the expected schema |
| `X_FORBIDDEN` | the policy said no — one code for the direct call, the HTTP 403 and the MCP tool error | grant the capability, or call as an actor who has it |
| `X_UNAUTHENTICATED` | no session; anonymous actor hit a policy needing one (401) | sign in, or send a valid token |
| `X_IDEMPOTENCY_CONFLICT` | key reused with a different payload, or still in flight: the problem document's `meta.reason` says `payload-mismatch` or `in-flight` | send a fresh `Idempotency-Key`, or retry after the first settles |
| `X_IDEMPOTENT_REPLAY_REDACTED` | a replay of an answer whose secret-named field (`isRedactedKey`, or a `Secret`) was stored as `[redacted]` — the first call ran, its answer is not kept in plaintext (409) | read the effect with a query; a new `Idempotency-Key` runs the call again |
| `X_IDEMPOTENCY_OUTPUT_UNSERIALIZABLE` | a keyed handler's answer holds a value JSON has no form for (a `bigint`), so no retry could replay it. The handler ran, and a retry replays this refusal | return JSON from `handle`: `String(id)` for a `bigint`, then send a fresh `Idempotency-Key` |
| `X_IDEMPOTENCY_REPLAYED_FAILURE` | the first attempt under this key failed with no code of its own, or its process was killed before it recorded an outcome: it may have committed, and is never run again under the key (500, `x-ultimate-replayed: 1`) | read whether its write landed, then send a fresh `Idempotency-Key`. A check that may refuse before anything is done goes in [`idempotencyRelease`](#retry-a-pre-effect-refusal), which frees the key |
| `X_IDEMPOTENCY_RESERVATION_LOST` | an idempotent action inside a transaction outlived the request deadline and a retry took its key; its transaction rolls back (409) | resend with the same `Idempotency-Key` |
| `X_ACTION_ERRORS_INVALID` | an `errors:` entry is not `X_SCREAMING_SNAKE`, has no registered 4xx status, or repeats; or a `native.shows` entry has no registered 5xx status, or repeats | `defineError({ code, status })` first and import it, then list it once |
| `X_ERROR_UNDECLARED` | a test or dev run threw a 4xx code outside `errors:`, or `.contract()`'s scan found one | add `'<CODE>'` to `errors:`, or stop throwing it there |
| `X_MUTATOR_NOT_IDEMPOTENT` | a `mutator` declared without `idempotent: true` | add `idempotent: true` to the definition |
| `X_CONTRACT_DRIFT` | client build id ≠ server build id, or a breaking published-contract change | reload the client / bump the action version |
| `X_TENANCY_UNSCOPED` | a query inside `handle` had no tenant predicate | scope it through the repo, never raw SQL |
| `X_BOUNDARY_VIOLATION` | action declared outside `api/` or `<feature>/actions/` | move the file, or `x fix boundary <file>` |
| `X_LAYOUT_SIBLING_MODULE` | a module `actions.ts` beside the directory `actions/` | move each declaration to `actions/<name>.ts`, then delete the file |

```
X_ACTION_POLICY_MISSING: action registered without a policy
  cause: action "publishPost" was registered without a policy
  fix:   add `policy: can('publishPost')` to the action definition in the file that exports it
```

Every code carries the same `{ code, cause, fix, docs }` in the terminal, the dev overlay, the HTTP body, `--json`, and the MCP tool error. Full list: [Error codes](Error-Codes).

A handler's OWN refusals are app codes, each declared once with `defineError` from
`@ultimat3/core/page` (the barrel carries the framework's titles into every island that throws one)
— the title, the status the HTTP projection answers and the class `handle` throws:

```ts
import { defineError } from '@ultimat3/core/page';

export const PostNotFound = defineError<string>({
  code: 'X_POST_NOT_FOUND',
  title: "no such post in the actor's organisation",
  status: 404,
  cause: (ref) => `no post ${ref} in the actor's organisation`,
  fix: 'x queries list --json, then pass an id the post read returns',
});

// in handle: throw new PostNotFound(input.postId);
```

A code with no status answers 500 and hides its cause from the caller; `offSocket: true` declares a
code no response carries. `guards/error-declared.ts` refuses a handwritten `UltimateError` subclass.

### A refusal on purpose: `routineRefusal()`

A breaker is open, a partner is closed for an hour: the write is refused before anything was done, and
the caller is told when to come back. Say so where you throw it. `As of 33.5`.

```ts
import { defineError } from '@ultimat3/core/page';
import { routineRefusal } from '@ultimat3/http';

const PartnerClosed = defineError<{ readonly retryAfterSeconds: number }>({
  code: 'X_PARTNER_CLOSED',
  title: 'the partner takes nothing right now',
  status: 503,
  cause: 'the breaker for this partner is open, so nothing was sent',
  fix: 'send the request again after Retry-After',
  meta: ({ retryAfterSeconds }) => ({ retryAfterSeconds }),
});

// in handle:
throw routineRefusal(new PartnerClosed({ retryAfterSeconds: 30 }));
```

| A 503 with `meta.retryAfterSeconds` | As thrown | Through `routineRefusal()` |
|---|---|---|
| answer | 503 and `Retry-After: 30` | the same |
| log line | `error` | `warn` |
| error monitor | one event | the same |

With no `retryAfterSeconds`, or with any other 5xx, the mark changes nothing.

### Declared refusals (`errors:`)

`errors: [PostNotFound.code, 'X_FORBIDDEN']` names the 4xx codes a caller may branch on. Import
the class and list its `.code`: the import is what registers the status before the list is
checked. Judged at the one place a handler runs: a throw out of `handle` or `row` only — the
policy, the parse, the rate limit and idempotency sit outside, so `X_FORBIDDEN` from the policy or
`X_INPUT_INVALID` is never judged.

| Thrown out of `handle`/`row` | Test, development | Production (or no environment named) |
|---|---|---|
| a listed code | itself | itself |
| a 4xx code not listed | `X_ERROR_UNDECLARED`, the original as `sourceError`, the fix naming the code to add | itself, `logger.warn` + `undeclared_errors_total{primitive,name,code}` |
| a 5xx, a statusless code, `X_ABORTED`, `X_DRAINING`, a non-coded throw | itself | itself |

- **OpenAPI**: each code joins `responses[status]`. A status only the list answers narrows
  `Problem.type` to an enum of `urn:ultimate:error:<CODE>`; a status the framework already answers
  (`400`, `403`, `409`) keeps its open `Problem` and names the code in its description. Both carry
  `x-ultimate-errors: [<codes>]`. Undeclared, the document's bytes are unchanged.
- **`.contract()`** gains one assertion: a code literal or a `defineError` class in `handle`'s or
  `row`'s own source, 4xx and outside the list, fails it. First hop only — a code thrown behind a
  helper is judged when a test reaches it (the generated exercise runs included). A path nothing
  reaches stays unjudged; a class imported under another name is missed by the scan.
- **MCP and the in-app agent's tool**: the description ends `Declared refusals: <codes>.`
- **Nested `invoke`**: an inner action's declared refusal is the outer's to declare too — the
  outer's caller receives it.
- **`x.manifest.json`**: `errors` on the action's fact; removing a code is breaking, adding one additive.


## Introspection

```
$ x actions list --json
{"ok":true,"command":"actions","summary":"1 action","findings":[],
 "data":[{"kind":"action","mutator":false,"name":"publishPost","verb":"publish",
   "resource":"posts","method":"POST","path":"/api/posts/publish",
   "capability":"post:publish", …}]}
```

Both subcommands emit the same `describe()` row — `list` one per action, `show` the named one. It is exactly what `publishPost.describe()` returns in process, so the CLI has no private view of a primitive:

```
$ x actions show publishPost --json
{"ok":true,"command":"actions","summary":"action publishPost","findings":[],
 "data":{"kind":"action","mutator":false,"name":"publishPost","verb":"publish",
  "resource":"posts","method":"POST","path":"/api/posts/publish",
  "capability":"post:publish",
  "input":{"type":"object","required":["postId"],
    "properties":{"postId":{"type":"string","format":"uuid"},
                  "notify":{"type":"boolean","default":true}}},
  "output":{"$ref":"#/components/schemas/PostView"},
  "invalidates":["feed","post"],"idempotent":false,
  "mcp":{"expose":true,"tool":"publishPost","description":"Publish a draft post"},
  "rateLimit":null}}
```

`invalidates` is sorted and de-duplicated, so descriptor output never depends on declaration order — a diffable contract. `mutator` is `true` only for a `mutator()` declaration; `kind` stays `"action"` for both, which is why the flag is a field of its own and not a second `kind`. The same data is the MCP `actions.describe` tool (actions and queries in one call) and the `/_x` **Routes** panel.

## Generated contract test

Emitted with the action, and green on the first run: it pins the invariant the action owns — a non-owner is denied — rather than a `TODO` someone has to notice.

```ts
// contract test — generated with the action
import { type Action, t } from '@ultimat3/action';
import { testActor } from '@ultimat3/policy';
import { contractTest, expect } from '@ultimat3/testing';

const PostView = t.object({ id: t.uuid, orgId: t.uuid, title: t.string });
const PublishPostInput = t.object({ postId: t.uuid });
declare const publishPost: Action<typeof PublishPostInput, typeof PostView>;
declare const postId: string;

// Named here because this file does not boot the app; at boot `defineApi` stamps the same name.
const target = publishPost.named('publishPost');

// Holds the grant, wrong org: a denial here is the policy deciding, not the permission check.
const outsider = testActor('outsider', {
  orgId: '00000000-0000-4000-8000-000000000009',
  permissions: ['post:publish'],
}).actor;

contractTest('publishPost denies a foreign org', async () => {
  const denied = await target.as(outsider, { postId }).catch((error: unknown) => error);
  expect(denied).toBeUltimateError('X_FORBIDDEN');
});
```

Runs against a cloned Postgres (`CREATE DATABASE … TEMPLATE`), never a mock. `x test contract` asserts the input/output schema round-trip, one denial per policy branch, and that the emitted OpenAPI operation plus MCP tool shape still match the declaration. See [Testing](Testing).
