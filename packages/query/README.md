# @ultimat3/query 🔎

A read. Optionally live. Never a mutation — writes are `action`.

`bun add @ultimat3/query` · guide: [Queries And Live Queries](https://github.com/developerz-ai/ultimate/wiki/Queries-And-Live-Queries)

```ts
import { from, query, t } from '@ultimat3/query';
import { can } from '@ultimat3/policy';
import { database, entity, timestamp, uuid } from '@ultimat3/entity';

const posts = entity('posts', {
  tenant: 'orgId',
  columns: { id: uuid().primaryKey(), orgId: uuid(), createdAt: timestamp().defaultNow() },
});
const db = database({ posts });
type Post = typeof posts.$row;
declare const orgId: string;

export const liveFeed = query({
  input: t.object({ orgId: t.uuid }),
  policy: can('feed:read'),
  live: true,
  mcp: { expose: true, description: 'The org feed' },
  sql: ({ orgId }) =>
    from<Post>('posts', () => db.posts.where({ orgId }).all())
      .where({ orgId })
      .orderBy('createdAt')
      .limit(50),
});

const rows = await liveFeed({ orgId });        // typed rows, policy enforced
```

Register once at boot: `defineApi({ queries: [liveQueries] })` in `apps/web/api/index.ts`. Export
names become query names, which the manifest, the live protocol and `/_x` all address.
`registerQuery`/`registerQueries` are `x`'s loader's (`@ultimat3/query/loader`), never the barrel's.

## One declaration, five projections

Every projection is a method on the query itself. A query has no `.def`.

| Call | Gives |
|---|---|
| `liveFeed({ orgId })` | the rows, policy enforced, through the cache tiers |
| `liveFeed.as(actor, { orgId })` | the same read as another actor — the surrounding context is untouched, `null` is signed out |
| `liveFeed.page({ orgId }, { first: 20, after })` | one bounded page plus the signed cursor that continues it. There is no `offset` |
| `liveFeed.live({ orgId })` | the `LiveQuery` `@ultimat3/realtime` subscribes to, carrying the same policy object |
| `toolFrom(liveFeed)` | the MCP read tool, from `@ultimat3/mcp` — named `liveFeed`, exactly what `tools/list` serves, reading fresh through `sourceFor` with the same policy object. There is no `liveFeed.tool()` (`As of 25.0.0`): it was a second projection a tier below the served one |
| `liveFeed.client({ baseUrl })` | `GET /_x/query/live-feed?orgId=…`, typed both ways. `.page(input, { first, after })` on the same method reads one page over the wire |
| `liveFeed.describe()` | the manifest row |
| `liveFeed.contract({ exercise: { actor } })` | the generated contract suite: the read survives 16 generated legal inputs (`exerciseQuery`), seeded by its name. `exercise` is required unless the policy admits an anonymous reader; `{ off: '<reason>' }` skips it out loud |

The route on the other end of that client is `toQueryRoute(liveFeed)`, and — `As of 2026-08` —
`x dev` and a container both mount it for every registered read, the framework's job, not the
app's. The search string is coerced at the wire and validated by the read's own schema, so a bad
`orgId` is the query's `X_INPUT_INVALID` and a 400; the answer is `no-store`, because the URL
names no actor while the rows are scoped to one.

`queryClient` is the same method for **every** registered read at once — the read half of
`@ultimat3/action`'s `rpc`, and the one spelling available to a surface that may not import a
feature:

```ts
import { can } from '@ultimat3/policy';
import { from, query, queryClient, t } from '@ultimat3/query';

type Post = { readonly id: string; readonly slug: string };
declare const posts: readonly Post[];

const publicPost = query({
  input: t.object({ slug: t.string }),
  policy: can('post:read'),
  sql: ({ slug }) => from<Post>('posts', posts).where({ slug }).limit(1),
});

// In an app: `import type { Api } from '../api'`, a TYPE, so no module-graph edge.
interface Api {
  readonly queries: { readonly publicPost: typeof publicPost };
}

export const queries = queryClient<Api['queries']>({ baseUrl: '' });
const [post] = await queries.publicPost({ slug: 'hello' }); // typed input, typed rows
console.log(post?.id);
```

Both spellings run `queryClientMethodFor`, so a read has one URL however it is addressed.

A read may pin its URL: `query({ …, http: { path: '/orders/:id' } })` is served at `GET /orders/:id`
in place of `/_x/query/<kebab>`. Each `:param` is a required `t.string` key of `input:`
(`X_QUERY_HTTP_PATH_INVALID` at `query()`); the URL's value joins the search string before the
input is parsed, and a search string naming it differently is 400 `X_HTTP_PATH_INPUT_CONFLICT`.
`read.client()` fills the URL; `queryClient` by name cannot see a pin. `queryHttpPinOf(read)` is
the manifest's `{ path, method: 'GET' }`.

`queryClient<Api['queries']>` typechecks at any app size: `client-scale-pins.ts` compiles it over
100 reads in 50 modules — a list read, its `.page` and a `single: true` read — on every `typecheck`.

Every read goes through `@ultimat3/core`'s **`clientTransport`** — the one browser HTTP function,
`As of 2026-09-22` (21.0.0). There is no `fetch` call in this package: the `fetch` option is handed
on as the transport's `fetchImpl`. The transport owns `Accept`, the trace/budget headers, the
principal fence, and the error decode — a non-`problem+json` failure (a gateway's HTML) is core's
`X_CLIENT_TRANSPORT_FAILED`, a `problem+json` one is the server's own code, verbatim.

### One object — `single: true`

A detail read declares `single: true`. The route answers the first row as the body and **404
`X_NOT_FOUND`** when `sql` returns none (a list read answers `200 []`), refuses `_first`/`_after`
(400), and `openapi.json` documents one object with a `404` and no page controls. `.client()` and
`queryClient` type it `Promise<TRow>` with no `.page`. In process nothing moves: `postById({ id })`,
`.as()`, `.page()` and `.live()` still answer `readonly TRow[]`, so opting in breaks no `[0]`
already written. `As of 2026-09-29`. **`tool().read()` answers as the route does**
(`As of 2026-10`): the row itself, and `X_NOT_FOUND` when `sql` returns none — an agent given `[]`
for a missing id read "found, and empty" where HTTP said 404. The tool `@ultimat3/mcp` serves over
`tools/call` answers the same two ways.

```ts
import { can } from '@ultimat3/policy';
import { from, query, queryClient, t } from '@ultimat3/query';

type Post = { readonly id: string; readonly title: string };
declare const posts: readonly Post[];

export const postById = query({
  input: t.object({ id: t.uuid }),
  policy: can('post:read'),
  single: true,
  sql: ({ id }) => from<Post>('posts', posts).where({ id }).limit(1),
});

const queries = queryClient<{ postById: typeof postById }>({ baseUrl: '' });
const post: Post = await queries.postById({ id: '018f4a1c-1b2c-7d3e-8f90-abcdef012345' }); // or X_NOT_FOUND
const rows: readonly Post[] = await postById({ id: post.id }); // in process: still the rows
```

### Records — `rows:` puts a read's answer in the page's store

```ts
import { entity, text, uuid } from '@ultimat3/entity';
import { allow } from '@ultimat3/policy';
import { from, query, t } from '@ultimat3/query';

const Post = entity('post', {
  columns: { id: uuid().primaryKey(), orgId: uuid(), title: text({ max: 120 }) },
});
type PostRow = { id: string; orgId: string; title: string };
declare const list: (orgId: string) => Promise<readonly PostRow[]>;

export const postList = query({
  input: t.object({ orgId: t.uuid }),
  policy: allow('public'),
  rows: Post.$schema, // the entity's row schema — typed against what `sql:` answers
  sql: ({ orgId }) => from<PostRow>('posts', () => list(orgId)).where({ orgId }).orderBy('id'),
});
```

With `rows:` naming an **entity's** row schema, the route answers `x-ultimate-records: 1` and the
record envelope `{ data, records }` on EVERY answer — `records` is `{}` when no row came back, so
the operation has one body shape and one OpenAPI schema; the typed client adopts
`records` into `pageClient().store` and returns `data` — the same rows, the same type. Without it,
or with a schema no `entity()` branded (a `t.object` look-alike, a `.pick()`ed partial), the wire
is the bare rows, byte-identical to before. `rows:` exists because a read's `sql:` names its table
as a STRING, so nothing else carries a schema the envelope could be derived from.

**Any introspectable `rows:` is also the published row** (`As of 2026-11`), entity or not:
`openapi.json` and a mount's document print its members inline in the list, the page envelope and
the single answer, and `x.manifest.json` carries the same wire schema, so `x verify` refuses a
member removed, retyped or made optional without a major. One narrowing, `toWireOutputSchema`, the
one the MCP tool's `outputSchema` uses. No `rows:`, or one that cannot be introspected: the bytes
it had (`items: {}`).

### Flight control — `clientFlight`, opt-in

A typed read is one dispatch and nothing else until a `flight` is installed. With one, N concurrent
identical reads become ONE dispatch, a fence can retire everything issued before now, and a failure
worth sending again is sent again on `@ultimat3/core`'s one backoff curve.

```ts
import { clientFlight, isSuperseded } from '@ultimat3/core';
import { queryClient } from '@ultimat3/query';

declare const session: () => { userId: string };
declare const baseUrl: string;
type Api = { queries: Record<string, never> };

const flight = clientFlight({
  principal: () => session().userId,   // dedup is OFF without this — see below
  retry: { attempts: 3 },              // default is `attempts: 1`, i.e. no retry
  deadlineMs: 10_000,
  limit: { maxConcurrent: 6, maxQueued: 12 },
});

export const queries = queryClient<Api['queries']>({ baseUrl, flight });

// A route change, a sign-out, a tenant switch: everything already issued stops being addressed
// to anybody, and every read still open is aborted.
flight.bump();
```

| Rule | Why it is that way |
|---|---|
| the dedup key is `[principal, url]`, and **no principal means no dedup** | a key that is only the URL lets one caller join another's still-open read across a sign-in or a tenant switch |
| a caller-supplied `signal` is **never** shared | the leader owns the request, so one caller's abort would cancel every other caller's read; refcounting joiners is the "correct" fix and this is the one that cannot be wrong |
| `{ fresh: true }` opts one read out | the case it exists for is "this read exists BECAUSE something just changed", which must not join a dispatch that left before the change did |
| every joiner parses its own rows | what is shared is the immutable body TEXT; handing two callers one array hands each of them the other's edits |
| a fenced answer is `X_SUPERSEDED`, never a failure | `isSuperseded(error)` is the read; a caller that cannot tell it from a refusal retries a request its own context has already replaced |
| an **unclassified** throw is not retried | core's `retryDecision` retries anything nobody classified — a caller's own `AbortError` included. A client retries a declared `retryable`/`retry-after`, plus a dispatch that produced no response at all |
| a deadline is `X_TIMEOUT` | core's code, already classified `retryable`, so a caller's own loop needs no table |

`clientFlight` is **`@ultimat3/core`'s**, and imported from there, `isSuperseded` with it.
It shipped as a byte-identical copy here and in `@ultimat3/action` (both tier 3, neither may import
the other); the copies are gone, and since 25.0.0 so are the re-exports: one value, one import
path (`X_HELPER_COPY`, `bun run flight-copies`). The types `ClientFlight` and `ClientRetry` stay
re-exported, because `queryClient`'s options name them.

Bundle cost is why `ClientFlight` is a TYPE inside `client.ts` and never a value. Importing
`queryClient` alone through this package's barrel, `bun build --target=browser --minify`,
`As of 2026-09-22`: **19,026 B** before the move to `clientTransport` (20.2.1), **24,114 B** after.
The growth is core's transport and its graph (`client-transport.ts`, `client-problem.ts`,
`record-envelope.ts`, `client-scope.ts`, `record-sink.ts`); `client.ts` itself got smaller. The
12,755 B this page quoted before was no longer true at 20.2.1 — re-measure, never quote.

The declaration is lifted too: `.input`, `.policy`, `.cache`, `.mcp`, `.isLive`. `sql` is not
among them — it lives in a private store inside `read.ts`, so `sourceFor` is the only thing
that can build a source and there is nowhere for a second authz path to hide. Something that
merely looks like a query (`kind: 'query'`, no declaration) is `X_QUERY_FOREIGN`.

### Skipping the policy costs a written reason

Two reads have no subscriber to decide about: developer tooling that returns the statement and no
rows (`explainQuery`, `describeSql`), and the shared, subject-less window a sync node builds once per
`(query, input)`. Both say so, in words:

```ts
import { type AnyQuery, sourceFor } from '@ultimat3/query';

declare const target: AnyQuery;
declare const input: unknown;

const source = await sourceFor(target, input, {
  unenforced: 'a scaffolded test asserts the SQL text; the policy is asserted separately',
});
```

A blank reason is refused before the source is built. It is a string and not a boolean for the
reason `@ultimat3/entity`'s `crossTenant(reason, fn)` is: `enforce: false` reads exactly like
forgetting the policy, and the reason is what tells the next reader which of the two it is.

## What each file owns

| File | Job |
|---|---|
| `query.ts` | the primitive, `describeQuery`, `queryHash` |
| `read.ts` | the one read path — `runQuery`, `sourceFor` — and the declaration store |
| `parsed-input.ts` | `parsedQueryInput(query, raw)` — the input every key over `(query, input)` hashes |
| `facade.ts` | binds each projection to the query; re-implements none of them |
| `mcp-tool.ts` | the MCP read descriptor |
| `client.ts` | the typed read client (browser-safe) |
| `loader.ts` | `@ultimat3/query/loader` — `registerQuery`/`registerQueries`, for `x`'s loader and framework fixtures; never the barrel |
| `adapter.ts` | `@ultimat3/query/adapter` — `overrideRows`, the test seam `@ultimat3/testing`'s `stub()` drives, and `QueryClient` / `QueryClientOptions`, the client's own shape |
| `http.ts` | the route projection — `GET /_x/query/<kebab>`, the URL the client derives |
| `page-controls.ts` | `_first` / `_after` — the two search-string keys that page the route, split out and judged at the wire against `MAX_WIRE_PAGE_SIZE` (500) or the read's `maxPage`; `assertMaxPage` |
| `validate.ts` | the input parse: `X_INPUT_INVALID` carrying `issues` (by path) and `issuesTruncated` — action's `validate.ts` twin |
| `validate-unknown-keys.ts` | a key the schema does not declare (`?limt=1`) is refused as `X_INPUT_INVALID`, one issue per key naming the nearest declared one, and the fix line names the rename — or the removal, when the object already carries that name (#1281, 32.0.0) — on every build, `parsedQueryInput` included. The route's own `_first`/`_after`/`_token` come off before the parse |
| `openapi.ts` | the read half of `openapi.json` — one `GET` path item per registered query, publishing a declared `rows:` |
| `openapi-errors.ts` | a read operation's `responses` with its declared `errors:` in them |
| `declared-errors.ts` / `declared-errors-contract.ts` | `errors:` judged around `sql` and `execute`; `.contract()`'s scan of `sql`'s source |
| `contract-test.ts` / `exercise.ts` | `.contract()`: the exercise assertion, a twin of `@ultimat3/action`'s; its three `X_CONTRACT_*` codes are borrowed |
| `live.ts` | the `LiveQuery` descriptor `@ultimat3/realtime` subscribes to |
| `matcher.ts` | change event → how it moves the window (`add` / `update` / `remove` / `refill`); the rows are the read's to say |
| `pagination.ts` | `paginate()` — keyset pages over core's cursor codec |
| `sql.ts` | `explainQuery()` — the generated SQL, verbatim |
| `audit-gate.ts` | `audit: true` — the only file that calls an `AuditSink`; one record per call, an audited source per `execute()` |
| `audit-errors.ts` | `X_QUERY_AUDIT_SINK_MISSING` / `X_QUERY_AUDIT_SINK_FAILED` |
| `cache.ts` · `cache-fill.ts` | request memo · tag-keyed tiers, one invalidation graph |
| `source.ts` | the `SqlSource` contract + `from()`, the in-memory reference |
| `column-kinds.ts` | `kindsOf(relation)` — the declared kind of each column, which every comparison is decided by |
| `sealed-shape.ts` | a live read may not filter or order on a `.sealed()` column — refused at subscribe |
| `live-collation.ts` | a live read ordered by a declared text column not `collate('C')` — refused at subscribe, `X_LIVE_ORDER_COLLATION` |
| `live-range.ts` | a live read, or its policy's scope, comparing such a column with `gt`/`gte`/`lt`/`lte`: said once per query and column, `query.live.range_collation` |
| `scope-compose.ts` | a `scoped()` policy's predicate composed into the read before the page is cut; the rule per row, for a scoped and for a `live: true` read; `assertLiveScope` and `inLiveScope`, a live subscriber's half |
| `policy-warnings.ts` | what a read says, once, about a policy it could not apply as written: `query.policy.row_unasked`, `.column_unselected`, `.live_scope_after_cut`, `.rule_threw` |
| `row-tally.ts` | what a rule did about the rows of one read: which error is a row's, when the read fails with it, and that a short answer is not kept |
| `cache-lease.ts` | `ttlMs` / `negativeTtlMs` of one tier read |
| `page-window.ts` | the rows one page serves and where the next resumes — from the rows the source read; a bounded refill past rows a rule dropped |
| `download.ts` | `query({ download })` — the declaration, the in-process file, the mint and the serve |
| `download-token.ts` | the `_token`: claims sealed with core's `seal()`, opened against one query, one input, the clock |
| `download-http.ts` | the route's two answers — mint JSON or the file: `content-disposition`, one `Range:` window, `no-store` |
| `download-errors.ts` | `X_QUERY_DOWNLOAD_INVALID` / `_ONLY` / `_TOKEN_INVALID` / `_TOKEN_EXPIRED` |
| `search-string.ts` | the input as a search string — what the client sends and a minted URL carries |
| `input-null-error.ts` | its one refusal, a `null` inside a list; a leaf, so the browser client carries no titles table |

## Live queries

`live: true` produces a descriptor with four parts:

| Part | Why |
|---|---|
| `shape` | the matcher decides from the shape whether a change moves the window, never by re-parsing SQL |
| `reads` | entities + tags this read depends on — the change-feed filter |
| `policy` | evaluated **per subscriber**, on subscribe and on every fanout |
| cursor | `resume()`'s own state: epoch, query hash, version, seek key. The sync node reads none of it ([below](#cursor-tradeoff-the-reconnect-risk-stated-plainly)) |

### `subscribes:` — the one fact about a live read nothing can derive

```ts
import { from, type QueryPolicy, query, t } from '@ultimat3/query';

interface PostSummary {
  readonly id: string;
  readonly orgId: string;
  readonly createdAt: Date;
}

declare const feedRead: QueryPolicy;
declare const repo: () => Promise<readonly PostSummary[]>;

export const liveFeed = query({
  input: t.object({ orgId: t.uuid }),
  policy: feedRead,
  live: true,
  subscribes: ['posts'],   // the table `x db gen` grants REPLICA IDENTITY FULL
  sql: ({ orgId }) => from<PostSummary>('posts', repo).where({ orgId }).orderBy('createdAt'),
});
```

Logical replication carries no old row on an `UPDATE` unless the table is `REPLICA IDENTITY FULL`,
so no patch can be computed and `@ultimat3/realtime` refuses the subscription. The table name lives
inside `sql:` — a callback nothing can invoke without valid input — so `x db gen` has no way to
work it out and needs it declared.

Optional: a read that declares nothing behaves exactly as it did, and the generator emits nothing
for it. It is **checked, not trusted** — `toLiveQuery` refuses at the first subscribe when the
relation the read resolves to is not among the declared names (`X_QUERY_SUBSCRIBES_DRIFT`), because
a stale declaration grants the identity to the wrong table and leaves the right one unpatchable in
silence. An empty list, or one on a read that is not `live: true`, is refused at `query()`
(`X_QUERY_SUBSCRIBES_INVALID`). Naming more relations than the shape resolves to is legal — a join
reads relations the shape's single `entity` cannot name.

### Cursor tradeoff (the reconnect risk, stated plainly)

A cursor is not a snapshot, and it names no build. The sync node keeps the last changes of each window
and answers a page that reconnects from them (`As of 2026-12`, `packages/realtime/src/cursor.ts`):

| The page's cursor | The answer |
|---|---|
| within what this node kept of the window | the changes since, with no read of the database |
| older than what this node kept, over 5 minutes old, more than 250 changes behind, or without this app's signature | one bounded read, `limit` rows |

So a deploy alone forces no refetch. A pod that has just started answers with a read, because it kept
nothing yet; one whose window another page has already filled may answer with changes only, and the page
keeps the rows it holds, as the build before sent them. No setting changes that: `APP_VERSION` moves the
epoch below and nothing else here. The price of the first answer is memory, at most 1,024 changes or
1 MiB a window and 64 MiB a node.

`LiveQuery.resume()`, `initialCursor()` and `advance()` are another scheme, an epoch and a seek key.
Nothing in the framework calls them.

## A sealed column never rides on a row

A query has no output schema; nothing here strips a column. A `.sealed()` column is absent from
every projection because `@ultimat3/entity` answers it as a server-only (non-enumerable) property —
`row.password` on the server, nothing in `JSON.stringify(row)`.

| Projection | Sealed column |
|---|---|
| HTTP — list, `Page`, `single: true`, the record envelope | absent |
| MCP read, a `cache:` entry, a live snapshot | absent |
| a derived row `({ ...row, extra })` | absent |
| a derived row naming it `({ token: row.token })` | sent — the name is the statement |
| `query(input)` on the server | `row.password` reads the plaintext |

`sealed-egress.test.ts` holds one assertion per projection.

## A live read asks its row rule on every surface

`As of 2026-12`. A `live: true` query's rule is asked about each row over HTTP, MCP, on the server and by
`.page()`, as it is per delivered row on the socket: a row it refuses is dropped (`row-rule.test.ts`).

- Unless the framework built all of the rule and hands no part of it a row (`@ultimat3/policy`'s
  `decidesWithoutRow`: `can(permission)`, `canActor()`, `canInput()`, `allow()`, `deny()`, and
  `and`/`or`/`not` of those): it decides the same about every row, is asked once, and the read keeps its
  declared `cache.scope`. Not under `scoped()`: there every rule is asked about each row, and the read is
  cached per actor, live or not. A function of the app is never watched to find out whether it reads `row`.
- A page is cut from the whole read, its `.limit()` rows, after the rule: full while admitted rows are
  left, a cursor that names a served row and counts served rows, and never more than is left of the
  `.limit()`. One whole read per page, whose rule is asked about the rows of the page and the next one.
- A query that is neither live nor scoped hands its rule no row, and serves what `sql` returns. A rule
  that reads `row` there is logged once per query: `query.policy.row_unasked`, with the edit. So is a
  download whose rule reads `row` or is `scoped()`: it has no rows, and applies no scope.
- `assertLiveScope(policy, { actor, query }, relation)` refuses a live subscriber whose scope is an
  `or`/`via` tree, or compares a whole money, an array or bytes, which no comparison in memory answers;
  `@ultimat3/realtime`'s gate calls it after `guardQuery`, per subscriber. A scope of other conditions
  is asked of each row of the shared window: `inLiveScope(policy, { actor, query }, row, relation)`, the
  check `from()` runs over a filter, with `readRelation(name)` for the declared column kinds. That window is
  cut at its `.limit()` before anyone's scope; handed that limit as `cutAt`, it logs a row out of scope there,
  `query.policy.live_scope_after_cut`, once per query.
- `queryRowAdmitted(policy, { actor, input, ctx, query, row }, surface)` is the one question about a row,
  asked here and by the live gate, about the object the read returned. A rule that throws an error about the row did not admit it: the row is
  left out, the others are served, and the error is reported per query, rule and code or class
  (`query.policy.rule_threw`, with the `id` of the row it is met on first), and again every ten minutes
  while it goes on, with how many `rows` were left out. Which errors those are is a closed
  list, `isAboutRow` in `@ultimat3/policy`; any other fails the read. So does a rule that threw on more
  rows than it let through: `RowTally`, the optional last argument, is how a caller that reads several rows
  hears it. An answer a row was left out of is served and stored nowhere, the request memo included, and over HTTP
  it is `no-store` with no `ETag`.
- `commitReader()` asks the database which commits a read begun now would hold (`seen-commits.ts`): the
  change stream tells of one before other sessions see it, and a `sync` node reads because of it.
- A rule that reads a column the rows do not carry is handed `undefined`: `query.policy.column_unselected`
  names the query and the column once. Select it, or ask with `'hidden' in row`. It is a sample, found by
  running the rule once more over a stand-in, for the first row of a read it admits, refuses and throws
  on: a column that only a later row's way through the rule reads is not named. What it says of the
  stand-in decides nothing and is no `policy.decision`.

## A scoped policy narrows the read before the page is cut

A policy built with `@ultimat3/policy`'s `scoped(rule, (actor) => conditions)` hands its
conditions down: the read adds them to its `from()` builder as `.compare()` filters, so they are in
the SQL text, the live shape and every provider's `RowWindow.filters` — a viewer whose hidden rows
precede their visible ones gets a full page. The rule stays the authority and runs on every row the
narrowed source returns; a row it refuses is dropped (`read-scope.test.ts`).

- A scoped read's cache key is the ACTOR's, whatever `cache.scope` says: the rows are the actor's.
- An `unenforced` build (`sourceFor(…, { unenforced })`, the shared live window) composes no scope; the
  live gate asks each subscriber's conditions per row (`inLiveScope`).
- A `sql` that returns anything but `from()` is `X_QUERY_SCOPE_UNCOMPOSABLE` for whoever has conditions to
  compose, never served unscoped. Where the scope is `[]` there are none: it is served, the rule asked per row.
- An `or`/`and`/`via` node is added with `Builder.whereNode(node)` and handed to a function
  provider on `RowWindow.nodes`, in `@ultimat3/entity`'s shape: `chain.andWhereNode(node)` puts the
  whole scope in one statement. `from()` re-applies a node only when no `via` is under it; a provider
  that never looks into `nodes` while one is has its read refused. An item is a look, so a loop,
  `structuredClone(window)` and JSON are; the length and a spread of the window are none. That what was
  looked into was applied is not checked: a provider may ask a client of its own. One that applies them
  without looking says so: `from('posts', provider, { appliesNodes: true })`.
- Refused (`X_QUERY_SCOPE_UNCOMPOSABLE`): a tree on a LIVE read (the matcher patches a flat shape),
  and a `via` over `from()` given a list of rows (no statement to run the hop in, whatever is said of
  it) or a function that never looked into `window.nodes` and does not say `appliesNodes: true`.
- A rule STRICTER than its scope never ends a listing early: a page's cursor and `hasMore` come
  from the rows the source read, not the rows the rule left. Dropped rows are refilled from up to
  `RULE_REFILL_WINDOWS` (4) further windows; a page the bound cuts short still carries a cursor at
  the last row read. A declared `.limit()` counts source rows, as the whole read does
  (`page-window.ts`, `scope-page.test.ts`). A scoped read that is `live: true` is paged as above.

## Matcher support

| Shape | Result |
|---|---|
| equality / `!=` / `in` / range filters | whether a change moves the window. What its rows are is the read's to say: `@ultimat3/realtime` reads the window again and sends what moved |
| `orderBy` (any number of keys) | insert position computed, moves become remove + add |
| `limit` | tail eviction on insert, `refill` patch on removal |
| joins, aggregates, `group by`, subqueries | `X_MATCHER_UNSUPPORTED` with a fix line |
| a `.sealed()` column in a filter or an order | `X_MATCHER_UNSUPPORTED` — a change row carries no sealed column |
| an `orderBy` on a declared `text` column not `.collate('C')` | `X_LIVE_ORDER_COLLATION` at subscribe — the matcher orders by code point, Postgres by the column's collation (`en_US.utf8`: `apple` before `Banana`) |

An honest refusal beats a silently wrong result set, so unsupported shapes fail at
**subscribe** time, not on the first change event.

## `search()` — the query factory over a searchable entity

A model call is an `action` and a sweep is a `job`; a search is a **read**, so `search()` returns a
`query`. It inherits the policy, the cache tags, the MCP tool, the typed client, the route and its
manifest row — there is no ninth primitive.

```ts
import { type QueryPolicy, search, type SearchChain, t } from '@ultimat3/query';

interface PostRow {
  readonly id: string;
  readonly title: string;
  readonly createdAt: Date;
}

// `@ultimat3/entity`'s chain, crossed STRUCTURALLY: a real `db.posts` satisfies `SearchChain`
// as written, so this package holds no dependency edge on entity.
declare const db: {
  readonly posts: {
    where(filter: { readonly orgId: string }): {
      orderBy(column: keyof PostRow & string, direction: 'asc' | 'desc'): SearchChain<PostRow>;
    };
  };
};
declare const postRead: QueryPolicy;
declare const orgId: string;

export const searchPosts = search({
  input: { orgId: t.uuid },              // your own keys — `q` and `limit` are added
  policy: postRead,
  page: { max: 50, default: 20 },
  // The chain WITHOUT the term: tenancy, filters, and the order the page is served in.
  in: ({ input }) => db.posts.where({ orgId: input.orgId }).orderBy('createdAt', 'desc'),
});

// A query is CALLABLE — there is no `.run()`; `.as()`, `.page()` and `.client()` are the rest.
await searchPosts({ orgId, q: 'cats -dogs "exact phrase"' });
```

`search()` adds `.search(q)` and `.limit(limit)` and nothing else, which is what makes the term
unable to arrive any other way. A blank term is refused rather than answered with no rows — an
empty box is not an empty result set.

**It serves one page.** The rows come from the entity chain, which pages by its own signed cursor;
that cursor cannot cross the `SqlSource` seam, and slicing in memory instead would cut inside the
page the provider fetched and report `hasMore: false` at its edge. So a second page is
refused, and the cause names the chain — `db.posts.search(term).after(cursor).page()`.

| A request `search()` refuses | Answer |
|---|---|
| `q` of only whitespace (`?q=%20%20` passes `t.string.min(1)`) | **400** `X_INPUT_INVALID` |
| a cursor (`?_after=…`) | **400** `X_INPUT_INVALID` |
| a window that would cut rows (`?_first=1` with two matches) | **400** `X_INPUT_INVALID`, naming both edits: widen `first` to the read's `limit`, or narrow `limit` |

All three arrive on the request, so all three are the caller's. `As of 2026-10`; until then they
were core `assert`s — `X_INVARIANT`, a 500 blaming the server.

## Pagination is cursor-only

`offset` does not exist in this package on purpose: it makes the database count rows it
throws away (O(offset) per page), and any concurrent insert or delete before the offset
shifts every later page, so users see duplicates and holes. Cursors are opaque,
HMAC-signed, and bound to one query + arguments — a cursor from another query is
`X_CURSOR_INVALID`.

`query.page(input, { first, after })` is the only way to ask for one — `paginate` backs it and is
not exported, because a page is the read's own answer rather than an imported helper.

**A function `RowProvider` is handed the window** (`RowWindow`: `after`, `limit`, `order`,
`filters`; `As of 31.4.3`; `nodes`, a scope's tree, `As of 2026-11`). `from('posts', (window) => repo.page(window))` pushes the cursor down,
so a provider that reads a bounded window (a repository's top N) reaches every row: called with
nothing, it served page one's rows to every page and page two came back short. `from()` re-applies
the filter, order, seek and cut over what comes back, so ignoring the argument is still correct —
but a provider that honours `limit` must honour `after`, `order` and `filters` too
(`pagination-window.test.ts`; the reference app's `org-posts.ts` is the worked push-down).

### The input as a search string

`searchOf` (`search-string.ts`) writes it, for the typed client and a minted download URL alike;
`searchInputOf` (`input-shape.ts`) reads it back. Keys sorted, a `Date` as its ISO instant, an array
as a repeated key. A `null` or `undefined` inside a list has no spelling: the declaration is accepted, and sending one
is refused (`X_QUERY_INPUT_UNENCODABLE`, a rejection). Five keys are the framework's own, and an input member of that name is
`X_QUERY_INPUT_UNENCODABLE` at `query()`:

| Key | Carries |
|---|---|
| `_null` | the name of a member sent as `null`, one entry per member. `As of 2026-12` |
| `_empty` | the name of a member sent as `[]`, one entry per member. `As of 2026-12` |
| `_first` · `_after` | the page controls, below |
| `_token` | a download's signed grant ([`download:`](#download--a-file-at-a-short-lived-signed-url)) |

`{ assignee: null, state: 'open', teams: [] }` is `?_null=assignee&state=open&_empty=teams`. Until
2026-12 the client sent nothing for either, so `{ teams: [] }` on an optional member read as "no
filter" and answered every team's rows. A member named under one of the two and also sent as a value
is **400** `X_INPUT_INVALID`. A server from before the two keys refuses them the same way: during a
rolling deploy such a read fails, it is never answered wider. A required array nobody sent still
reads as `[]`; an optional or defaulted one keeps the schema's own answer for absence.

### The same page over HTTP — `?_first=` and `?_after=`

The route reads two controls off the search string BEFORE the schema sees it, and with either
present answers the `Page` envelope `.page()` answers a server caller with — `{ rows, nextCursor,
hasMore }`, the same names, so a cursor read off the wire and one read off a direct call are one
string in one field. The `endCursor`/`hasNextPage` alias pair is gone (`As of 25.0.0`): `Page` is
the framework's one page type — `@ultimat3/core`'s, re-exported here, the same an entity `findMany`
answers — and `openapi.json` lists exactly those three as required. **`nextCursor` is `null` exactly
when `hasMore` is false** (`As of 25.0.0`; the last page used to keep a cursor, so a
`while (page.nextCursor)` loop fetched an empty page past the end): `openapi.json` says so as a
`oneOf`, and the type is a union that narrows `nextCursor` to `string` under `if (page.hasMore)`. Without a control the answer is the bare array it has always been, so a
client written before the controls existed keeps reading rows. `As of 2026-09`; until then the
route had no envelope, and a query over a paged external source carried its page marker on a row
(an `olderCursor` column on the oldest message), which is a cursor on the wrong side of the shape.

```
GET /_x/query/live-feed?orgId=…&_first=20             → { rows, nextCursor, hasMore }
GET /_x/query/live-feed?orgId=…&_first=20&_after=<c>  → the next page (<c> = nextCursor)
GET /_x/query/live-feed?orgId=…                       → [ …rows ]   (unchanged)
```

| Rule | Why it is that way |
|---|---|
| the keys are `_first` and `_after`, not `first` and `after` | the search string is ALSO the input, and an input member named `first` was legal on every release before this one — a listing's page-size field is the natural name for it. Reserving the bare names would have refused every such declaration at `query()`, in a minor. The underscore is the framework's own mark, as `/_x/` is |
| a declaration naming a [reserved key](#the-input-as-a-search-string) is refused at `query()` | `X_QUERY_INPUT_UNENCODABLE`, in the declaring file: the route strips the key before the schema runs, so the field could never be filled |
| `_first` outside 1–500 (`MAX_WIRE_PAGE_SIZE`), not a whole number, or `_after` without `_first` | **400** `X_INPUT_INVALID` with the read's own fix line — judged at the wire (`page-controls.ts`), because `paginate` asserts the same bound as `X_INVARIANT`, which is a 500 blaming the server for a number the caller typed |
| `query({ maxPage: 2000 })` | raises THIS read's wire bound, up to `MAX_PAGE_SIZE` (10,000); `openapi.json`'s `maximum` follows it. `As of 31.0.0`: the wire took 10,000 for every read, and 10,000 rows × a per-address budget (the demo's 120/s) is a table dump per second from one caller. A server `read.page()` keeps `MAX_PAGE_SIZE`. Not a whole number from 1 to 10,000: `X_QUERY_MAX_PAGE_INVALID` at `query()` |
| a cursor that is not this read's | **400** `X_CURSOR_INVALID` — `decodeCursor` is the one judge of a cursor; the route checks only that `_after` is one non-empty string |
| a control sent twice | refused, never resolved to the last one as a declared scalar is: two page sizes is two pages asked for in one request |
| a declared `.limit()` is the size of the LISTING | `first` is the size of a page and never widens it: the window is `min(what the limit has left, first + 1)`, a limited read's cursor carries how many rows are already served, and the last page inside it answers `hasMore: false` with `nextCursor: null`. `As of 2026-10`; until then `first` REPLACED the limit, so `?_first=10000` walked a "top 3" to the end of the table. A read paged past its limit on purpose drops the `.limit()` |
| a cursor a limited read minted before that | **400** `X_CURSOR_INVALID` — it does not say how much of the limit is spent, and honouring it would start a second "top N" below the first |
| the typed client | `feed.client({ baseUrl }).page(input, { first, after })` and `queries.feed.page(…)` append the two controls after the sorted input, so a paged URL is the plain URL plus a suffix |
| `openapi.json` | every read is a `GET` path item with its input as `in: query` parameters, the two controls after them, and a `200` that is `oneOf` the bare rows and the envelope — `queryOpenApiPaths`, merged into `@ultimat3/action`'s document by the CLI |

The MCP read tool does not page: `read()` answers the source's rows, bounded by the read's own
`limit` — or the one row of a `single: true` read — and an agent that wants more asks a narrower
question.

The codec lives in `@ultimat3/core`, not here: `encodeCursor`, `decodeCursor`,
`configureCursorSigning` (set the signing secret once at boot; rotating it invalidates every
open cursor) and `usesDevCursorSecret` are all imported from there. `As of 2026-08`, `x doctor`
reports `X_CURSOR_SECRET_DEV` when a production process is still signing with the key shipped in
the package, and rotating the secret is what invalidates every open cursor. This package supplies
the only thing that is its business — the scope, `queryHash(name, input)`. `CursorInvalidError`
is core's too, imported from `@ultimat3/core` (25.0.0 dropped this package's re-export).

The scope's hash is **SHA-256, first 16 hex** — `fingerprint` from `@ultimat3/core`, the primitive
and width `@ultimat3/entity`'s `planScope` already uses, and the same function
`@ultimat3/action`'s `requestHash` and `@ultimat3/realtime`'s `qid` are taken over `As of 2026-08`.
It was FNV-1a/32 until 2026-08 — 4×10⁹ values over input a client chooses, brute-forceable offline
in seconds, and a fingerprint here is a *sharing* key: which read-cache entry two callers are served
from, and which scope a cursor is bound to.

The canonical form is **injective**, which is the other half of the same requirement. It had no
`Date` branch until 2026-08: `Object.keys(date)` is `[]`, so every date rendered `{}` and one key
answered for every date window a read ever served — a real leak on the ordinary HTTP path, since
`coerceQuery` turns a `t.date` member into a `Date` and `input-shape.ts` permits `date` members. A
`Date`, a `Map` and a `Set` are tagged now. Ordinary inputs are byte-identical, so the cost is
confined to reads whose input carries one of the three: those cursors answer `X_CURSOR_INVALID`
once, with "request the first page again" as their fix, and their cache entries are cold once.

A cursor names a **position in the ordering**, never a row and never a count. Both seek paths
answer "is this row after that position?" through the one predicate, `isAfterKey`: `Builder.seek()`
compiles it to SQL — spelled out per key, so a mixed `createdAt desc, id asc` listing is a real
predicate rather than an id tiebreak — and `paginate()` applies the same comparison when a source
has no `seek()`. Filtering by position is what makes a delete between two pages harmless; locating
the cursor's row by id and slicing after it silently restarts the listing the moment that row is
gone. A row with no `id` cannot name a position at all: that is `X_QUERY_NOT_PAGEABLE`, not a
cursor signed over `"undefined"`.

Because the predicate always carries that id, the ordering carries it too: a paged read is served
`order by <declared keys>, "id" asc` — that list is `totalOrder(orderBy)`, exported for the reason
`isAfterKey` is — and the in-memory sort and the live matcher's insertion position read the same
one. Ordering by the declared keys alone leaves rows with equal sort values in whatever order the
database chose, while the cursor reads them as if id had decided — so one of a tied pair comes back
on both pages and the other on neither, and a row the matcher appends after a tie group is a
position no re-read returns.

A **live** read is served that way too, and `SqlSource.total()` is how it says so: the same read
with no cursor and no window, ordered `<declared keys>, "id" asc`. `sourceFor` calls it for
`surface: 'live'` and for nothing else, so the initial window, the patch positions the matcher
computes and the read a reconnect falls back to are one ordering. A source that does not
implement `total()` is left alone — it already serves one order it can be resumed in.

## NULL

One rule, three readers: the SQL a source generates, the in-memory execution behind `from()`, and
the live matcher. `null` and a column the row omits are the same absence — `isNull` is the one
definition, exported for the same reason `isAfterKey` is.

| Operator | NULL is | Emitted as |
|---|---|---|
| `=` `!=` `in` | a value — it matches itself and nothing else | `is null` · `is not null` · `is distinct from` · `in (…) or is null` |
| `>` `>=` `<` `<=` | unknown — a NULL on either side matches nothing | `"col" > $n`, which already matches no NULL |
| `order by`, the cursor | the largest value: last ascending, first descending | `asc nulls last` · `desc nulls first` |

`where({ deletedAt: null })` compiles to `"deletedAt" is null` and binds no parameter: `= $1` with
a NULL argument is unknown in Postgres and unknown is never true, so that filter used to match
every row in memory and none in the database. The seek predicate had the same defect one page
later — `"publishedAt" > $1` is unknown for every draft, so page two stopped at the first NULL and
the rows after it were unreachable through a cursor. An ascending key now reaches them
(`("col" > $1 or "col" is null)`); a NULL cursor value drops its own term, nothing sorting after a
NULL under `nulls last`, and the page continues on the id tiebreak, which is never NULL.

`nulls last` / `nulls first` are Postgres' own defaults, written down rather than inherited: it is
the rule `compareRows` implements, so the in-memory sort and the seek predicate can only agree
with it, and a driver whose default differs cannot re-open the divergence.

## How two values compare

**By the column's declared kind, and by `@ultimat3/entity`'s comparator — this package has none.**
`kindsOf(shape.entity)` resolves each column's `ColumnKind` from the entity declared on that table,
and `compareRows`, `matchesFilter`, `isAfterKey` and the matcher hand it to entity's
`compareByKind` / `sameValueOfKind`: the one JS statement of how Postgres compares a column.
`As of 2026-10`; until then a second comparator here decided by `typeof`.

| Column | What its row holds | Decided as |
|---|---|---|
| `bigint()`, `decimal()` | decimal TEXT | digits, exactly: `'9'` before `'10'`, `'2.50'` equal to `'2.5'` and to `2.5` |
| `uuid()` | text | a value: upper and lower case are one id |
| `timestamp()` | `Date` | an instant: a `Date` equals the ISO text naming it |
| `text()` | text | characters: `'10'` before `'9'`, as `order by` on a text column answers |
| a relation no entity declares | whatever the row provider returned | no kind — numbers numerically (a `number` and a `bigint` in one order), `Date`s by instant, the rest as text |

`compare-parity-fixture.ts` is the one `(kind, left, right)` table: `compare-parity.test.ts` runs it
through entity's evaluator, the matcher and `from()`; `compare-parity.live.test.ts` runs it through
Postgres, and walks a live window ordered on a `bigint()` and a `decimal()` column against the
database's own `order by`. A custom `SqlSource` calling `compareRows`, `matchesFilter` or
`isAfterKey` passes `kindsOf(shape.entity)` — the argument is required, because a comparison with
no kind is the defect.

## Caching

Request memo (same read twice in one render ⇒ one round trip), then the tier ladder
`@ultimat3/cache` has registered — `cacheStack(registeredTiers())`, read down and promoted
up. Keys are `query:<name>:<authority>:<input fingerprint>:<tags>`. An action's `cache.invalidates`
and a query's `cache.tags` meet in the one graph owned by `@ultimat3/cache`, because there is one
registry and this package holds no store of its own.

**The input fingerprint is the PARSED input, never the raw payload** (`As of 31.4.3`). A key the
schema strips — `?junk=1`, `?junk=2`, … — is one entry and one read, not a new entry per value
that evicts a hot one (`read-cache-key.test.ts`). Anything else keyed on `(query, input)` asks for
the same value: `parsedQueryInput(query, raw)` is the parse alone (`X_INPUT_INVALID` on a refused
input; no actor, policy, limit or `sql()`), then `queryHash(name, parsed)`.

**The authority is who the read was answered for, and it is not optional.** `sql(input, ctx)` is
handed the context and `@ultimat3/entity` derives every tenant predicate from `ctx.actor.orgId`,
never from the input — so a key made of the name, the input and the tags did not identify a read's
answer, and the process-wide tier served one org's rows to the next org that asked. `cache.scope`
declares who may be served one entry:

| `scope` | Key holds | Use it when |
|---|---|---|
| `actor` (default) | the actor's kind, id, org, GRANT SET (roles, scopes, permissions, `onBehalfOf`, order-free), sign-in session, saved language and zone, and FACTS (`@ultimat3/core`'s `actorAuthority`, `As of 2026-12`) — one id under two grant sets or two sets of facts is two entries. An actor with a fact no key can name skips the tiers and the request memo. An answer is kept only where all of this is still what the key says each time the read looks: before `from()`'s function, before the rule is asked about rows, at the end. Each caller's own is looked at last, whoever read: another by then, it asks again (`readHeld`) | anything. Declaring nothing gets this, and this is always correct |
| `tenant` | the actor's org — the actor itself when there is none | every member of one org sees the same rows |
| `global` | nothing | the rows are the same for everyone, signed-in or not |

The default is the mechanism: forgetting to declare a scope gives the narrowest key. Widening it
is a written statement about the rows, one `grep` away — the same shape `unenforced:` uses for a
skipped policy. `readAuthority(actor, scope)` is the only producer of the component, and it is a
required positional argument of `cacheKeyFor`, because an optional one is one a call site forgets.

**The fill is fenced, best-effort and single-flighted, and none of that is written here.**
`cacheStack` samples `@ultimat3/cache`'s fence immediately before it runs the source and
re-asks it per rung before each write, so a bust that lands mid-read cannot be republished for the
whole TTL — the caller still gets the rows it read, because those are its answer; only publishing is
refused. Every tier call goes through `bestEffort`, so a Redis refusal is a miss rather than a
failed business read and is published as a `cache.tier_failure` event under the name of the tier
that refused — `subscribe('cache.tier_failure', handler)`. Concurrent misses of one key share one `load()`. `@ultimat3/query` used to carry its own
copy of the first two and none of the third.

`cache.ttlMs` is refused at `query()` unless it is positive and finite
(`X_QUERY_CACHE_TTL_INVALID`): every tier refuses such a lease, so `ttlMs: Infinity` used to make
one read fail permanently at run time with a cause about a cache key.

An entry is written with the read's `cache.tags`, so a row bust (`post:1`) drops the lists that
held the row, exactly as `tagMatches` defines it — and `invalidateTags(tags)`, the call an action's
`cache.invalidates` makes, is the whole of what drops it. There is nothing to install and nothing
to wire: a `cache:` read fills the registered tiers, so a process that registered none reads
uncached rather than filling a store no fan-out can see.

A `cache:` block that omits `ttlMs` gets `DEFAULT_READ_CACHE_TTL_MS` (60s) rather than immortality.
Tags are the primary eviction; the TTL is the backstop for the read whose tags never fire. The
lease handed to the ladder is **relative** — the tier's own clock turns it into an expiry, so a
tier registered with a frozen clock is drivable end to end — and omitting it is how a tier is asked
for its own default. `@ultimat3/cache`'s tiers refuse a non-positive `ttlMs` and have no immortal
entry to offer, so there is no "never" to spell.

`cache: { negativeTtlMs }` is a `null`'s own lease: a `single: true` read that matched nothing is
stored as `null` and the stack keeps it `negativeTtlMs`. An empty list is a list, and keeps `ttlMs`.

`etag: true` answers `private, no-cache` with a strong `ETag` and a bodiless 304 for a held one —
`@ultimat3/http`'s `notModified`, after the policy and the rate limit (`http-etag.ts`).
`timeoutMs` runs the source inside `@ultimat3/db`'s `withStatementTimeout`: always the primary.

The memo entry is the read **in flight**, not its value, so "twice" covers reads that race as
well as reads that follow: five holes rendering concurrently share one execution and one tier
round trip. A rejection is evicted — a failed read is not the request's answer.

| Layer | Applies to | Lifetime |
|---|---|---|
| request memo (`readOnce`) | **every** query, `cache:` or not | the request — a `Ctx`'s identity is the key; at most `MEMO_MAX_BYTES` (8 MiB) per ctx, oldest evicted (a job attempt reading page after page) |
| tag-keyed tier (`readThrough`) | a query that declares `cache:` | `ttlMs`, or until an `invalidates` fan-out drops the tag |

**Inside an open transaction no tier is read or written** (`As of 2026-12`). The source answers, on the
transaction's own connection: an entry cached before would hide the write just made, and what the
read sees may be rolled back, so storing it served every visitor a row that never existed. The memo
keeps such a read under `@ultimat3/db`'s `transactionRevision()`: asked twice with no write between,
it is one statement; after a write, a lock or a rollback it is read again. An entry a transaction
invalidates is dropped once the root commits, and is left alone by a rollback. A read that wants the
cache is made before the transaction opens. The memory transaction an app's tests run in: the same,
with no memo.

**Once a transaction the request read in is over, nothing it kept from before answers it again**
(`As of 2026-12`): each query is read once more, from the primary and past the tiers, then memoized as
usual. So a request never goes back to a row older than one it was shown, however the transaction
ended, a COMMIT whose answer was lost included. A transaction it only WROTE in does not count, as a
write outside one does not: `fresh: true` reads past a write. The repository wraps many single writes
in a transaction of its own, and a loop of those would read what it checks against once per turn.

**With a read replica, an entry on a tag is filled from the primary** (`As of 2026-12`). It is kept
until its tag is busted, and a standby that has not replayed the write behind the bust would refill
it with the old row for the whole lease. The cost is one primary read per miss: 300 visitors on
three cold keys are three. An entry with no tag promises its `ttlMs` alone and is filled from the
replica. A read that is not cached asks the replica too, until a transaction the request read in is
over: from then on it asks the primary, as above.

**`requestMemo(ctx)` returns `MemoFlights`** (`@ultimat3/cache`), not a `Map` — `get`, `has`,
`publish`, `bytes` over `memoFlights(ctx, 'query')`, the one per-ctx memo store. Once a
transaction the request read in is over, the name is a new one (`query:1`, then `query:2`). A caller
that wrote `requestMemo(ctx).set(…)`/`.delete(…)` no longer compiles: publish with `readFresh(ctx, key, run)`,
and let a rejection evict itself. A held read is charged by `approxBytes` — a bounded sample of
the rows (≈2 µs for 50 or 500 rows), never a `JSON.stringify` (≈155 µs / 1.5 ms).

`cache:` buys the tier, never the memo: an uncached lookup called once per row of a list would
otherwise cost one round trip per row. Parsing, the policy and `sql()` still run on every call —
the memo holds the execution, not the decision — and `.as()` reads in a child context, so an
impersonated read never joins one made as someone else.

`fresh: true` skips both on the way in, and **publishes into the memo on the way out**: it is how
a caller reads past a write made earlier in the same request, and the read it just made is the
request's answer from then on, so a later plain read of the same key joins it rather than the entry
the write moved past. Invalidation drops tier entries, not memo entries.

## `rateLimit:` — the read half, and it is enforced

```ts
import { can } from '@ultimat3/policy';
import { from, query, t } from '@ultimat3/query';

type Total = { readonly orgId: string; readonly orders: number };
declare const totals: readonly Total[];

export const orderTotals = query({
  input: t.object({ orgId: t.uuid }),
  policy: can('order:report'),
  rateLimit: { limit: 3, windowMs: 600_000 }, // 3 held, one back every three and a bit minutes
  sql: ({ orgId }) => from<Total>('order_totals', totals).where({ orgId }),
});
```

Symmetric with an action's, and for a reason: without it **every** `GET /_x/query/*` fell to the
`default` bucket — 120 burst, 2/s per actor — so one authenticated caller could hold 120
cross-tenant aggregates in flight and then 2/s indefinitely, from a single account, with no
declaration able to say otherwise.

**One bucket, every surface.** The read path's front half (`buildSource`) spends it, so the HTTP
route, a paged read and the MCP tool (`surface: 'mcp'`) all draw on the same bucket. A live
SUBSCRIBE is realtime's — the sync node builds one shared window per `(query, input)` with no
subscriber, which spends nothing — and spends per subscriber through `spendQueryLimit(target,
{ actor })`. An in-process read (`surface: 'server'`, a page's render, a service) spends nothing.

| Fact | Answer |
|---|---|
| whose bucket | the reader's: actor → org → connection address (`@ultimat3/http`'s `rateLimitSpends`) |
| where it is counted | `@ultimat3/http`'s installed store (`installRateLimitStore`) — the one `@ultimat3/action` spends from, and the instance the boot hands `httpServer` |
| what HTTP answers | `RateLimit-*` from the bucket closest to refusing; `429` + `Retry-After` on a refusal |
| `default` | not spent for this route: it is `rateLimitedBy: 'handler'`, so a read declaring more than `default` is not capped at it. The tenant allowance still applies |

The conversion is `toBucket` from `@ultimat3/http` — the same one the action route uses, because
http owns `Bucket` and `action` is the same tier as this package. A pair the limiter cannot run
on is `X_RATE_LIMIT_INVALID`, at projection.

## `errors:` — the refusals a reader may branch on, closed

An action's rule, read side: `query({ errors: [FeedGone.code], … })`, judged around `sql` and the
source's `execute` (`declared-errors.ts`), scanned in `sql`'s own source by `.contract()`
(`declared-errors-contract.ts`), named per status in the OpenAPI operation (`openapi-errors.ts`)
and on the MCP tool's description. Checked where it is lifted (`facade.ts`): sorted, frozen, or
`X_ACTION_ERRORS_INVALID`. `describe().errors` is the list, `null` when absent.

## `deprecated:` — a compat window, not a version

```ts
import { can } from '@ultimat3/policy';
import { from, query, t } from '@ultimat3/query';

type Order = { readonly id: string; readonly ref: string };
declare const orders: readonly Order[];

export const findOrders = query({
  input: t.object({ ref: t.string }),
  policy: can('order:read'),
  deprecated: {
    since: '2026-08-01T00:00:00Z',
    sunset: '2027-06-30T23:59:59Z',
    replacedBy: 'searchOrders',
  },
  sql: ({ ref }) => from<Order>('orders', orders).where({ ref }).limit(20),
});
```

`Deprecation` (RFC 9745) and `Sunset` (RFC 8594) on every answer, a
`link: </_x/query/search-orders>; rel="successor-version"`, the dates on the descriptor, and a
`deprecated_calls_total{primitive,name}` counter so "is anyone still reading it?" has an answer
before the read is deleted. A date that cannot be rendered is `X_QUERY_DEPRECATION_INVALID` at
projection, not on the first read. Versioning is two deployments behind one ingress, never a
router feature here.

`Deprecation`, `renderDeprecation` and `recordDeprecatedCall` are `@ultimat3/core`'s and are
imported from there — this package does not re-export them (`As of 25.0.0`).

## `audit: true` — who saw what

```ts
import { can } from '@ultimat3/policy';
import { from, query, t } from '@ultimat3/query';

type Chart = { readonly id: string; readonly patientId: string };
declare const charts: readonly Chart[];

export const patientChart = query({
  input: t.object({ patientId: t.uuid }),
  policy: can('chart:read'),
  audit: true,
  sql: ({ patientId }) => from<Chart>('charts', charts).where({ patientId }),
});
```

Every **call** is one record in the installed `AuditSink` — allowed, denied (before or after the
input parse) and failed. The sink, the record and the installed slot are `@ultimat3/core`'s, the
same ones an action's `audit: true` writes to: `auditSink` in `apps/web/runtime.ts` (the boot
installs it through core's `installAuditSink`, `@ultimat3/core/adapter`) is one sink for both, and
`record.primitive` tells a read from a write.

**A memo or cache hit is recorded too**, with `replayed: true`. An audit of a read is about who saw
what, not what was computed: a reader handed rows by the request memo saw them exactly as much as
the reader whose call executed the SQL.

| Field | On a read |
|---|---|
| `name` | the export name — required, and the record's only name (the `action` alias left in 25.0.0) |
| `primitive` / `mutator` | `'query'` / `false` |
| `surface` | `server` (a direct call, `.as()`, `.page()`), `http` (the route), `mcp` (`@ultimat3/mcp`'s served tool: `sourceFor(…, { surface: 'mcp' })`) |
| `input` | the **parsed** input, as an action's record carries it; `undefined` when the parse failed. Unredacted in the record — a persisting sink redacts through `auditableInput` (core's credential-key table and `Secret`), as `postgresAuditSink` does |
| `replayed` | `true` when the request memo or a cache tier answered |
| `idempotencyKey` | always `null` |
| `outcome` / `failure` | `allowed` \| `denied` \| `failed`, and the `X_*` code with the thrown value |

**The rows are never on the record** — an action's record carries no result for the same reason:
a copy of every row seen is a second table to protect as carefully as the first.

| Path | Records |
|---|---|
| `read(input)`, `.as()`, the route, `.page()` | once per call — `.page()` once even when a spent `.limit()` answers without executing |
| `sourceFor(target, input, …)` then `execute()` | once per `execute()`; a build that is refused (denied, unparsed, rate-limited) once, at the build |
| `explainQuery()`, `describeSql()`, the shared live window | never — they are built `unenforced`, with no caller to attribute a sighting to |

Failure policies are the action seam's: no sink installed is `X_QUERY_AUDIT_SINK_MISSING`, refused
before the parse; a sink refusing a **denied/failed** record is logged (`audit.sink.failed`) and the
original error still reaches the caller; a sink refusing an **allowed** record withholds the rows,
`X_QUERY_AUDIT_SINK_FAILED` — a read commits nothing, so a retry is safe.

## `download:` — a file at a short-lived signed URL

A read whose answer is BYTES — a recording, an export, an attachment — is still a `query`: one
input, one policy, one name, one route. `download:` replaces `sql:`; every rows option (`sql`,
`live`, `single`, `rows`, `subscribes`, `cache`, `mcp`) beside it is a type error and
`X_QUERY_DOWNLOAD_INVALID`.

```ts
import { open } from '@ultimat3/core';
import { can } from '@ultimat3/policy';
import { query, t } from '@ultimat3/query';
import { disk } from '@ultimat3/storage';

export const runRecording = query({
  input: t.object({ runId: t.uuid, index: t.number.int().min(0) }),
  policy: can('recording:watch'),
  download: {
    expiresInMs: 600_000, // 1 000 … 3 600 000; default 300 000
    async handle({ input }) {
      const key = `runs/${input.runId}/recordings/${input.index}`;
      const { bytes } = await disk('debug').get(key);
      // A SEALED object opens whole (one AES-GCM envelope), then is served as plain bytes.
      const plain = await open(new TextDecoder().decode(bytes), { purpose: `run-debug:${key}` });
      return { body: plain, contentType: 'video/mp4', filename: `run-${input.runId}.mp4` };
    },
  },
});
```

| Call | Answers |
|---|---|
| `client.runRecording.url(input)` (browser, `queryClient`/`.client()`) | `{ url, expiresAt }` — `url` absolute on the client's `baseUrl` |
| `await runRecording.url(input, { ctx })` (server) | the same, `url` a path: `/_x/query/run-recording?runId=…&index=0&_token=…` |
| `GET <url>` | the file — to ANY requester holding the URL until `expiresAt`; no session needed |
| `await runRecording(input, { ctx })` | the `DownloadFile` in-process, as the caller |

| Rule | |
|---|---|
| The route | `GET /_x/query/<kebab>` — the read's own. No `_token`: MINT (`application/json`). `_token`: SERVE (the bytes). `auth: 'public'`, `enforcedBy: 'handler'`, `cache: no-store` |
| Policy | evaluated at MINT, exactly as for a rows read: actor half, the declared `rateLimit:`, the parse, the predicate. A refusal is the policy's own 401/403 |
| The token | `seal()`ed (`@ultimat3/core`, AES-256-GCM under the app master key, purpose `ultimate.query.download:<name>`) claims: the query, `fingerprint()` of the PARSED input, the expiry on `ctx.now()`, the minting actor minus `facts`. The ACTOR is ciphertext — no id, role or grant readable; the query's path and its input are plain in the URL, as on any read |
| Revocation | **the token IS the grant for its TTL** (`DEFAULT_DOWNLOAD_TTL_MS`, 5 min; `expiresInMs` up to 1 h): a logout, a revoked session or a lost role does not void a URL already minted — the serve checks no session. Keep `expiresInMs` as short as the player or tab needs |
| The serve | the seal first (forged, truncated, another query's, a retired key → `X_QUERY_DOWNLOAD_TOKEN_INVALID`, 403), then the expiry (`X_QUERY_DOWNLOAD_TOKEN_EXPIRED`, 410), then the URL's input re-parsed against the bound fingerprint (edited → 403). `handle` runs as the MINTING actor; the policy is not re-run — it decided at mint, with `facts` the token cannot carry |
| `handle`'s answer | `{ body: Uint8Array \| Blob \| ReadableStream, contentType, filename, disposition?: 'attachment' \| 'inline', size? }`, or `body: (range?) => BodyInit` (`DownloadBodyOpener`) with `size` required — bytes, never base64. Anything else is a 500 (`X_INVARIANT`) naming the fix |
| Headers | `content-type`, `content-disposition` (`attachment` default; ASCII `filename` + exact `filename*=UTF-8''…`), `x-content-type-options: nosniff`, `content-security-policy: default-src 'none'; img-src 'self'; media-src 'self'; sandbox`, `referrer-policy: no-referrer`, `cache-control: no-store`; `content-length` only when the size is known — a `Uint8Array`, a `Blob`, or a stream with `size` |
| `Range:` | one `bytes=` window, 206 + `content-range`; past the end 416. A `Uint8Array`/`Blob` always (a `Blob` slices lazily); a `ReadableStream` only with `size`, else `accept-ranges: none` and the whole body; the function form is handed the window, so `(range) => disk.streamRange(key, [range.start, range.end])` reads nothing before it, and a 304 or a 416 opens nothing |
| Rows | `.live()`, `.page()`, `.as()`, `sourceFor`, `explain`, an MCP tool: `X_QUERY_DOWNLOAD_ONLY`. `describeSql` lists it with `sql: null` |
| Audit | `audit: true` records the MINT — the decision of who may read what. A serve, and every `Range:` a player sends, is not a second read |
| Manifest / OpenAPI | `download: true` on the `QueryFact` (rows ↔ download is breaking); one GET with `_token`, `200` as JSON or `application/octet-stream`, `206`, `410`, `416` |

**A sealed object is buffered.** WebCrypto's AES-GCM opens a whole envelope or nothing, so a
sealed recording is read with `get()` (bounded by the disk's `maxGetBytes`) and opened before a
byte is served; ranges are then sliced from the plaintext. A PLAIN object can be a `Bun.file`
or a stream with `size`, served without buffering.

## Errors

| Code | When | Fix |
|---|---|---|
| `X_QUERY_AUDIT_SINK_MISSING` | `audit: true` and no audit sink installed — refused before the parse | `auditSink: postgresAuditSink({ executor })` in `apps/web/runtime.ts` |
| `X_QUERY_AUDIT_SINK_FAILED` | the sink refused the record of an allowed read; the rows were withheld | fix the sink, then retry the read |
| `X_QUERY_DOWNLOAD_INVALID` | `download:` beside a rows option, a `handle` that is not a function, `expiresInMs` outside 1 000 … 3 600 000 | declare `download: { handle }` alone |
| `X_QUERY_DOWNLOAD_ONLY` | rows asked of a download (`.live()`, `.page()`, `.as()`, `sourceFor`) | `await q.url(input)`, or `await q(input)` for the file |
| `X_QUERY_DOWNLOAD_TOKEN_INVALID` | a `_token` forged, truncated, another query's, under a retired key, or bound to other input — 403 | mint again: `client.<name>.url(input)` |
| `X_QUERY_DOWNLOAD_TOKEN_EXPIRED` | a genuine `_token` past `expiresAt` — 410 | mint again right before the request |
| `X_QUERY_DUPLICATE` | two queries under one name | rename one export |
| `X_QUERY_DEPRECATION_INVALID` | `deprecated:` with a `since`/`sunset` that is not a date | use an ISO-8601 instant |
| `X_QUERY_POLICY_MISSING` | registration without `policy:` | add `policy: can('…')` |
| `X_MATCHER_UNSUPPORTED` | live query the matcher cannot patch | reshape it, or `live: false` |
| `X_LIVE_ORDER_COLLATION` | thrown at subscribe: a live query ordered by a declared text column not `.collate('C')` | append `.collate('C')` to the column's existing declaration (`name: text({ max: 40 }).collate('C')`, its bound and modifiers kept) + `x db gen`, or order by a key the entity already declares that both readers order alike (a timestamp, a number, a uuid, a `collate('C')` text) — the refusal names one, or says to declare one |
| `X_QUERY_SCOPE_UNCOMPOSABLE` | a `scoped()` policy on a read whose `sql` returns a hand-written `SqlSource`, not `from()` | return `from(entity, (window) => repo.window(window))`, applying `window.nodes` too, or, where `sql` itself keeps out every row the scope does, answer `[]` from the scope. Never drop `scoped()` for this |
| `X_CURSOR_INVALID` | tampered / foreign / malformed cursor | request the first page again |
| `X_QUERY_NOT_PAGEABLE` | a paged or live read returned a row with no `id` | select the primary key: `db.<rows>.select({ id: true, … })` |
| `X_INPUT_INVALID` | input failed the Standard Schema (`meta.issues` by path, at most `MAX_ISSUES`, `meta.issuesTruncated` when cut); a page control the wire refuses; a `search()` handed a blank term, a cursor, or a window that would cut rows | `x queries show <name> --json` |
| `X_QUERY_UNREGISTERED` | used before `defineApi()` named it | hand its module to `defineApi` at boot |
| `X_NOT_FOUND` | a `single: true` read matched no row — the HTTP route's 404, and the MCP tool's refusal (entity's code) | `x queries show <name> --json` prints the SQL |
| `X_QUERY_SINGLE_INVALID` | `single:` declared as something other than a boolean | `single: true`, or drop the key |
| `X_QUERY_MAX_PAGE_INVALID` | `maxPage:` not a whole number of rows from 1 to 10,000 | `query({ maxPage: 2000 })`, or drop the key for the 500-row wire cap |
| `X_QUERY_FOREIGN` | a look-alike was projected as a query | declare it with `query({ … })` |
| `X_CLIENT_TRANSPORT_FAILED` | `.client()` got no response, or a non-`problem+json` failure (core's code, since 21.0.0; was `X_RPC_FAILED`) | check the gateway in front of the app: `x doctor --json` |

Denials re-throw the policy layer's own codes and keep the surface denial on
`QueryDeniedError.denial`, so a live socket closes with 4403 instead of guessing.

### Error classes

Every error class `src/index.ts` exports, for `instanceof` inside one process. Across a wire or
a job boundary the class is gone and the `code` is what survives — match on that.

| Class | Code | Declared in |
|---|---|---|
| `QueryDeniedError` | the policy denial's own code (`X_FORBIDDEN`, `X_UNAUTHENTICATED`, …), kept on `.denial` | `src/errors.ts` |
| `QueryInputInvalidError` | `X_INPUT_INVALID` | `src/errors.ts` |
| `QueryRowNotFoundError` | `X_NOT_FOUND` | `src/errors.ts` |
| `QuerySingleInvalidError` | `X_QUERY_SINGLE_INVALID` | `src/errors.ts` |

## `@ultimat3/query/adapter` — canned rows for a test

`overrideRows(target, rows | (({ input, ctx }) => rows) | undefined)` answers a read with canned
rows where its `sql()` is. The actor half, the declared rate limit, the input parse and the policy
still run first, so a stubbed read still refuses whoever its policy refuses; every surface (route,
MCP, live, pages) gets the same rows, and none is cached, so nothing outlives `undefined`, which
restores the declared read. Not on the `.` barrel: an app module cannot answer a read with rows its
`sql()` did not produce. Reach it through `@ultimat3/testing`'s `stub()`.

## Boundaries

Tier 3. Imports `@ultimat3/core`, `schema`, `cache`, `entity`, `http`, `policy`. Never imports `action`,
`jobs` or `realtime` (same tier) — `realtime` consumes `LiveQuery` from here.
