# @ultimat3/action ⚡

One declaration → six artifacts. Five are projected here; the MCP tool is `@ultimat3/mcp`'s
(tier 4), from the same declaration.

`bun add @ultimat3/action` · guide: [Actions](https://github.com/developerz-ai/ultimate/wiki/Actions)

| # | Artifact | Reach it with | Guarantees |
|---|---|---|---|
| 1 | HTTP route `POST /api/<resource>/<verb>` | `toRoute(publishPost)` — the server mounts it | policy + validation + idempotency + invalidation, non-optional |
| 2 | OpenAPI 3.1 operation + document | `publishPost.openapi()` / `buildOpenApi()` | byte-stable output, diffed by `x verify` |
| 3 | Typed RPC client | `publishPost.client({ baseUrl })` / `rpc<Api['actions']>()` | server typo = compile error in Solid |
| 4 | MCP tool | `toolFrom(publishPost)` from `@ultimat3/mcp` — what `tools/list` serves | *identical* policy evaluation to the route: it calls this package's `invoke` with `surface: 'mcp'` |
| 5 | Job handle | `publishPost.job()` | enqueue durable work, no rewrite |
| 6 | Contract tests | `publishPost.contract({ exercise: { actor } })` | garbage rejected, anonymous denied, spec present, the handler survives generated legal input |

## The fluent surface

An action carries its own projections, so app code never reaches through `.def` and
never imports a projection function:

```ts
import { type Actor } from '@ultimat3/core';
import { type Action, t } from '@ultimat3/action';

declare const actor: Actor;
declare const postId: string;
declare const baseUrl: string;
const PostView = t.object({ id: t.uuid, orgId: t.uuid, title: t.string });
const PublishPostInput = t.object({ postId: t.uuid });
declare const publishPost: Action<typeof PublishPostInput, typeof PostView>;

publishPost.input                              // the declared input schema
publishPost.output                             // the declared output schema
publishPost.policy                             // the one policy object
publishPost.mcp                                // { expose, description }, as declared
await publishPost.as(actor, { postId })        // run as someone, one execution path
publishPost.openapi()                          // OpenAPI operation
publishPost.client({ baseUrl })                // typed RPC method
publishPost.job()                              // durable-work handle
publishPost.contract({ exercise: { actor } }) // the four generated assertions
```

There is no `.tool()` (`As of 25.0.0`): it was a second MCP projection built a tier below the
one `@ultimat3/mcp` serves, and the two disagreed. The tool an agent is shown is
`toolFrom(publishPost)`, and its every call lands in this package's `invoke` — the one
policy object, so an MCP call cannot reach a different authz path. `.as()` keeps the
surrounding context whole and swaps only the actor: impersonation, not a second context.

## Declare

`t` is re-exported here — the same object `@ultimat3/schema` exports, so an action file
imports one package for the primitive and its schemas, never two.

```ts
import { action, t } from '@ultimat3/action';
import { can } from '@ultimat3/policy';
import { tag } from '@ultimat3/cache';
import { type JobHandle } from '@ultimat3/jobs';
import { type Actor } from '@ultimat3/core';

declare module '@ultimat3/core' {
  interface CtxServices {
    readonly posts: {
      publish(id: string, tx?: unknown): Promise<{ id: string; orgId: string; title: string }>;
      like(id: string): Promise<{ likeCount: number; likedByMe: boolean }>;
      body(id: string): Promise<string>;
    };
  }
}

declare const notifySubscribers: JobHandle<{ postId: string; orgId: string }>;
declare function ownsPost(actor: Actor | null, postId: string): boolean;
const PostView = t.object({ id: t.uuid, orgId: t.uuid, title: t.string });

export const publishPost = action({
  input:  t.object({ postId: t.uuid, orgId: t.uuid, notify: t.boolean.default(true) }),
  output: PostView,
  policy: can<{ postId: string }>('post:publish', ({ input, actor }) => ownsPost(actor, input.postId)),
  cache:  { invalidates: [tag.post, tag.feed] },
  mcp:    { expose: true, description: 'Publish a draft post' },
  idempotent: true,
  async handle({ input, ctx }) {
    const post = await ctx.posts.publish(input.postId);
    if (input.notify) await notifySubscribers.enqueue({ postId: post.id, orgId: input.orgId });
    return post;
  },
});
```

## Register — one call, at boot

`apps/web/api/index.ts` is the whole API surface. Importing it IS the boot.

```ts
import { action, defineApi, t } from '@ultimat3/action';
import { can } from '@ultimat3/policy';
import { from, query } from '@ultimat3/query';

const Post = t.object({ id: t.uuid, title: t.string });
declare const rows: readonly { readonly id: string; readonly title: string }[];

// In an app each of these is a module namespace, one per feature file:
// `import * as postActions from '../app/posts/actions'`.
const postActions = {
  createPost: action({
    input: t.object({ title: t.string }),
    output: Post,
    policy: can('post:write'),
    handle: async ({ input }) => ({ id: crypto.randomUUID(), title: input.title }),
  }),
};
const postQueries = {
  postFeed: query({
    input: t.object({}),
    policy: can('post:read'),
    sql: () => from('posts', rows).limit(20),
  }),
};

export const api = defineApi({ actions: [postActions], queries: [postQueries] });

export type Api = typeof api; // what `rpc<Api['actions']>` and `queryClient<Api['queries']>` read
```

Six keys, all optional:

| Key | Goes to | Why |
|---|---|---|
| `actions` | the action registry | the primitive |
| `mutators` | the action registry | a mutator IS an action, on the same authz path |
| `llm` | the action registry | `llm()` returns an action, not a ninth primitive |
| `queries` | `@ultimat3/query`'s registry, via core's registrar table | `query` is on this tier, so importing it here would be a build error |
| `jobs` | `@ultimat3/jobs`' registry, the same way | the export name becomes the durable queue key — a job row names the handle, not a counter |
| `tasks` | `@ultimat3/jobs`' registry, the same way | handing a task over is what names its cron after its export |

Jobs register **before** tasks: a task's descriptor lists the jobs it enqueues by name, so the
other order would read the queue keys one boot step before they were assigned. `Api` carries all
four maps back — `api.actions`, `api.queries`, `api.jobs`, `api.tasks` — keyed by the name
registration stamped.

Names come from **export names** — that is what makes the path, the tool name and the
OpenAPI `operationId` derivable everywhere without a second declaration. Registration
stamps the name onto the action the module exported, so the binding you imported is the
one that projects; a projection attempted before boot is `X_ACTION_UNREGISTERED`. Two
features exporting one name collide with `X_ACTION_DUPLICATE` rather than merging, and two
names deriving one route collide with `X_ACTION_PATH_DUPLICATE` — `pluralize` leaves a trailing
`s` alone, so `archiveOrder` and `archiveOrders` are two exports and one `POST /api/orders/archive`.

`registerActions` is what `defineApi` composes for the three action-shaped keys; the other three
go through core's `primitiveRegistrar(kind)`, because this package may not import `@ultimat3/query`
or `@ultimat3/jobs` sideways. It is not on the `.` barrel: `defineApi` is the one path an app has,
and `x`'s module loader imports `registerAction`/`registerActions` from `@ultimat3/action/loader`.
Beside them, test-only: `restoreActions(listActions())` makes the registry exactly what was read,
each action back through `registerAction`'s checks — the rerun seam's writer.

## Call it — `rpc`

```ts
import { type Action, rpc, t } from '@ultimat3/action';

const CreatePost = t.object({ title: t.string });
const Post = t.object({ id: t.uuid, title: t.string });

// In an app this is one line, `import type { Api } from '../api'`: `typeof api`, from `defineApi`.
interface Api {
  readonly actions: { readonly createPost: Action<typeof CreatePost, typeof Post> };
}

export const client = rpc<Api['actions']>({ baseUrl: '/' });

const post = await client.createPost({ title: 'Hello' }); // typed both ways
console.log(post.id);
```

`Api['actions']` is the merged module type, so `client.createPost` is typed from the
declaration with no codegen step — at any app size: `client-scale-pins.ts` compiles the idiom over
300 actions in 100 modules on every `typecheck` (the limit was 47 modules in one list, #534).
`x new` writes this file as `apps/web/shared/browser-client.ts`. `Api` is imported as a **type
only**, which is what keeps a page's module graph free of any edge to a feature's implementation.

Every call dispatches through `@ultimat3/core`'s `clientTransport` — the one browser HTTP function.
It owns credentials, the JSON body, the `Idempotency-Key` header, the principal fence and the
record envelope. The method still resolves to the action's output and nothing else.

### Records — derived from the output schema

An action whose `output:` references an entity row (`posts.$schema`, at any depth — inside an
object, an array, `.nullable()`) answers `{ data, records }` with `x-ultimate-records: 1`, and the
transport adopts `records` into the page's one record store on the way past. There is no
`records:` option: the envelope is derived from the schema, never declared. It is decided **per
action**, from the schema — an output that only *may* carry a row is enveloped even when this call
returned none, so one operation has one wire shape. Every other action's body is byte-identical to
what it was before the envelope existed, and its OpenAPI operation is unchanged; an enveloped one
documents `data`, `records` and `removed`, and the header, generated from the declaration.

### Instants — a `Date` output is a `Date` on the client

An output holding a `Date` (`t.date`, an entity `timestamp()` row) names each one by path in
`x-ultimate-dates`, on the plain and the enveloped 200 alike — `@ultimat3/query`'s rule — and the
typed client hands back the `Date` the output type promises (`As of 2026-11`). The body and the
OpenAPI document are unchanged: a client that ignores the header reads the ISO string it always
read. Each streamed `chunk` and the `done` frame carry their instants on a `dates:` field, which an
SSE reader that does not know it ignores. The header is capped at 1,536 bytes
(`WIRE_DATES_MAX_BYTES`): an answer whose instants need one path each — a `string | Date` column, a
`[label, instant]` tuple — past that is sent with no `x-ultimate-dates` (and no `dates:` line), the
client reads those instants as ISO strings, and the operation is logged once at `warn` as
`http.wire_dates_dropped`. `As of 2026-11-19`.

### Flight control — `clientFlight`, opt-in

Same object as `@ultimat3/query`'s, installed the same way (`rpc({ baseUrl, flight })`), and the
write half is the half made of refusals:

| Rule | Why |
|---|---|
| a mutation **never** joins another mutation | `client.ts` never calls `flight.keyFor`, so there is no dedup path to reach; two writes are two writes |
| a fence bump **never** aborts a write | closing the socket does not un-commit it, it only destroys the one chance this caller had of learning whether it landed. The caller still gets `X_SUPERSEDED` — the answer is retired, the request is not |
| `retry` is honoured only alongside an `idempotencyKey` | a retried POST without one is a second write. Without a key the call is narrowed to a single attempt, silently and by construction |
| the same `Idempotency-Key` rides every attempt | that is what makes the retry a retry rather than a duplicate |

```ts
declare const api: { charge: (input: { orderId: string }, options?: {
  idempotencyKey?: string; retry?: { attempts: number };
}) => Promise<unknown> };
declare const orderId: string;

await api.charge({ orderId }, { idempotencyKey: `charge:${orderId}`, retry: { attempts: 3 } });
```

`clientFlight` is **`@ultimat3/core`'s**, and imported from there — `import {
clientFlight } from '@ultimat3/core'`. It shipped as a byte-identical copy here and in
`@ultimat3/query` (both tier 3, neither may import the other); the copies are gone, and since 25.0.0
so are the re-exports: one value, one import path (`X_HELPER_COPY`, `bun run flight-copies`). The
types `ClientFlight` and `ClientRetry` stay re-exported, because `rpc`'s options name them.

Importing `rpc` alone from this package is **19,671 B** minified for the browser; adding
`clientFlight` (measured through this barrel, before 25.0.0 moved the import to core) is **25,954 B** (`As of 2026-10-01`; `CLAUDE.md` carries the before/after and
what the delta is). `ClientFlight` is a TYPE inside `client.ts` and never a value, which is what
keeps the second number off the first caller's bill.

## Streaming — `stream:`

An action may answer in pieces before it answers. `stream: <chunk schema>` beside an
`async *handle` whose yields are chunks and whose **return** is the output. One route, chosen by
`accept`; no channel, no `EventSource`, no second primitive.

| Caller | Gets |
|---|---|
| `accept: text/event-stream` on its route | `event: chunk` per yield (each parsed by `stream` first), then one `done` (the output) or `error` (the problem document); each `chunk` and the `done` frame carry their instants on a `dates:` field; a fault after the first chunk is recorded as the JSON path's is — monitor (5xx), `hooks.onError`, log line — once; a reader's cancel is not a fault; `x-accel-buffering: no`, never compressed |
| JSON, MCP, `.job()`, `.as()`, a direct call | the generator drained: the output alone, one contract |
| the typed client | `api.sayWords.stream(input)` — an `AsyncGenerator` of chunks whose return is the output, through core's `clientStream` (POST, the page's credentials, the same problem decode). Typed on a stream-declaring method only (`StreamClientMethod`); never retried |
| the handler itself | `chunksRead()` — `true` only while a caller reads the chunks; `llm()` streams its one-attempt turn then, and is the repairing call otherwise |

A refusal before `handle` starts (policy, input, rate limit) is the ordinary problem response, not
a stream. A chunk its schema refuses, or `stream:` beside a handle that is not a generator, is
`X_ACTION_STREAM_INVALID`: one `error` frame, then close. A client that leaves cancels the body and
aborts `ctx.signal`. A client that reads slowly slows the handler: past 64 KiB
unread it waits at its `yield`, and a small answer still finishes with nobody reading. Every typed-client method carries `.stream`, because the name-only `rpc` proxy
cannot see a declaration: +2,064 B per island that uses `rpc` (measured 2026-11-06), and +541 B that
end it with its page (2027-01-01).

**A page that is left ends its streams.** The typed client ends a stream when the browser puts its
page into the back/forward cache (`pagehide`, `persisted`): the connection closes and `ctx.signal`
aborts. Kept, the page kept the stream: a model wrote for nobody, and six over HTTP/1.1 held up the
next navigation. A reader waiting for a chunk gets `X_ABORTED` before the page is put away, so what its
`catch` shows is what somebody coming back sees; one paused between two reads gets it at its next
read, on the page that came back. Nothing is asked again by itself. A call with an `idempotencyKey` to
an action declared `idempotent: true` goes on to its end on the server, and the same call under that
key is answered with its output; on any other action the key changes nothing here. Recipe:
[`wiki/Actions.md`](../../wiki/Actions.md#a-page-that-is-left-ends-its-streams).

## `native:` — a browser form's answer

A `<form method="post">` (scripting off, or the client router's submit) to an action declaring
`native` is answered `303` to `success(output)`, or — refused with a 4xx other than
`X_UNAUTHENTICATED`, which keeps the sign-in redirect — to
`refusal(refusal)`, else a `Referer` on this host. The outcome rides in a one-read flash cookie:
the action, and for a refusal its `code` and each issue's `path`/`rule`/`params`, never a value.
The next page reads it once, in `load`, with `useActionAnswer(action | name?)` — `null` with no
request at all (the `llms.txt` build runs `load` with none); inside a context derived from a
request it is `X_NO_REQUEST`, never a `null` that leaves the flash set. A `fetch`, the typed
client, MCP and `.job()` are answered exactly as before. The post's id is handed on, so an app can
key its own per-submission state to it: `ctx.submission?.id` in `handle` (absent for any call that
is not a native post) and `refusal.submission` in `native.refusal`. When the post lands on a path on
this site the same id is the redirect's `?x_answer=<id>` and the flash cookie's suffix, and
`useSubmissionId()` reads it on the page, clearing nothing; a landing on another origin carries
neither the id nor a flash, so only the handler and the refusal see it. The page reader needs the
request's own context, as `useActionAnswer` does: inside a scope derived from it, it is `X_NO_REQUEST`. A `page.tsx` form posting to an action
with no `native`, whose handler reaches no `setRedirect()`, is an `X_NATIVE_FORM_UNANSWERED` warning on `main` at `x verify` (the
`manifest` step), a refusal planned for `next`.

```ts
import { action, t } from '@ultimat3/action';
import { can } from '@ultimat3/policy';

export const createPost = action({
  input: t.object({ title: t.string.min(3) }),
  output: t.object({ id: t.string }),
  policy: can('post:create'),
  native: { success: (post) => `/posts/${post.id}`, refusal: () => '/posts/new' },
  handle: async ({ input }) => ({ id: input.title }),
});
```

**One submission per rendered form.** `load` returns `formKey: useFormKey()` and the form carries
`<input type="hidden" name={FORM_KEY_FIELD} value={data.formKey ?? ''} />`, the name from
`@ultimat3/core/page`. A double click then
writes once with no script on the page: the copy waits for the first post, or arrives within 10
seconds of it, and is answered the same `303`, whatever the first write changed for the policy;
`useActionAnswer` reads `{ outcome: 'success', repeated: true }`. An edited, refused or failed form,
and the same one sent later or from another org, runs. The key rides on the installed idempotency
store, which has to have `endLost`; it needs no `idempotent: true`, and is `null` on a `static` or
`isr` page. What it does not cover, and when to leave it out:
[`wiki/Actions.md`](../../wiki/Actions.md#one-submission-per-rendered-form).

**An outage on the form.** A 5xx is the error page's, since it is mostly a defect. One the person
should read where they pressed the button, because the service behind the action is down, is named:
`native: { success, shows: ['X_MAIL_UNAVAILABLE'] }` (`As of 2027-01`). It lands as a refusal does, with
its code in the flash; `fetch`, MCP and `.job()` still get the 5xx, and the monitor hears of it. Each
code answers 500 or over and is registered, else `X_ACTION_ERRORS_INVALID` at `action()`.

`native.download(output)`, beside `success`, answers the same post with the output as a small
text file instead: `{ filename, type, body }` (`type` one of `NATIVE_DOWNLOAD_TYPES`, `body` at
most `NATIVE_DOWNLOAD_MAX_BYTES`), a `200` attachment with `no-store`, no redirect and no flash;
the filename is neutralised, never trusted. `undefined` lands on `success(output)`. A refusal
lands as above; every other caller gets the output as data. A file it will not send is
`X_ACTION_DOWNLOAD_INVALID`.

## Path derivation

One rule per app, declared once — `defineApi({ http: { pathStyle } })` — plus a per-action pin.

| `pathStyle` | `publishPost` | `signIn` | `health` | `viewCustomer360` |
|---|---|---|---|---|
| `'resource'` (default) | `/api/posts/publish` | `/api/ins/sign` | `/api/healths/invoke` | `/api/customer360s/view` |
| `'readable'` | `/api/publish-post` | `/api/sign-in` | `/api/health` | `/api/view-customer360` |

- **`'resource'`** guesses a noun from the words after the first and pluralizes it — right for
  `verbNoun`, ungrammatical otherwise. It stays the default: changing it moves every URL an app
  serves, so an app opts in.
- **`'readable'`** guesses nothing: `/api/<kebab-cased export name>`, the rule `/_x/query/<kebab>`
  follows for reads. The OpenAPI tag becomes the resource the POLICY names (`can('cases:create')`
  → `cases`), never a noun parsed from `In`.
- **`http: { path }` pins one action's URL** whatever the style — for a webhook a vendor holds:
  `action({ …, http: { path: '/api/webhooks/wompi' } })`. Lowercase, never `/_x`
  (`X_ACTION_HTTP_PATH_INVALID`). A pin colliding with another path on the same method is
  `X_ACTION_PATH_DUPLICATE` at boot.
- **A pin may carry `:param`s and a method** — `http: { path: '/orders/:id/refund', method:
  'PATCH' }` (`ACTION_HTTP_METHODS`: `POST` default, `PUT`, `PATCH`, `DELETE`). Each `:param` is a
  required `t.string` key of `input:`; the URL's value joins the body before `invoke`, and a body
  naming it differently is 400 `X_HTTP_PATH_INPUT_CONFLICT` (core's). `actionHttpPath(name, { id })`
  fills one, `derivePath(name)` refuses it, `action.client()` fills it from the input, and
  `actionHttpPinOf(action)` is the manifest's `{ path, method }`. OpenAPI: `{id}` `in: path`, the
  key out of the body component, the operation under its verb.
- Every server-side reader agrees: `toRoute`, `toOpenApiOperation`, `describeAction`,
  `derivePath(name)` (pin-aware) and `actionHttpPath(action | name)`. A pinned action is called
  through `action.client()`, which holds the pin.
- **A browser states no style.** The server stamps a non-default one into every document
  (`<meta name="ultimate-path-style">`) and `rpc({ baseUrl: '' })` derives under it — as do
  `useMutation` and the outbox replay. `'resource'` writes no tag.
- **A caller with no document passes it**: `rpc({ baseUrl, pathStyle: 'readable' })` in a script or
  another service. The wrong one is answered by the server — 404 `X_CONTRACT_DRIFT`, naming the
  style it serves and the path the action lives at — never a bare `X_ROUTE_NOT_FOUND`
  (`explainActionPathMiss`, wired as `@ultimat3/http`'s `hooks.explainMiss`).
- **The style is read when the path is derived, so derive it late.** The scan evaluates
  `apps/web/api/index.ts` before any other module, so a page or admin view already sees the declared
  style. A module the index itself imports runs before its `defineApi` call: a module-level
  `const SIGN_OUT = derivePath('signOut').path` there captures the default style, and the
  declaration refuses the switch with `X_ACTION_PATH_DERIVED_EARLY`, naming it. Derive inside the
  component or function instead.

```ts
import { defineApi } from '@ultimat3/action';
import type { BearerResolver } from '@ultimat3/http';

declare const resolveToken: BearerResolver; // the app's MCP token resolver
declare const MCP_SCOPES: Readonly<Record<string, readonly string[]>>;

export const api = defineApi({
  // actions, queries, jobs, tasks — as always
  http: {
    pathStyle: 'readable',
    // A second door onto a cut of the SAME routes: Authorization: Bearer only (a session cookie
    // authenticates nothing there), 404 for a primitive outside the token's scopes, and a
    // per-token allowance answered with RateLimit-* and 429 + Retry-After.
    mounts: [{
      prefix: '/v1',
      scopes: MCP_SCOPES,            // scope -> [primitive names]; the map defineAppMcp takes
      resolveToken,                  // the MCP resolver: token -> { actor, scopes } | null
      rateLimit: { limit: 120, windowMs: 60_000 },
      openapi: 'openapi.v1.json',    // x manifest writes only the cut here; x verify checks it —
                                     // each operation `security: [{ bearer: ['<its scope>'] }]`,
                                     // the bearer scheme lists every scope (x-ultimate.scopes)
    }],
  },
  // Declaring it (any key) makes openapi.json COMPLETE: info, servers, securitySchemes
  // (cookie; bearer when a mount exists), 401 + 429 (Retry-After) on every authenticated
  // operation, RateLimit-* on rate-limited ones. Absent, the bytes are what they were.
  openapi: {
    title: 'Acme API',
    version: '1.0.0',
    servers: [{ url: 'https://www.example.com' }],
    sessionCookie: 'session',
  },
});
```

`toPostBinding(action, path)` is the same projection bound to a PAGE's URL for `POST`, the URL's
query merged over the posted fields (query wins): what `defineRoute({ post: '<action>' })` mounts,
for an RFC 8058 one-click unsubscribe.

The **MCP tool name is not derived at all** — it is the export name verbatim, because
that is what `defineAppMcp`'s `scopes:` and a `tools/call` have to spell.

Under the default style:

| Action | Route | MCP tool |
|---|---|---|
| `publishPost` | `POST /api/posts/publish` | `publishPost` |
| `updateUserProfile` | `POST /api/user-profiles/update` | `updateUserProfile` |
| `likePost` | `POST /api/posts/like` | `likePost` |
| `checkout` (single word) | `POST /api/checkouts/invoke` | `checkout` |

**One name, three surfaces** — `openapi.json`'s `x-ultimate.mcpTool`,
`describeAction().mcp.tool` (what `x actions show --json`, `x actions list --json`, the
`actions.describe` dev MCP tool and the `/_x` Routes panel show) and the catalog `@ultimat3/mcp`
serves. It was two until 2026-08: a `toToolName()` here snake_cased the published ones to
`publish_post` while the server answered only `publishPost`, so an agent that read the published
contract called a tool that does not exist. `toToolName` is **deleted**, not deprecated — a second
derivation is a second name. `mcp-surface.test.ts` here and `@ultimat3/mcp`'s
`cross-surface.test.ts` are what keep it that way.

`x.manifest.json` is **not** one of the four: `ActionFact.mcp` is `{ expose, description? }`, so
the manifest never carried a tool name and was never wrong about one.

## One invocation core

`invoke()` is the only execution path: **policy's actor half → parse input → evaluate
policy → handle → parse output**. HTTP, MCP, jobs and direct server calls differ **only** in the
`surface` they hand to `enforce()` from `@ultimat3/policy`, which selects how a
denial renders (problem+json / tool error / failed job) — never whether authz runs.

Enforced structurally, not by convention: the declaration is held in a private
store inside `invoke.ts`, so `handle` is reachable from nowhere else. An action has
no `.def`. A second authz path cannot be written without deleting that store.

| Stage | Failure |
|---|---|
| policy, actor half (`guardActionBeforeInput`) | `X_UNAUTHENTICATED` / `X_FORBIDDEN` for a caller the policy refuses whatever the input — never a 400 describing the schema of an operation they may not call |
| parse input | `X_INPUT_INVALID` |
| evaluate policy | the policy's own code — `X_UNAUTHENTICATED` (401), `X_FORBIDDEN` (403) |
| handle | whatever the handler throws |
| parse output | `X_OUTPUT_INVALID` — and fields the schema never declared are dropped |

**Who before what (`As of 2026-09`).** The actor half is the part of the policy that reads no
input: `can(p)` with no predicate, `canActor(p, pred)` (a predicate typed to read only the actor),
`allow()`, `deny()`, their combinators, and `can(p, pred)` for an actor without `p`. It is decided before the parse — `decideBeforeInput` in `@ultimat3/policy`,
exact rather than a heuristic — so `can('refund:issue')` answers a customer's `{}` with 403, and a
staff caller's `{}` with the 400 naming each missing field. A predicate over `input` or `row` still
runs after the parse, on the parsed value. Same on HTTP, MCP (including the `invalid-args`
path) and `.as()`/jobs. An audited action's denied attempt still records the parsed input.

`cache: { invalidates }` fans out **after** the handler commits, so it never fails it: a
fan-out that refuses — an undeclared tag, `X_CACHE_TAG_UNKNOWN` — is one
`action.invalidate.failed` log line and the entries expire by TTL. A replayed idempotent
call busts nothing; the first call already did. A handler that **threw** busts too: it may have
committed, which is why `idempotent` records the same throw. A refused input or policy ran no handler
and busts nothing.

**After the COMMIT, not after the handler** (`As of 2026-10-02`). An action invoked inside a
`withTransaction` — an app's own unit of work, or another action's — hands its bust to the ROOT
transaction's `onCommit`: it fires once the commit is answered and never for a rollback or an
aborted transaction (`X_DB_TRANSACTION_ABORTED`). Busting at the handler's return let a
concurrent read refill the cache from the pre-commit rows, which then stayed for the TTL. With no
transaction open the bust runs when the handler returns, as it always did.

**An undeclared input key is refused** (#1281, 32.0.0). A key the input schema does not declare is
`X_INPUT_INVALID` on every surface — HTTP, MCP, `.job()`, a direct call — one issue per key,
addressed by its path (`filter.stauts`) and naming the nearest declared key (`did you mean
"status"?`). Unknown-key checks on a plain union consider the declared keys of all arms together. A discriminated union checks the arm selected by its tag. A `t.record`,
`t.json()` or `t.money` member stays open; a schema the active provider cannot describe is judged
by its own parse alone.

### `decide(rows)` — the action's own policy, per row

A handler acting on many rows asks the rule it was declared with, once per row:

```ts
import { action, t } from '@ultimat3/action';
import { can } from '@ultimat3/policy';

interface Post {
  readonly id: string;
  readonly authorId: string;
}
declare function findPosts(ids: readonly string[]): Promise<Post[]>;
declare function archive(posts: readonly Post[]): Promise<void>;

export const archivePosts = action({
  input: t.object({ ids: t.array(t.string) }),
  output: t.object({ archived: t.array(t.string), refused: t.array(t.string) }),
  // `row: null` is the CALL (may this actor archive at all); a row is that row.
  policy: can<unknown, Post>(
    'post:archive',
    ({ actor, row }) => row === null || row.authorId === actor?.id,
  ),
  async handle({ input, decide }) {
    const { allowed, denied } = decide(await findPosts(input.ids));
    await archive(allowed);
    return {
      archived: allowed.map((post) => post.id),
      refused: denied.map(({ row }) => row.id),
    };
  },
});
```

| Rule | Why |
|---|---|
| `decide(rows) → { allowed, denied: [{ row, code, reason }] }`, both in row order | the split is data; skip-denied vs abort-all is the handler's convention, never the framework's |
| the action's OWN policy, bound by `invoke` — rows are the only parameter | a handler has no way to name another rule (a type error, and ignored at runtime) |
| judged on the call's surface (`PRIMITIVE_POLICY_SURFACES`, the table `guardPrimitive` reads); one `policy.decision` event per row, through `evaluateEach` → `evaluate` | no second authz path, and an audit sees every row |
| only `allowed: true` allows; a predicate that throws fails the call, no list returned | fail closed: a garbage decision or a throw never moves a row into `allowed` |
| a `null`/`undefined` row is denied (`X_FORBIDDEN`) without asking the policy | `row: null` is the call-level question, so a lookup that found nothing would borrow the call's allow |
| on `handle` only — `row()` and every stage before the parse have none | the input stage has not been judged yet |

Every surface (HTTP, MCP, `.job()`, `.as()`, a direct call) reaches `handle` through `invoke`, so
every one gets the same `decide`. `mutator`'s `server(ctx, input)` does not receive it.

Registering an action without `policy:` throws `X_ACTION_POLICY_MISSING`; there is
no bypass flag. A look-alike that never came out of `action()` is `X_ACTION_FOREIGN`.

## mutator = action + local twin

`mutator()` is built **on top of** `action()`. A mutator IS an action, so it gets every
projection an action has; it adds `local(tx, input)` for the optimistic write and a `conflict`
strategy for the rebase.

```ts
import { mutator, t } from '@ultimat3/action';
import { can } from '@ultimat3/policy';

declare module '@ultimat3/action' {
  interface LocalTables {
    posts: { likedByMe: boolean; likeCount: number };
  }
}

declare module '@ultimat3/core' {
  interface CtxServices {
    readonly posts: {
      publish(id: string, tx?: unknown): Promise<{ id: string; orgId: string; title: string }>;
      like(id: string): Promise<{ likeCount: number; likedByMe: boolean }>;
      body(id: string): Promise<string>;
    };
  }
}

const PostLikes = t.object({ likeCount: t.number.int(), likedByMe: t.boolean });

export const likePost = mutator({
  input: t.object({ postId: t.uuid }),
  output: PostLikes,
  policy: can('post:like'),
  idempotent: true, // REQUIRED — a replayed write answers the first result (below)
  // Convergent, not incremental: `local` replays on every rebase, so applying it N times has to
  // equal applying it once — `likedByMe` is what makes the second application a no-op.
  local(tx, { postId }) {
    tx.posts.update(postId, (p) =>
      p.likedByMe ? {} : { likedByMe: true, likeCount: p.likeCount + 1 });
  },
  async server(ctx, { postId }) { return ctx.posts.like(postId); },
  conflict: 'server-wins', // | 'last-write-wins' | custom((localRow, serverRow) => row)
});
```

`conflict` is `@ultimat3/core`'s `ConflictPolicy` — the one vocabulary realtime's rebase reads.
`custom(merge)` receives the local **row** and the server **row** (the store is row-shaped) and
returns the row that survives; `resolveConflict(policy, local, server)` is core's, not this
package's.

The projected surface carries the same three names the declaration used, on top of
every action member above:

```ts
import { type LocalTx, type Mutator, t } from '@ultimat3/action';
import { type Ctx } from '@ultimat3/core';

const LikePostInput = t.object({ postId: t.uuid });
const PostLikes = t.object({ likeCount: t.number.int(), likedByMe: t.boolean });
declare const likePost: Mutator<typeof LikePostInput, typeof PostLikes>;
declare const tx: LocalTx;
declare const ctx: Ctx;
declare const postId: string;

likePost.local(tx, { postId })            // the optimistic write, replayed on rebase
await likePost.server(ctx, { postId })    // the authoritative write
likePost.conflict                         // the declared strategy
```

`.server()` is not a shortcut past `invoke` — it calls the action's own callable, so
the input parse, the policy and the output parse all still run: an actor the policy
denies is denied there exactly as over HTTP. `.local()` is the only half that skips
the core, because it never leaves the client; keep it a pure function of `(tx, input)`
— no I/O, no clock, no randomness — since every rebase replays it.

**`idempotent: true` is required on every mutator** — a compile error without it, and
`X_MUTATOR_NOT_IDEMPOTENT` at declaration for a caller the compiler never saw. A mutator's write
is replayed by construction: `useMutation` retries, and the offline queue drains after a dropped
response, under ONE `Idempotency-Key`. The server reads that key only for an idempotent action, so
without the declaration the replay ran `server` a second time — a toggle flipped back. It is
declared, never defaulted, because the replay is answered from the idempotency store and which
store that is (below) is the app's to decide. `transition()` declares it for you.

`LocalTx` is the client write surface, implemented by `@ultimat3/realtime` over the page's
record store — the SAME shape as that store's tx. Every table is addressed by **key**:
`get(key)`, `all()`, `insert(key, row)`, `upsert(key, row)`, `update(key, patch | fn)`,
`delete(key)`. The key is the caller's because the browser holds no entity schema and cannot
derive a primary key — an optimistic insert names the key its server twin will answer under.
Type your tables once: `declare module '@ultimat3/action' { interface LocalTables { posts: PostRow } }`.

## `transition()` — a mutator factory over a state machine

`As of 2026-08-24`. A move through an entity column's state machine is a server-authoritative write
with an input schema, an output schema and a policy — which is what a `mutator` already is. So
`transition()` **returns one**, and the move inherits the route, the OpenAPI operation, the typed
client, the MCP tool, the job handle and its `PRIMITIVE_FACTORIES` row. It is not a ninth primitive
and it declares no error code of its own.

```ts
import { t, transition, type TransitionTarget } from '@ultimat3/action';
import type { Ctx } from '@ultimat3/core';
import { can } from '@ultimat3/policy';

const ORDER_STATES = ['pending', 'paid', 'shipped'] as const;
type OrderState = (typeof ORDER_STATES)[number];

const OrderView = t.object({ id: t.uuid, status: t.enum(ORDER_STATES) });

// `@ultimat3/entity`'s `orders(ctx)`: a real `Table` satisfies the seam as written.
declare function orders(ctx: Ctx): TransitionTarget<{ id: string; status: OrderState }, OrderState>;
declare const id: string;
declare const ctx: Ctx;

export const moveOrder = transition({
  table: (ctx) => orders(ctx),      // the request's table — tenant-scoped like every write
  column: 'status',                 // the column whose enumerated().transitions() IS the machine
  states: ORDER_STATES,             // typed against the row: a state it cannot hold is a compile error
  localTable: 'orders',             // what the optimistic twin patches
  output: OrderView,
  policy: can('order:move'),
});

await moveOrder({ id, from: 'pending', to: 'paid' }, { ctx });
```

| Rule | Why |
|---|---|
| **`from` is required, and never defaulted or inferred** | it rides in the UPDATE's own predicate, so the state observed and the state written are one decision under the row's lock. Measured on the mechanism underneath: twenty concurrent moves at one row gave 14 winners with a read-then-check-then-write and **1 winner plus 19 refusals** with `from` in the predicate. Anything that supplies `from` for the caller is the lost update coming back |
| the states are the **input schema**, not a `t.string` | the union survives into `InferOutput`, so the typed client refuses a typo at **compile** time, the MCP tool's `inputSchema` and the OpenAPI component both publish the legal set, and a bad state is `X_INPUT_INVALID` before a database is touched |
| `conflict: 'server-wins'`, not overridable | the server is the half that REFUSED the move; a local twin winning the rebase would leave the client showing a state the database rejected |
| `id` is the entity's **key**, read off `output.id` | a uuid key stays `t.uuid` (a malformed one is `X_INPUT_INVALID` before a database reads it); a `text()` key keeps its length and a `bigint()` key its digits pattern — never a fixed `t.uuid`, which refused every move on an entity keyed by anything else. An `output` that does not carry the key as `id` passes the key's schema as `id:`; with neither, the id is a uuid |
| `idempotent: true`, always | a move replayed under its `Idempotency-Key` answers the first outcome, not an `X_STATE_CONFLICT` for a move that already happened |
| `audit` is **off** unless the app says so | `audit: true` with no sink installed is `X_AUDIT_SINK_MISSING`, raised before the input parse — an on-by-default audit would make every `transition()` refuse until an unrelated decision was made. What the row is kept for, and for how long, is the same compliance question that kept a purge out of `postgresAuditSink` |
| a row-level `policy` gets its row from **`row`** | the action's own loader, handed through: `row: ({ input, ctx }) => posts(ctx).find(input.id)`, then `can<TransitionValues<S>, Post>('post:move', ({ actor, row }) => row !== null && row.authorId === actor?.id)`. Loaded once, after the input parse, before the guard and the statement; the factory reads no row itself. Omitted, the rule sees `row: null` and must fail closed |
| **what the rule read rides in the move** (#702) | the rule is handed a view of the loaded row that records which properties it reads; the move passes the row and that list to `Table.transition` as `observed`, and entity pins each one that is a plain column of the moved row beside `id` and `from`. An `authorId` reassigned between the read and the move — committed first, or in flight and waited on by Postgres — matches no statement: `X_STATE_CONFLICT` naming the column, and the row does not move. A column the rule never read may change freely. Not pinned: a row carrying another record's key (a loader reading a parent record; a keyless projection such as `select({ authorId: true })` is this row), a property that names no column, and a `timestamptz`, `jsonb`, array, `bytea`, money or sealed column — none has an `=` that means one thing in both drivers. Nor a column read inside a getter or method of a class-shaped row: only the accessor's name is recorded, so return a plain row from the loader |
| `X_STATE_TRANSITION_ILLEGAL`, `X_STATE_CONFLICT` and `X_STATE_UNDECLARED` propagate untouched | they are `@ultimat3/entity`'s. A second error class over one failure is a second path |

`table` is typed structurally (`TransitionTarget`), not imported — a real `Table` satisfies the
seam as written.

## `uploadFlow()` — an upload as one declaration

`As of 2026-11-12`. A direct upload is two writes, and an app used to write both: the grant and the
attach. `uploadFlow()` **returns the pair** — two `action`s, one `PRIMITIVE_FACTORIES` row — so each
half gets its route, typed client and contract tests, and `uploadFile({ file, grant: client.<request> })`
from `@ultimat3/storage` drives the browser half unchanged.

```ts
import { uploadFlow } from '@ultimat3/action';
import { can } from '@ultimat3/policy';

declare function postAuthor(postId: string): Promise<string | null>;
declare function setPostCover(postId: string, key: string): Promise<void>;

export const { request: requestPostCover, confirm: confirmPostCover } = uploadFlow({
  name: 'cover',                                  // the field: org/<org>/post/<id>/cover/…
  // Both halves' `row:` loader — the policy judges what this returns, confirm lands on it.
  target: async ({ id }) => ({
    entity: 'post',
    id: id ?? '',
    authorId: id === undefined ? null : await postAuthor(id),
  }),
  accept: ['image/png', 'image/jpeg', 'image/webp'],
  maxBytes: 5 * 1024 * 1024,
  policy: can<unknown, { readonly authorId: string | null }>(
    'post:update',
    ({ actor, row }) => row !== null && actor !== null && row.authorId === actor.id,
  ),
  attached: ({ target, object }) => setPostCover(target.id, object.key), // idempotent: may re-run
});
```

| Rule | Why |
|---|---|
| `request` grants under `pending/`, **never** onto the row's key | a targeted grant puts unsniffed bytes where a row reads them, and is refused outright with an `uploadScanner` (`X_STORAGE_TARGET_UNSCANNED`) |
| `confirm` is `promoteAttachment` | the stored object is measured against `maxBytes`, its head **sniffed against `accept`** (`X_STORAGE_TYPE_REJECTED`, left pending) and scanned when a scanner is installed — the check a presigned s3 PUT cannot make |
| the org is the **actor's** | an actor with none is `X_TENANCY_ACTOR_ORG_REQUIRED` before anything is signed |
| `target` is both halves' `row:` loader | the `policy` judges the row the `id` names, once per call, before anything is signed or moved. A rule over the permission alone (`can('post:update')`) lets any holder attach to any post an `id` names: carry the column the rule reads (`authorId`) and check it |
| one `policy` for both halves | whoever may not attach to this row may not upload for it either |
| a doubled `confirm` answers the attached object, two that overlap included | `X_STORAGE_ALREADY_PROMOTED` is caught and the object it names returned — only ever this row's key. `attached` runs on **every** successful confirm, a retry included, so a first call whose bytes moved but whose row write failed is completed by the retry: keep it idempotent |

## Determinism + idempotency

`serializeOpenApi(buildOpenApi())` sorts keys at every depth, iterates the registry
name-sorted, and reads no clock, env or random source — same registry ⇒ same bytes ⇒
`x verify` can diff the spec and fail on `X_CONTRACT_DRIFT`.

## `rateLimit:` is the enforced limit

```ts
import type { ActionRateLimit } from '@ultimat3/action';

// The `rateLimit:` key of an `action()`: 5 held, one back every two minutes.
const rateLimit: ActionRateLimit = { limit: 5, windowMs: 600_000 };
```

One declaration, one bucket, every surface. `invoke` spends it — so the HTTP route, the MCP tool,
the in-app agent's tool call and `.job()` draw on the **same** bucket, and the third call to a
`limit: 2` action is refused `X_RATE_LIMITED` whichever door it came through. A direct in-process
call (`surface: 'server'` — a service, a seed, a test) is app code, not a caller, and spends nothing.

| Fact | Answer |
|---|---|
| whose bucket | the caller's: actor → org → connection address (`@ultimat3/http`'s `rateLimitSpends`). An anonymous caller with no address (MCP, a job) shares one bucket |
| where it is counted | `@ultimat3/http`'s installed store — the slot `@ultimat3/query` spends from too; the boot fills it from `rateLimitStore` in `apps/<app>/runtime.ts` (else Postgres over its pool), on every role |
| what HTTP answers | `RateLimit-*` from the bucket closest to refusing, and on a refusal `429` + `Retry-After` — the pipeline's own shape |
| a retry | an admitted attempt spends one token; a refused one spends nothing. A job refused `X_RATE_LIMITED` is rescheduled for its `Retry-After` WITHOUT counting an attempt, so a backlog is delayed, never dead-lettered |
| an idempotent replay | spends nothing: the stored answer is served, never a 429 |
| who a job run is | its actor, else its tenant (`org:<orgId>`); a run with neither shares one `job:unattributed` bucket, never the anonymous callers' |
| OpenAPI | `x-ultimate.rateLimit`, and with `defineApi({ openapi })` the `RateLimit-*` headers and `429` |
| a per-call limit | `limit: ({ ctx }) => planOf(ctx).perMinute` — resolved before any bucket is touched, through `toBucket`'s screen (`NaN`/`0`/`Infinity` is `X_RATE_LIMIT_INVALID`); published as `rateLimitPerCall: { windowMs }` and `x-ultimate.rateLimit.limit: 'per-call'` |

```ts
import type { PgExecutor } from '@ultimat3/core';
import { postgresRateLimitStore } from '@ultimat3/http';

declare const executor: PgExecutor; // the pool this process already opened

// apps/<app>/runtime.ts — the one store every surface and every replica counts in. `x dev` and a
// container boot install Postgres over their own pool without it; this line replaces that store.
export const runtime = { rateLimitStore: postgresRateLimitStore({ executor }) };
```

`toBucket` is the only conversion — `capacity: limit`, `refillPerSecond: limit / (windowMs / 1000)`
— so the published numbers and the enforced ones cannot differ. It lives in `@ultimat3/http`,
beside `Bucket` and the limiter maths, and is imported from there — never re-exported here (25.0.0
dropped that second path): `@ultimat3/query` needs the same conversion and is the same tier, so a
copy in either package would be a second answer for the other. A pair the limiter cannot run on is `X_RATE_LIMIT_INVALID`, at projection. The route says
`rateLimitedBy: 'handler'`, so the pipeline's stage spends no caller bucket for it — not `default`,
which would cap an action declaring more than it — and only the tenant allowance. An
`http.rateLimit.buckets.<actionName>` entry is a different table: it neither conflicts with nor
loosens what the action declared.

## `meter:` — a durable per-period allowance

```ts
import type { ActionMeter } from '@ultimat3/action';

const quotaWarning = { enqueue: async () => undefined }; // in an app: a job({ input: MeterWarning, … })

// 500 calls per tenant per UTC day; one warning per tenant per day at 80%.
const meter: ActionMeter = { name: 'calls', period: 'day', limit: 500, warnAt: 0.8, onWarn: quotaWarning };
```

Drawn once per call inside `invoke` (`meter-gate.ts`) on every surface, `server` included, after
the policy and before `handle`; spent, `X_METER_EXCEEDED` (429, `meta: { meter, limit, resetsAt,
retryAfterSeconds }`). Counter per `org:<id>` → `actor:<id>` → `anonymous`; periods are UTC and the
stored key says so (`day@UTC`). An idempotent replay draws nothing. `limit` may be a function of
`{ ctx }`. Store: `memoryMeterStore()` by default, `postgresMeterStore({ executor })` over `x_meter`
installed by the CLI boot (one row per counter, rolled over in place, no purge). Full table:
[Actions → Usage meters](https://github.com/developerz-ai/ultimate/wiki/Actions#usage-meters-meter).

An amount measured after the work — tokens, bytes, rows — is `drawMeter(ctx, { meter, period,
amount, limit, key })`: added whole or not at all (`X_METER_EXCEEDED`), on the counter a `meter:`
of the same name and period uses. A `key` counts once while it is remembered: for the period it
counted in and the next, by one store — across replicas and restarts on the Postgres store the
boot installs; within one process on `memoryMeterStore()`, where either bound ends it early
(`maxDrawKeys`, or `maxKeys` evicting the counter with its keys). `limit` judges
new charges only: a remembered key replays even after its limit drops below its amount. Answers
`{ used, limit, replayed, resetsAt }`: [Actions → Programmatic draws](https://github.com/developerz-ai/ultimate/wiki/Actions#programmatic-draws-drawmeter).

## `idempotent:` — and where its records live

`idempotent: true` + an `Idempotency-Key` header replays the first **outcome**
(`x-ultimate-replayed: 1`); a duplicate still in flight, or a reused key with a new payload, is
`X_IDEMPOTENCY_CONFLICT`.

**A record belongs to one caller.** The key is namespaced by action *and* by actor
(`idempotencyKeyFor`), so two callers sending the same header value hold two records — the same
value under one action used to be one shared record, which replayed one caller's response to
another. A **blank** `Idempotency-Key:` is `X_IDEMPOTENCY_KEY_INVALID`, never read as "no key":
`Headers.get()` answers `''` and not `null`, so a blank header was itself a shared key, and the
quiet reading — run without idempotency — loses the retry protection exactly when a client's key
interpolation broke. Omit the header to run un-keyed; the published `maxLength: 255` is enforced
by the same refusal. An anonymous caller has no identity to narrow to, so anonymous callers of a
public idempotent action still share a key space: a UUID key is what keeps them apart.

**A handler or output failure is replayed, not re-run.** A handler can take the money and then fail
its own `output:` schema. The reservation settles as failed and the retry replays the original code.
Matching an `idempotencyRelease.release` code does not change that.

**Opt in only for read-only checks.** A listed refusal from `idempotencyRelease.beforeEffects`
returns the original error and attempts to release only the current in-flight reservation, never a
settled failure. A successful release permits retry; if the store rejects release, the original
error still returns, but the key stays in flight and a retry gets `X_IDEMPOTENCY_CONFLICT`.
Use the hook to check blockers, not to write or schedule work. See
[Actions: Retry a pre-effect refusal](https://github.com/developerz-ai/ultimate/wiki/Actions#retry-a-pre-effect-refusal).

**A finished record answers its own retry before any row rule is asked.** A retried delete's row is
gone, so a rule asked again judges `null` and refuses a write that committed. With a settled or
failed record under this key, `row:` and the policy's input and row half are skipped; the actor's
half (`can()` with a permission revoked since) is decided on every call, and the key is this
actor's alone. Another payload is `X_IDEMPOTENCY_CONFLICT`. In flight or absent, the rule decides.

**An answer no retry could replay is refused, on both stores.** A `bigint` has no JSON form:
`X_IDEMPOTENCY_OUTPUT_UNSERIALIZABLE` (500), settled as a failure and replayed, the handler having
run. Return `String(id)`. A cycle stays `X_IDEMPOTENT_REPLAY_REDACTED`. `undefined` rests as `null`:
JSON has no `undefined`, and the action's `output` schema answers for the shape of a replay.

**A credential in the answer is never kept at rest.** The record lives a day, and a mutator is
always idempotent — so a "create an API key" mutator would otherwise leave the plaintext key in
`x_idempotency.value`. On settle, every value under a key `@ultimat3/core`'s `isRedactedKey` names
(the table the logger and the audit row use, extended by `defineEnv({ secret: true })`) and every
`Secret` box is stored as `[redacted]`, at any depth, and the record is flagged `redacted`. The
first caller still gets the whole answer. A replay of a flagged record is
`X_IDEMPOTENT_REPLAY_REDACTED` (409) rather than `[redacted]` served as the answer: the first call
RAN, so read its effect with a query — a fresh key runs the mutation again. An answer with no such
key is stored and replayed exactly as before — plain data (plain objects, arrays, `Date`,
primitives) comes back as the same reference. **What the walk cannot vouch for is redacted too**:
a value with a `toJSON` method, a `Map`, a `Set`, a class instance or a `Date` subclass, because
`JSON.stringify` would run app code the walk never saw; an own getter is read once and the stored
copy holds that read. A custom `IdempotencyStore` receives the redacted copy, must declare
`keepsRedaction: true` (a store without it is a compile error), and must keep `settle`'s required
fourth argument and hand it back as `IdempotencyRecord.redacted`:

```ts
import type { IdempotencyStore } from '@ultimat3/action';

// A store that wraps another — a metrics or tracing decorator — passes the flag through.
export function counted(inner: IdempotencyStore, onSettle: () => void): IdempotencyStore {
  return {
    scope: inner.scope,
    keepsRedaction: true,
    reserve: (key, requestHash) => inner.reserve(key, requestHash),
    settle: (key, value, reservationId, redacted) => {
      onSettle();
      return inner.settle(key, value, reservationId, redacted);
    },
    release: (key, reservationId) => inner.release(key, reservationId),
    get: (key) => inner.get(key),
  };
}
```

**The same request is what was sent, or what it parsed to.** A retry repeats its bytes, and the input
they parse to changes with the schema: compared by the parse alone, a release that added a field with a
default answered the retry of a saved write `X_IDEMPOTENCY_CONFLICT`. So a record keeps both where they
differ (`r1:<key id>:<sent><parsed>`), and either one matching is a replay; another payload matches
neither. A route that calls `withIdempotency` itself passes `{ sent: raw }` beside its parsed input.
A record of 33.2 or before holds the parsed form alone, and so does one whose parse changed nothing.
What is sent now is held against that only where the parse leaves it as it came and at most adds to it:
a schema that turns 10 into 1000 would otherwise take a payment of 1000 for the one it kept as 1000. A
sent value that cannot be printed, or prints as another does (a `File`, one that holds itself, one over
200 levels deep), is told by its parse alone.

**The stored payload fingerprint is keyed.** `requestHash` is `keyedFingerprint(…)` from
`@ultimat3/core`: `h1:<key id>:<HMAC-SHA-256/128>` under a key derived from the app's signing
secret (`ULTIMATE_CURSOR_SECRET` / `configureCursorSigning`), never a bare hash — the row lives a
day, and an unkeyed hash of an input holding a short account or ID number is brute-forced offline
from a table read. A store keeps it as given, 60 characters at most. A row keyed under a secret this process does not hold (a
rotation inside the window) is answered on its status alone — replay, never re-run — and logs
`action.idempotency.fingerprint-unverifiable`: a mismatched body under that key is not diagnosed
for that window, and no honest retry gets a false 409.

**Where the records live is declared, and refused at registration.** The default store is process
memory — bounded, swept on a 24h window, and `scope: 'process'`. An app on more than one replica
must say so and bring a store that can keep it, or the retry that lands on another replica finds
no record and runs the handler again:

```ts
// apps/<app>/runtime.ts — the boot installs the store before defineApi() registers
import { configureIdempotency, postgresIdempotencyStore, requestDeadlineMs } from '@ultimat3/action';
import { db } from '@ultimat3/db';

const client = db();

// NOT `executor: Bun.sql` — `Bun.sql.query` is `undefined` `As of 2026-08` (it is a tagged
// template whose positional form is `unsafe`), so that line compiles and throws on the first
// reservation.
// The framework boot installs this store for you; hand it one only to replace it, and wrap the
// client this process already opened.
export const runtime = {
  idempotencyStore: postgresIdempotencyStore({
    executor: { query: (text, values) => client.query({ text, values }) },
    // The client transactions on THIS database open on: a settle rides one of those and no other.
    origin: () => client,
    // The app's `requestTimeoutMs` (`configureHttp`), read per reservation — never a number here.
    reclaimAfterMs: requestDeadlineMs,
  }),
};
configureIdempotency({ scope: 'shared' });
```

A keyed handler runs past the request deadline on a fresh signal, so its replay answers success, up to a hard ceiling: twice `requestTimeoutMs` by default (`idempotencyCeilingMs()`, 60 s), or `configureIdempotency({ scope, ceilingMs })`. Past it the handler is aborted and the key replays `X_IDEMPOTENCY_RUN_CEILING`.

**A run whose process was killed holds its key for its lease, not for the window** (`As of 2026-12`).
`withIdempotency` hands `reserve(key, requestHash, leaseMs)` the longest that run can go on, its
ceiling plus 15 s to record its end; the store keeps it in the record and judges it on its own clock,
so no other process's clock or ceiling does. After it, whoever sends the key is told
`X_IDEMPOTENCY_REPLAYED_FAILURE`: the first attempt may have committed, and it is never run again
under that key. The store closes the record in one statement (`endLost`), fenced on the reservation's
id: a run that was only slow keeps its answer and cannot touch a record that is no longer its own.

| A store of your own | Then |
|---|---|
| passes `leaseMs` on, answers `lapsed`, `settledMs`, and has `endLost` | as above. All four are optional: an older store still compiles |
| does not | a killed process holds its key for the window (409), as before, and `useFormKey()` protects nothing |

A replay carries `x-ultimate-replayed: 1`, a replayed FAILURE too: final, so a client stops sending
it. `X_IDEMPOTENCY_CONFLICT` carries `meta.reason`: `in-flight` clears by itself, `payload-mismatch`
never does. Behind a read replica a replay also marks the request as one that wrote, so the page that
follows is not read from a replica that lacks the row.

`configureIdempotency({ scope: 'shared' })` over a per-process store — or over a store that
declares no scope at all — is `X_IDEMPOTENCY_NOT_SHARED` at `registerAction`, before the socket
opens. The table is `SQL_IDEMPOTENCY_TABLE`, applied the way `SQL_JOBS_TABLE` is: `x db up` in
development, the release-phase `ROLE=migrate` in production. `postgresIdempotencyStore(...)
.purgeExpired()` is the sweep — Postgres forgets nothing on its own, so run it from a `task`.

**A plain mutating `route` can use the same gate.** `withIdempotency`, `idempotencyKeyFor` and
`getIdempotencyStore` are public here and `IDEMPOTENCY_HEADER` is `@ultimat3/core`'s (imported from
core — 25.0.0 dropped this package's re-export, and `BUILD_ID_HEADER`'s with it), so a route that is
not an action reserves and replays through the one implementation rather than growing a second:

```ts
import { getIdempotencyStore, idempotencyKeyFor, withIdempotency } from '@ultimat3/action';
import { IDEMPOTENCY_HEADER } from '@ultimat3/core';
import { jsonResponse, type UltimateRequest } from '@ultimat3/http';

interface RefundInput {
  readonly chargeId: string;
}
declare function refund(input: RefundInput): Promise<{ readonly refundId: string }>;

export async function refundCharge(req: UltimateRequest, input: RefundInput): Promise<Response> {
  const key = req.header(IDEMPOTENCY_HEADER);
  // No header is the caller declining idempotency; a BLANK one is not, and
  // `idempotencyKeyFor` refuses it below rather than filing a record everyone shares.
  if (key === null) return jsonResponse(await refund(input));
  const outcome = await withIdempotency(
    getIdempotencyStore(),
    // Namespaced by action AND actor: otherwise two routes share one caller's key, and two
    // callers share one record.
    idempotencyKeyFor('refundCharge', key, req.ctx.actor),
    input,
    () => refund(input),
  );
  return jsonResponse(outcome.value);
}
```

`settle` and `fail` take the reservation's own id — `outcome`'s reservation, never the key alone.
Both stores fence on it AND on `in-flight` `As of 2026-08`, the way `@ultimat3/jobs`' `SQL_ACK` fences on
`id = $1 and state = 'running'`: a reservation whose window lapsed is reclaimed by the next caller,
so a straggler from the first attempt satisfied a status-only fence exactly and overwrote a live
reservation.

`release` takes it too (`As of 2026-10-07`): it is the pre-handler cleanup when `beforeRun` refuses,
and keyed alone it DELETED whatever record the key held — a replacement's reservation, or its
settled answer, so the next retry re-ran a handler that had already committed. A release that
matches nothing does nothing (`idempotency-release.test.ts`, both stores). **A custom store's
`release(key, reservationId)` must delete only the record whose id is `reservationId` and whose
status is `in-flight`** — one that ignores the second argument reopens the double-run window, and
type-checking cannot catch it: a one-parameter function still satisfies the signature.

**Inside a transaction the settlement commits with the write** (`As of 2026-10-02`, BOTH stores —
`idempotencyStoreConformance` on `@ultimat3/testing/conformance` runs one set of cases over memory and Postgres). An action invoked
inside `withTransaction` settles with that transaction: on its own connection (Postgres), or at
its `onCommit` (memory).

| The unit of work | The record | A retry |
|---|---|---|
| commits | `settled`, by the same `COMMIT` | replays the first result |
| rolls back after the handler returned | still `in-flight` — never `settled` for rows nobody stored | `X_IDEMPOTENCY_CONFLICT` until the request deadline, then it runs |
| dies mid-flight | still `in-flight` | the same |
| outlives the deadline and a retry takes the key | the retry's | the slow attempt's settle is refused `X_IDEMPOTENCY_RESERVATION_LOST`, which rolls its transaction back — one write |

| Rule | Why |
|---|---|
| the deadline is `reclaimAfterMs: () => number`, **required** on the Postgres store | it is the app's `requestTimeoutMs`, declared (`configureHttp`) after the boot built the store — so it is read per reservation, and `requestDeadlineMs` is the reader. `0` is "no deadline": nothing is reclaimed before the window. The memory store defaults to the same reader |
| it frees only a record whose settle was BOUND to a transaction (`x_idempotency.tx_bound`) | a handler with no transaction around it keeps the old rule — reserve, run and settle are three commits, "died before the write" and "wrote, then died before the settle" are one row, and that row is never run again: 409 while its lease lasts, then `X_IDEMPOTENCY_REPLAYED_FAILURE` |
| the reservation and a recorded failure always go through the pool | a duplicate sees the first at once, and a failure outlives its rollback |
| `origin: () => client` is **required** on the Postgres store | a transaction opened on ANOTHER database (`withTransaction(fn, { client: shard })`) has no `x_idempotency`; its record is settled on the pool, as an autocommit handler's is |
| a finished transaction binds nothing | a promise chain the body forgot to await still finds the scope's handle; the settle then runs at once (`liveTxConnection`), never as a commit hook that a rollback already dropped |

A `query` has none and never will: a read has nothing to be idempotent about.

## `registerToolGate` — what a named tool passes first

`registerToolGate(names, gate)`, `toolGateFor(name)`, `gatedToolNames()`, `noteToolNames(names)`,
`knownToolNames()`, `admitActionCaller(action, name)`, `asCallerContext(actor, fn)`, types `ToolGate`,
`ToolGateCall`. A mechanism for the two tool surfaces, one tier above: `@ultimat3/mcp`'s
`mcpConfirmations` registers and `@ultimat3/ai`'s adapter reads. Keyed by name because a tool is
named across both. First registered keeps the name, a later one is a no-op. `resetActions` clears
the table, so a test that calls it after each case must re-declare a module-level gate, or its later
cases run ungated. Declared outside what a worker loads is `X_ROLE_LOAD_INCOMPLETE`.

## `errors:` — the refusals a caller may branch on, closed

```ts
import { action } from '@ultimat3/action';
import { defineError } from '@ultimat3/core';
import { allow } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';

const RefundTooLate = defineError({
  code: 'X_REFUND_TOO_LATE',
  title: 'the refund window has closed',
  status: 409,
  cause: 'the order is past its refund window',
  fix: 'read the order first, and offer a refund only inside its window',
});

export const refundOrder = action({
  input: t.object({ late: t.boolean }),
  output: t.object({ refunded: t.boolean }),
  policy: allow(),
  errors: [RefundTooLate.code], // import the defineError class: the import registers its status
  handle: ({ input }) => {
    if (input.late) throw new RefundTooLate();
    return { refunded: true };
  },
});
```

Each entry a registered 4xx code, listed once (`X_ACTION_ERRORS_INVALID` at `action()`). Judged
around `handle` and `row` only (`declared-errors.ts`): a 4xx code outside the list is
`X_ERROR_UNDECLARED` in a test or dev run and the original, warned and counted
(`undeclared_errors_total`), in production. `.contract()` gains one assertion that scans the
handler's own source (`declared-errors-contract.ts`); the OpenAPI operation names each code at its
status (`openapi-errors.ts`); `describe().errors` publishes the sorted list, `null` when absent.
The rule is `@ultimat3/core`'s, shared with `@ultimat3/query`. Wiki:
[Declared refusals](../../wiki/Actions.md#declared-refusals-errors).

## `deprecated:` — a compat window, not a version

```ts
import type { Deprecation } from '@ultimat3/core';

// The `deprecated:` key of an `action()`.
const deprecated: Deprecation = {
  since: '2026-08-01T00:00:00Z',
  sunset: '2026-12-31T23:59:59Z',
  replacedBy: 'searchOrders',
};
```

Four things at once: `Deprecation: @1754006400` (RFC 9745) and `Sunset: Wed, 31 Dec 2026 …`
(RFC 8594) on **every** response including the failures, `link: </api/orders/search>;
rel="successor-version"`, `deprecated: true` plus `x-ultimate.deprecation` in the OpenAPI
operation, and a `deprecated_calls_total{primitive,name}` counter — which is the only way to
answer "is anyone still calling it?" before deleting it. A date that cannot be rendered is
`X_ACTION_DEPRECATION_INVALID` at projection, not on the first request.

`Deprecation`, `renderDeprecation` and `recordDeprecatedCall` are `@ultimat3/core`'s and are
imported from there — this package does not re-export them (`As of 25.0.0`).

**Versioning itself is deliberately absent, and will stay absent.** Running `v1` and `v2` of one
action side by side is two deployments behind one ingress — axiom 7's answer, costing this package
no router feature, no path prefix and no second registry. What ships is the window: a date, a
successor, and a number.

## Audit — the seam, not the row

`audit: true` on any `action` or `mutator` sends **every attempt** — allowed, denied and failed
— to the installed `AuditSink`. Opt-in per declaration, never a global switch: a login and a
price change are not the same event, and the framework is not the thing that knows which of
them your business has to keep.

```ts
// apps/web/runtime.ts — the boot installs it before the app's modules import
import type { RuntimeOverrides } from '@ultimat3/cli/serve';
import type { AuditRecord } from '@ultimat3/core';

declare function keep(record: AuditRecord): Promise<void>; // your table, log or queue

export const runtime = {
  auditSink: { write: (record) => keep(record) },
} satisfies RuntimeOverrides;
```

What the framework supplies is what it genuinely knows:

| Field | |
|---|---|
| `at` | when the attempt began, from `ctx.now()` — an instant, never a rendering |
| `name` / `primitive` / `mutator` | the registered name; `'action'` (or `'query'` for an audited read); and whether `mutator()` built it. `name` and `primitive` are required, and the `action` alias of `name` is gone (`As of 25.0.0`) — `postgresAuditSink` still files `name` in the `x_audit.action` column |
| `surface` | `server` \| `http` \| `mcp` \| `job` (and `live` on a read) — the same price change over MCP is not the same event |
| `ctx` | the whole context: actor, `requestId`, `traceId`, locale, and the services a sink needs to write a row |
| `input` | the **parsed** input, or `undefined` when the parse is what failed — never the raw payload |
| `idempotencyKey` / `replayed` | the namespaced key, and whether this was a call rather than a write |
| `outcome` | `allowed` \| `denied` \| `failed` |
| `failure` | the `X_*` code and the thrown value, on every outcome but `allowed` |

**One contract, one sink, shared with reads.** `AuditRecord`, `AuditSink` and the installed slot
are `@ultimat3/core`'s, and so is the one way to install it: the `auditSink` field of
`apps/web/runtime.ts`, which the boot installs through core's `installAuditSink`
(`@ultimat3/core/adapter`, 31.0; this package re-exports the two types, never the slot) — the sink `query({ audit: true })` writes to as well (`@ultimat3/query`'s README). A sink
tells the two apart by `record.primitive`.

What it does **not** supply: an audit entity, a retention policy, a hash chain, a subject index,
or an opinion on what "who" means under impersonation. Four apps model those four ways; shipping
one would make three of them wrong.

### Two sinks ship, and only one of them keeps anything

| Sink | Keeps | Use it for |
|---|---|---|
| `memoryAuditSink({ maxRecords })` | the newest `DEFAULT_MAX_AUDIT_RECORDS` (1,000) records, verbatim. **It DROPS** — `dropped` counts what it discarded | `x dev`, tests |
| `postgresAuditSink({ executor })` | one append-only `x_audit` row per attempt. Drops nothing | anything that has to keep its trail |
| `postgresAuditSink({ executor, groupCommit: true })` | the same rows; concurrent attempts share one insert (`maxRecords` 256, `maxDelayMs` 5 by default, or pass `{ maxRecords, maxDelayMs }`) | a pod whose audited calls each wait on their own `INSERT` round trip |

The memory sink is bounded because a record pins a whole `Ctx`: at 50 audited writes a second an
unbounded array is 4.3M immortal records a day and the pod dies holding the trail it was
retaining. The trap it names out loud is that the shortest edit clearing `X_AUDIT_SINK_MISSING`
is `auditSink: memoryAuditSink()`, and nothing at that line says the result is amnesiac.

```ts
// apps/web/runtime.ts — the boot installs the sink, over the pool it opened
import { postgresAuditSink } from '@ultimat3/action';
import type { RuntimeOverrides } from '@ultimat3/cli/serve';
import { dbExecutor } from '@ultimat3/db';

export const runtime = {
  auditSink: postgresAuditSink({ executor: dbExecutor() }),
} satisfies RuntimeOverrides;
```

**The table is applied by the boot; the sink is not.** `startQueue` runs `SQL_AUDIT_TABLE` on
every start — `x dev`, the container's `web`/`worker`, and the release-phase `ROLE=migrate` — the
way `SQL_IDEMPOTENCY_TABLE` is applied, because a package holding no database dependency cannot
apply its own schema. Installing a sink stays your one line, deliberately: there is no default, so
`audit: true` with none installed keeps refusing with `X_AUDIT_SINK_MISSING` instead of recording
into a ring. `executor` is a client that already speaks `(text, values)` — never `Bun.sql`, whose
`.query` is `undefined`.

**Group commit is opt-in, and changes no failure policy.** `groupCommit` queues each record for up
to `maxDelayMs` (or until `maxRecords` are queued) and writes the batch as ONE
`insert … select … from jsonb_to_recordset($1)`; each `write()` resolves or rejects with its own
batch, so a failed statement is `X_AUDIT_SINK_FAILED` (or `X_QUERY_AUDIT_SINK_FAILED`) on every
call it carried — none succeeds silently. The queue flushes on drain, in the `inflight` phase,
before the pool closes. A batch carries other requests' records, so it is sent **outside any
transaction**: one caller's rollback never takes the rest of its batch with it, and a record is
kept whatever its own transaction does — an audit row records the attempt. Unbatched, a write
joins the caller's open transaction, as it always has. A sink of your own with a
`writeMany(records)` gets the batching through `batchedAuditSink(sink, { maxRecords, maxDelayMs })`
from `@ultimat3/action/adapter` — and sends outside the ambient transaction itself.

**A batch whose reply is lost stores nothing twice.** A failed `writeMany` is retried one record at
a time, and the batch may have committed before its reply was lost. Each accepted `write()` is one
record object, the same one handed to `writeMany` and to its retry, carrying the row id minted when
it was accepted. Both inserts skip a row whose id is already stored with the same facts. A
DIFFERENT row under that id still raises the driver's `unique_violation`, so a collision is never
silently dropped. A retry that meets its own batch still committing draws `unique_violation` once
(it waited on the key); `postgresAuditSink` sends that record once more, and the second statement
sees the committed row and skips it. `memoryAuditSink` keeps an accepted record once, too. Two attempts with identical
facts are still two records: one object written twice is two acceptances. A sink of your own reads
the same id with `acceptedIdOf(record)` from `@ultimat3/action/adapter` (a string for every record
`batchedAuditSink` handed it, `undefined` for one written unbatched) and keys its idempotent insert
on it.

`x_audit` carries the framework's own facts as columns — the action, the surface, the outcome,
the actor, the correlation ids, the idempotency key — and the parsed `input` as `jsonb`, redacted
through **core's own** `isRedactedKey` table, the one `defineEnv({ secret: true })` extends. So a
value that renders `[redacted]` in a log line cannot be plaintext in the audit table, and a
boxed `Secret` is redacted by value wherever its key sits. What never reaches a column: the `Ctx`
itself (`ctxOf` spreads every installed service onto it, and an HTTP surface's is a
`RequestContext` carrying the caller's `Authorization` and `Cookie`), and the thrown value behind
a failure — the row keeps `failure.code`, never the throwable.

The table has **no purge**, deliberately, and it is the one framework table that does not: a
stale idempotency row is meaningless while a stale audit row *is* the record, and "how long" is a
legal answer that differs per app. Pruning or partitioning `x_audit` is yours.

A denial is recorded because `invoke` wraps the whole path — `guardAction` throws **before** `handle`,
so nothing you could write around your own handler would ever see one. That is the reason this
lives in the framework and the row does not.

**Failure is loud, both ways.** `audit: true` with no sink installed is `X_AUDIT_SINK_MISSING`,
raised before the input parse — the one audit failure with no committed write behind it. A sink
that refuses a **successful** record is `X_AUDIT_SINK_FAILED`: the deliberate opposite of the
cache tier's `bestEffort`, because a dropped cache entry expires by TTL and the stack heals
itself while nothing ever re-derives an audit row that was never written. It is post-commit all
the same, and the error says so.

**Its `fix:` branches, because only one of the two is ever true.** Retrying is safe exactly when
*this invocation* went through the idempotency store — then the settled record replays and the
audit row is re-attempted without re-running the handler. It did not when the action is not
`idempotent`, **and it did not when the action is `idempotent` but the caller sent no
`Idempotency-Key`**: `invoke` reads `def.idempotent === true ? (options.idempotencyKey ?? null)
: null`, so both collapse to the same `null`. In that case the error says *do not retry* and
names the edit — telling a caller to re-run a committed mutator is worse than saying nothing.
`meta.replayable` carries the same fact to `--json`.

A sink that refuses a **denied or failed** record is logged as
`audit.sink.failed` and the original error still reaches the caller: answering
`X_AUDIT_SINK_FAILED` there would hide the `X_FORBIDDEN` from whoever has to act on it.

Your house rule goes in a wrapper, not in a config option — the same shape as `tenantEntity()`:

```ts
// apps/web/shared/base/audited-mutator.ts — the app's convention, written once
import { mutator, type MutatorDef } from '@ultimat3/action';
import type { StandardSchemaV1 } from '@ultimat3/schema';

/** Every write in this app is recorded and retryable — declared once, not at forty call sites. */
export const auditedMutator = <I extends StandardSchemaV1, O extends StandardSchemaV1>(
  def: MutatorDef<I, O>,
) => mutator({ ...def, audit: true, idempotent: true });
```

Nothing downstream can tell the difference: `isMutator()` is structural and `registerActions`
names the object in place, so every projection, the manifest and admin CRUD work on it exactly
as on a hand-written one.

The row it produces is the app's, and so is every question the framework refused to answer —
which fields, whose tenant, chained or not, kept how long:

```ts
// apps/web/runtime.ts — every name below but `runtime` is the app's own
import { type RuntimeOverrides } from '@ultimat3/cli/serve';
import { type Actor, type Ctx } from '@ultimat3/core';

declare function chainHead(ctx: Ctx): Promise<string>;
declare function orgOf(actor: Actor): string;
declare function subjectOf(name: string, input: unknown): string;
declare function impersonatorOf(actor: Actor): string | null;
declare function sha256(prev: string, record: unknown): Promise<string>;

declare module '@ultimat3/core' {
  interface CtxServices {
    readonly db: { readonly auditRows: { insert(row: Record<string, unknown>): Promise<unknown> } };
  }
}

export const runtime = { auditSink: {
  async write(record) {
    const { ctx } = record;                             // the services a sink needs to write a row
    const prev = await chainHead(ctx);                  // hash-chained: the app's choice
    await ctx.db.auditRows.insert({
      orgId: orgOf(ctx.actor),                          // tenancy: derived from the actor
      subjectId: subjectOf(record.name, record.input),  // queryable by subject: the app's index
      actorId: impersonatorOf(ctx.actor) ?? ctx.actor.id,
      at: record.at, outcome: record.outcome, code: record.failure?.code ?? null,
      prevHash: prev, hash: await sha256(prev, record),
    });
  },
} } satisfies RuntimeOverrides; // apps/web/runtime.ts
```

## The audit trail, for a subject export or erase

`auditSubjectTarget({ executor, actor?, placeholder? })` is `x_audit` as a `defineSubject({ targets
})` entry (`@ultimat3/jobs`). The export pages the rows the subject acted in, or was acted for, by
id (`AUDIT_SUBJECT_COLUMNS`); the erase never deletes a trail row — it overwrites `actor_id` and
`on_behalf_of_id` with `placeholder` (`'erased'`) and `input` with `null`, a bounded batch per
statement. `actor` defaults to the subject's key. Keeping the person too is the app's call:
`{ target, retain: '<why>' }`.

## Contract tests

`publishPost.contract()` returns four assertions. Run them; the first three throw `X_CONTRACT_DRIFT`.

| Assertion | Holds when |
|---|---|
| input schema rejects garbage | the invocation fails `X_INPUT_INVALID` — that code, not any failure |
| policy denies an anonymous actor | the invocation fails with an `ActionDeniedError` |
| OpenAPI document contains its operation | the action's path, in the document built from the WHOLE registry (plus this action when a test drives an unregistered `.named()` twin), is this action's operation — a second registered action deriving the same route fails it |
| handler survives generated input | 16 runs (`exerciseAction`, `exercise.ts`) of input `arbitrary()` draws from `input:`, seeded by the name, each in a rolled-back transaction (`tx-scope.ts`): every answer is the output or a coded refusal under 500, and at least one run reached the handler |

The denial assertion sends an input synthesized from `input:`'s own schema — required keys
only, formats included — because a payload the schema rejects never reaches a policy. It
asserts the denial, not `X_FORBIDDEN`: a denial carries the policy decision's own code, and
`can()` answers a null actor with `X_UNAUTHENTICATED`.

```ts
import { type Actor, type Ctx } from '@ultimat3/core';
import { type Action, t } from '@ultimat3/action';

declare const myCtx: Ctx;

declare const actor: Actor;
const PostView = t.object({ id: t.uuid, orgId: t.uuid, title: t.string });
const PublishPostInput = t.object({ postId: t.uuid });
declare const publishPost: Action<typeof PublishPostInput, typeof PostView>;
declare const orgId: string;
declare const postId: string;

publishPost.contract({
  garbage: 42,                                 // what the input schema must reject
  input: { postId, orgId },                    // when the synthesized one cannot fit
  ctx: myCtx,                                  // default: an anonymous context
  exercise: { actor, input: (drawn) => ({ ...drawn, postId }) }, // or { off: '<reason>' }
})
```

`exercise` is required unless the policy admits an anonymous caller
(`X_CONTRACT_EXERCISE_UNDECLARED`). A defect is `X_CONTRACT_DEFECT` (`meta.run`, `meta.input`,
`meta.failure`, and a `bun test <file> -t '<name>'` that replays it); no run reaching the handler
is `X_CONTRACT_EXERCISE_UNREACHED`. Full rules: [Testing](https://github.com/developerz-ai/ultimate/wiki/Testing#the-exercise-assertion).

Pass `input:` when the schema carries a constraint the IR cannot invert (a bare `pattern`) or
when `row:` needs an id that resolves. Anything thrown *before* the policy decides is drift,
never a pass — the assertion says which code got in the way and names `input:` as the fix.

## `@ultimat3/action/loader` — where an export is named

`registerAction(name, action)` / `registerActions(module)`: what `defineApi` and `x`'s module scan
call to stamp an export's name onto it, and what a framework fixture calls to name one action.
Never on the `.` barrel — an app hands its modules to `defineApi` (`loader.test.ts` pins both).

## `@ultimat3/action/adapter` — the stores' installers and the handler override

The boot's installers live here, never on the `.` barrel: `installIdempotencyStore(store)` and
`installMeterStore(store)` each return a release that removes that install alone, in any order, beside
`resetIdempotency()` / `resetMeterStore()`, the port types and the errors a store throws. An app
swaps a store with `idempotencyStore:` / `meterStore:` in `apps/<app>/runtime.ts`.

`batchedAuditSink(sink, { maxRecords?, maxDelayMs? })` is group commit for any `BatchAuditSink`
(an `AuditSink` with `writeMany`): `flush()`, `close()` (flush, then drop its drain hook) and
`pending`. `postgresAuditSink({ groupCommit })` is this over the Postgres sink.

`overrideHandler(action, handle | undefined)` puts a test double where `handle` is, on every
surface — a direct call, `.as()`, HTTP, MCP, `.job()`, `.stream()` (the drain reads it per call).
The policy, the rate limit, the input parse, the meter, idempotency and the output parse still run
around it; `undefined` restores the declared handler. `@ultimat3/testing`'s `stub()` drives it.

## Errors

| Code | When | Fix |
|---|---|---|
| `X_ACTION_DUPLICATE` | two actions registered under one name | rename one export |
| `X_ACTION_PATH_DUPLICATE` | two actions derive one HTTP path (`archiveOrder` / `archiveOrders`) | rename one export |
| `X_ACTION_POLICY_MISSING` | registration without `policy:` | add `policy: can('…')` |
| `X_RATE_LIMIT_INVALID` | `rateLimit:` with a non-positive or non-finite half — `windowMs: 0` refills infinitely. Owned by `@ultimat3/http`, which owns the conversion | make both positive, or delete the block |
| `X_METER_EXCEEDED` | a `meter:`'s allowance for the current UTC period is spent, or a `drawMeter` amount would pass it; `meta.resetsAt` and `Retry-After` say when it resets | wait, or raise what `meter.limit` resolves to for the tenant. A `drawMeter` amount larger than the whole limit fits no period, carries no `Retry-After` and is `terminal` for a job: raise the limit, or, above 0, split the work into draws within it |
| `X_METER_INVALID` | a `meter:` with a bad name, period or `warnAt`, half a `warnAt`/`onWarn` pair, or a limit resolving to anything but a whole number ≥ 0; a `drawMeter` with a bad amount (a positive safe integer) or key (1–255 chars, no NUL or lone surrogate), or an installed store that does not declare `keyedDraws: true` | fix the declaration the cause names |
| `X_ACTION_DEPRECATION_INVALID` | `deprecated:` with a `since`/`sunset` that is not a date | use an ISO-8601 instant |
| `X_INPUT_INVALID` | input failed the Standard Schema. Carries the rejections **twice**: the flattened line in `cause`, and the structured list in `meta.issues` — one value rendered two ways, `As of 2026-08-24` | `x actions show <name> --json` |
| `X_IDEMPOTENCY_CONFLICT` | key reused with a new payload / still in flight | new key, or retry later |
| `X_IDEMPOTENCY_KEY_INVALID` | `Idempotency-Key:` sent blank (`Headers.get()` answers `''`, not `null`) or past 255 characters | send one unique value per request, or omit the header |
| `X_IDEMPOTENCY_NOT_SHARED` | `configureIdempotency({ scope: 'shared' })` over a per-process (or scope-less) store | install `postgresIdempotencyStore({ executor, origin, reclaimAfterMs })` at boot |
| `X_IDEMPOTENCY_REPLAYED_FAILURE` | a retried key replays a first attempt that failed and carried no framework code of its own | read the first attempt, then send a fresh key |
| `X_IDEMPOTENCY_RESERVATION_LOST` | a settle inside the handler's transaction matched no record: the attempt outlived the request deadline and a retry took the key. This attempt's transaction rolls back | resend with the same `Idempotency-Key` |
| `X_MUTATOR_NOT_IDEMPOTENT` | `mutator()` declared without `idempotent: true` | add `idempotent: true` to the definition |
| `X_IDEMPOTENCY_STATUS_UNKNOWN` | `x_idempotency.status` holds a word this build has no branch for — written by a newer deploy | finish the rollout onto the build that writes it, then reconcile those requests — never DELETE the rows, which frees the key to run an already-committed action a second time |
| `X_CONTRACT_DRIFT` | client/server build skew, missing spec entry | reload / `x verify --only contract` |
| `X_CONTRACT_DEFECT` | a generated legal input made the handler throw uncoded, fail its output, or answer a coded 5xx | the replay command in `fix:` |
| `X_CONTRACT_EXERCISE_UNREACHED` | no generated run reached the handler | `.contract({ exercise: { actor } })` with a permitted actor, or bind a row with `exercise.input` |
| `X_CONTRACT_EXERCISE_UNDECLARED` | `.contract()` on a guarded action with no `exercise`, or a blank `off` | `.contract({ exercise: { actor } })` or `{ exercise: { off: '<reason>' } }` |
| `X_RPC_FAILED` | registered, thrown by nothing since 21.0.0 — a non-`problem+json` failure is core's `X_CLIENT_TRANSPORT_FAILED` now, as for a query | match `X_CLIENT_TRANSPORT_FAILED` instead |
| `X_ACTION_UNREGISTERED` | projected before `defineApi()` named it | hand its module to `defineApi` at boot |
| `X_AUDIT_SINK_MISSING` | `audit: true` and no sink installed — raised before the input parse | `auditSink: postgresAuditSink({ executor })` in `apps/web/runtime.ts` |
| `X_AUDIT_SINK_FAILED` | the sink refused the record for an attempt that **succeeded** | fix the sink — then retry the same `Idempotency-Key` if this call carried one, else reconcile by hand |

Denials re-throw the policy layer's own codes (`X_FORBIDDEN`, `X_UNAUTHENTICATED`) —
this package never invents an authz code.

The client does the same with the server's: a `problem+json` failure comes back as a
`RemoteActionError` keeping the code the server sent, marked `meta.origin: 'remote'` because
the browser bundle may never have registered it, and linked only to a page that exists — the
server's own `docs`/`type` when it sent an `http(s)` one, this build's registered link when it
knows the code, otherwise the error index. A per-code URL is never synthesized for a code
nothing here declares. The document's root `requestId` lands on `meta.requestId` (core's
`withRequestId`), so a report names the request support can find.

A document carrying an `issues` member arrives parsed as well: `meta.issues`, read by
`issuesFromWire` — a wire value, so the list is rebuilt member by member and a list this build
cannot read is dropped whole rather than half-kept, leaving `cause` (which still holds every
rejection) as the answer. It is exported for the island that posts with a plain `fetch` and holds
the body itself.

### Error classes

Every error class `src/index.ts` exports, for `instanceof` inside one process. Across a wire or
a job boundary the class is gone and the `code` is what survives — match on that.

| Class | Code | Declared in |
|---|---|---|
| `ActionDeniedError` | the policy denial's own code (`X_FORBIDDEN`, `X_UNAUTHENTICATED`, …), kept on `.denial` | `src/errors.ts` |
| `AuditSinkFailedError` | `X_AUDIT_SINK_FAILED` | `src/errors.ts` |
| `ContractDriftError` | `X_CONTRACT_DRIFT` | `src/errors.ts` |
| `IdempotencyConflictError` | `X_IDEMPOTENCY_CONFLICT` | `src/errors-idempotency.ts` |
| `IdempotencyKeyInvalidError` | `X_IDEMPOTENCY_KEY_INVALID` | `src/errors-idempotency.ts` |
| `IdempotencyReplayedFailureError` | `X_IDEMPOTENCY_REPLAYED_FAILURE` | `src/errors-idempotency.ts` |
| `IdempotencyReservationLostError` | `X_IDEMPOTENCY_RESERVATION_LOST` | `src/errors-idempotency.ts` |
| `InputInvalidError` | `X_INPUT_INVALID` | `src/errors.ts` |
| `MutatorNotIdempotentError` | `X_MUTATOR_NOT_IDEMPOTENT` | `src/errors-idempotency.ts` |
| `OutputInvalidError` | `X_OUTPUT_INVALID` | `src/errors.ts` |
| `RemoteActionError` | the code the server sent, verbatim — `meta.origin: 'remote'` | `src/errors.ts` |
| `RpcFailedError` | `X_RPC_FAILED` | `src/errors.ts` |

## Boundaries

Tier 3. Imports `@ultimat3/core`, `schema`, `cache`, `db`, `storage`, `entity`, `policy`, `http`. Never imports
`query`, `jobs`, `realtime` (same tier) or anything above it — those import *this*.

## Supporting exports

`As of 2026-11-02`.

| Name | What |
|---|---|
| `IdempotencyOutputUnserializableError` | the class behind `X_IDEMPOTENCY_OUTPUT_UNSERIALIZABLE` |
| `IdempotencyRunCeilingError` | the class behind `X_IDEMPOTENCY_RUN_CEILING` |
| `parseActionInput(schema, raw, name)` | `invoke`'s input parse, alone: the parsed value, or the same `X_INPUT_INVALID` (line and `issues`) `invoke` throws. `@ultimat3/ai` holds an agent eval's tool double to it |
