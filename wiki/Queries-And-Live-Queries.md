# Queries and live queries

A `query` is a read. `live: true` makes it subscribable. Never writes, never enqueues, never sends mail.

`As of 2026-08-23`. Stable API — semver from here ([Upgrading](Upgrading)). All three tiers of [Realtime](Realtime) ship. Tier 3 (local-first) shipped in 21.0.0, opt-in: `persist` is an `entity()` option, read by realtime's IndexedDB store and one outbox ([Realtime](Realtime#tier-3-shipped-in-2100)). `persist` is **not a field `query()` accepts**; writing it is a `TS2353` excess property.

## The canonical shape

```ts
// query
import { from, query } from '@ultimat3/query';
import { t } from '@ultimat3/action';
import { can } from '@ultimat3/policy';
import { database, entity, timestamp, uuid } from '@ultimat3/entity';

const posts = entity('posts', {
  tenant: 'orgId',
  columns: { id: uuid().primaryKey(), orgId: uuid(), createdAt: timestamp().defaultNow() },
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
```

## Fields

| Field | Required | Rule |
|---|---|---|
| `input` | yes | Standard Schema; `t` re-exported from `@ultimat3/query`, so a query file imports one package. The shipped provider is `@ultimat3/schema`'s dependency-free builtin — ArkType, Zod and Valibot are optional swaps behind `configureSchemaProvider`, and no adapter ships. Parsed before `policy`, before `sql`. Becomes the GET query string, the client hook argument, and the MCP tool's JSON Schema |
| `policy` | yes | `can('<perm>')`, optionally with a predicate over `{ input, actor, row }`. Evaluated at HTTP call, client hook, subscribe, **and per row** on every surface of a `live: true` query ([below](#row-level-policy-filtering)) |
| `live` | no — default `false` | registers the query with the incremental matcher. Requires a deterministic, bounded `sql` |
| `single` | no — default `false` | `true` declares a read of ONE object (a detail page's row by id or slug). Only the wire changes: the HTTP GET answers the first row `sql` returns as the body, **404 `X_NOT_FOUND`** when there is none (a list read answers `200 []`), refuses `_first`/`_after` (400), and `openapi.json` documents one object, a `404` and no page controls. The typed client answers `Promise<TRow>` and has no `.page`. The MCP tool answers as the route does — the row, or `X_NOT_FOUND` — over `tools/call` alike (`As of 2026-10`). Every in-process caller — `read(input)`, `.as()`, `.page()`, `.live()` — keeps `readonly TRow[]`. Anything but a boolean is `X_QUERY_SINGLE_INVALID`. `As of 2026-09-29` |
| `sql` | yes, on a rows read — never beside `download` | `(input) => SqlSource`. `from()` (`@ultimat3/query`) wraps an already-resolved `@ultimat3/entity` repo call and restates `where`/`orderBy`/`limit` for the matcher to read back; `select`/`preload` happen inside that repo call, before `from()` ever sees a row. No ORM in the graph. SQL-transparent: `toSQL()` prints the statement verbatim so an agent can read it and self-correct |
| `rows` | no | the row's schema: `Post.$schema` or a `t.object({ … })`. The published contract of the answer: `openapi.json`, the mount's document, `x.manifest.json` and the MCP tool's `outputSchema` print its members (structure only, a sealed column absent). `x verify` refuses a member removed, retyped or made optional without a major. An **entity's** `$schema` also makes the answer the record envelope. Not a parse: a query's rows are never re-validated on the way out. Absent, or a schema that cannot be introspected, the document says only `items: {}`. `As of 2026-11` |
| `mcp` | no — default not exposed | `{ expose: true, description }` makes the read an MCP tool. Opt-in, unlike an action: a read hands rows to an agent, so silence exposes nothing |
| `mcp.visibleTo` | no | roles that may see the projected tool; a caller whose role is not named gets ToolNotFound, never Forbidden — the policy still decides every call |
| `errors` | no — `x g query` writes `errors: []` | the 4xx codes a reader may branch on, closed: an action's rule ([Actions](Actions#declared-refusals-errors)), judged around `sql` and the source's `execute`. Undeclared in a test or dev run is `X_ERROR_UNDECLARED`; `.contract()` scans `sql`'s own source; `openapi.json` and the MCP tool name each code. `As of 2026-11` |
| `audit` | no — default `false` | `true` records every call in the installed `AuditSink` — allowed, denied, failed, and a memo or cache hit (`replayed: true`). See [Audit](#audit-who-saw-what) |
| `http.path` | no | pins the read's URL in place of `/_x/query/<kebab>`: `http: { path: '/orders/:id' }`. Lowercase static segments and `:param`s, never `/_x`; each `:param` a REQUIRED `t.string` key of `input:` (`X_QUERY_HTTP_PATH_INVALID` at `query()`, as is an `http.method` other than `'GET'`). The URL's value joins the search string before the input is parsed; a search string naming the key differently is **400** `X_HTTP_PATH_INPUT_CONFLICT`. `client()` fills the URL; `queryClient` by name cannot see a pin. `openapi.json` publishes `{id}` `in: path`, the key gone from the query parameters. `As of 2026-11` |
| `etag` | no | `true` answers `GET` with a strong `ETag` (a SHA-256 of the body and the actor's authority, so one actor's validator never matches another's) and `cache-control: private, no-cache`; a matching `If-None-Match` is a bodiless **304**, decided AFTER the policy and the rate limit — a 304 is still a read of that person's rows, so a denied caller is 403 and the 304 spends the bucket. Opt-in: it moves the answer from `no-store` to the browser's disk. `openapi.json` documents the header, the `ETag` and the 304. On a `live` read, or beside `download`, `X_QUERY_ETAG_INVALID`. `As of 2026-11` |
| `timeoutMs` | no | this read's own `statement_timeout`, tighter than the role's: the source runs inside `withStatementTimeout` (`@ultimat3/db`), one read-only transaction with a transaction-local bound. **A `timeoutMs` read skips replicas** — a transaction is pinned to the primary. Firing is `X_DB_STATEMENT_TIMEOUT`; above the bound in force is `X_DB_STATEMENT_BOUND_INVALID` (a read cannot extend what the role was sized for); not a whole positive number, `X_QUERY_TIMEOUT_INVALID` at `query()`. `As of 2026-11` |
| `download` | no | `{ handle, expiresInMs? }` in place of `sql`: the read answers a FILE at a short-lived signed URL. Every rows field beside it is `X_QUERY_DOWNLOAD_INVALID`. See [A file at a signed URL](#a-file-at-a-signed-url--download) |
| cache tags | declared | `cache: { tags: [...] }`. Nothing derives them from `sql`. Not enforced: with `ttlMs` and no tag the entry lives out its `ttlMs` ([the contract](#every-cached-query-carries-a-tag)) |

Nothing else is a query field. Sorting, paging, and filtering are `input` fields consumed by `sql`.

## The fluent surface

Every projection this package owns is a method on the query — `liveFeed.live(input)`, never `toLiveQuery(liveFeed, input)` — and every declared field is lifted onto it. The MCP read tool is `@ultimat3/mcp`'s one projection, `toolFrom(liveFeed)` (`As of 25.0.0` there is no `.tool()`). A query has no `.def`.

| Member | Is | Rule |
|---|---|---|
| `liveFeed(input, options?)` | the read | the policy's actor half → parse input → evaluate policy → build source → execute, through the cache tiers. A reader refused whatever they send is 401/403, never `X_INPUT_INVALID` |
| `.as(actor, input, options?)` | the same read, as someone else | keeps the surrounding context whole — services, clock, locale, trace — and swaps only the actor. `null` is the signed-out caller |
| `.page(input, { first, after? })` | one bounded page | `{ rows, nextCursor, hasMore }` — the one page shape, `@ultimat3/core`'s `Page`, the same `findMany` answers; the `endCursor`/`hasNextPage` aliases left in 25.0.0. `nextCursor` is `null` exactly when `hasMore` is false (25.0.0: the last page used to keep a cursor), so `while (page.hasMore)` stops on the last page. The cursor is signed and scoped to `queryHash(name, input)` — the query's name and its parsed input, never `first` or `after`, which are controls rather than scope. There is no `offset` and there never will be. A `repo.ts` raw join pages with `keyset()` from `@ultimat3/db` ([Entities and Migrations](Entities-And-Migrations#paging-a-raw-join)): the same `Page`, its own surface |
| `.live(input, options?)` | the subscription descriptor | a `LiveQuery` carrying the **same** policy object, re-evaluated per subscriber |
| `.client({ baseUrl })` | the typed browser method | `GET /_x/query/live-feed?orgId=…`, keys sorted so one input is one URL. `.client(…).page(input, { first, after })` reads one page over the same route |
| `.describe()` | the manifest row | name, capability, tags, ttl, `live` |
| `.input` `.policy` `.cache` `.mcp` `.isLive` | the declaration, lifted | readable. `sql` is not among them |

`sql` is unreachable by design. The declaration lives in a private store inside `read.ts` and `@ultimat3/query` exports no reader for it, so `sourceFor` is the only thing that can build a source — one read path and one authz path, structurally rather than by convention. A hand-rolled object with `kind: 'query'` is `X_QUERY_FOREIGN`, never a registered read.

`isLive` is the declared boolean; `live()` is the subscription itself. Every projection needs the name `defineApi({ queries })` stamps on at boot — before that, `X_QUERY_UNREGISTERED`.

## Five projections

| Projection | Derived from | Shape |
|---|---|---|
| HTTP GET | name + `input` | `GET /_x/query/live-feed?orgId=…`, errors as `UltimateError` JSON |
| Read hook | the query's name, and `live` | `const feed = useQuery({ name: 'liveFeed', live: true }, { orgId })` in an island. It returns an `AsyncState` accessor; see below |
| Live subscription | `live: true` | WS frames `{qid, op, row, lsn}` patched into the page's one record store |
| Cache entry | `cache:` | key is the query name + who may share the answer (`cache.scope`, the calling actor by default) + a fingerprint of the parsed input + the sorted tag keys; see [Caching and invalidation](Caching-And-Invalidation) |
| MCP read tool | `input` + `policy` + name | one read tool per query, named for the export **verbatim** — `liveFeed`, never `live_feed`. The URL is kebab-cased; the tool name is not. Identical authz. See [MCP and AI](MCP-And-AI) |

### The read hook, precisely

**One read hook, `useQuery`**, in 21.0.0. `useLive` and `liveHookFor` are deleted.
Live-ness belongs to the query declaration, not to the hook an island picks.

```ts
import { useQuery } from '@ultimat3/realtime';

type FeedRow = { id: string; title: string };
declare const orgId: string;

const feed = useQuery<FeedRow>({ name: 'liveFeed', live: true }, { orgId });
// feed(): AsyncState<readonly FeedRow[]>; feed.refetch(); feed.release()
```

| Fact | Rule |
|---|---|
| The ref | `{ name, live?, entity? }`: the registered name, never the query **value**. Importing the value drags its read path into the island; measured at 698,801 B for the reference feed |
| `live: true` | rows arrive and move over the page's one socket |
| no `live` | one `GET /_x/query/<kebab>` through `clientTransport`. Name its `entity` to make the rows store records that any write moves; without it the list holds its rows itself and only `refetch()` moves them |
| What it returns | an `AsyncState` accessor: `pending`, `refreshing` (keeps the rows on screen), `ready`, `failed` |
| Lists hold ids | the rows come from the page's `RecordStore`, so a record updated through any path re-renders every list holding it |
| Input | read **once**, at call time. A changed input is a new `useQuery` |
| `poll` | `pollEvery(ms, { maxMs? })` from `@ultimat3/realtime`; non-live only, refused by type on a live ref: `refetch` every `ms` through `visibleInterval` from `@ultimat3/core/page`, which only an island importing `pollEvery` carries — hidden tab skipped with one make-up read on show, stopped by a lost session and by `release()`. A non-finite value is `finiteOption`'s refusal |
| Lifetime | released with the component that called it (**31.14.0**: `x build`'s island bootstrap installs Solid's `onCleanup` as `installRealtime({ cleanup })`); `release()` lets go sooner, and is the caller's for a hook held outside a component. A release runs once however many of them fire |
| Checked, not derived, `As of 2026-12` | the ref is still written by hand. `x verify`'s `manifest` step warns `X_QUERY_REF_DRIFT` at the `file:line` of a ref whose name no query answers to, whose `live` or `entity` the declaration contradicts, or whose input literal the schema refuses. `live: false` on a live query states one HTTP read on purpose. A ref built at run time is not read: `useQuery` logs its refusal to the console in development |
| Types | the row type is the caller's annotation (`useQuery<FeedRow>`), not inferred from the query. That is the price of never importing the query value |
| A server render | answers `pending` with no subscription |
| A browser bundle that never called `installRealtime()` | `X_REALTIME_UNINSTALLED` |

### The HTTP GET, precisely

Mounted for every registered query by `x dev` and by a container, from one composition — nothing to wire in the app.

| Fact | Rule |
|---|---|
| Method + path | `GET /_x/query/<kebab-export-name>`, the URL `.client()` derives with no server import — or the read's `http.path` pin, in its place |
| Input | the search string, coerced at the boundary (`t.number` from `"12"`) then validated by the query's own schema. Repeated keys are an array, and keys are sorted so one input is one URL. The typed client sends a `Date` as its ISO instant, and names a member that is `null` or `[]` under a reserved key: `{ assignee: null, state: 'open', teams: [] }` is `?_null=assignee&state=open&_empty=teams` (`As of 2026-12`; until then both were dropped, so an empty filter answered every row). A `null` or `undefined` inside a list has no spelling: the typed client rejects the call with `X_QUERY_INPUT_UNENCODABLE`, naming the member (`As of 2026-12`; it arrived as that word), and so does `query.url()` for a caller its policy admits: whoever it does not is answered the denial first. Send it as a member of its own, `{ unowned: true, owners: ['ana'] }`. A call on the server reads the list as it is. A member nobody sent is absent, and the schema decides; a **required** array alone reads as `[]`. `_null`, `_empty`, `_first`, `_after` and `_token` are no input member's name: `X_QUERY_INPUT_UNENCODABLE` at `query()` |
| Bad input | **400** `X_INPUT_INVALID`, with `x queries show <name> --json` as the fix — the same code and line every other surface of that read answers |
| Authz | evaluated once, inside the read, from the parsed input. `auth: 'public'` only for `allow()` — anything else is `required`, and an anonymous caller is 401 before the policy is reached |
| Caching | `no-store`. The URL names no actor while the rows are scoped to one, so a shared cache is something a CDN in front of the app configures knowingly. The read's own `cache:` tags ride along for a purge. `etag: true` is the declared exception: `private, no-cache` and a 304 for a held validator. The browser's own cache revalidates, so `useQuery` needs no code |
| Failures | `application/problem+json` carrying the code, cause and fix. A non-framework throw is the server's 500, never dressed as a read failure |
| A page | `?_first=20` answers `.page()`'s own envelope — `{ rows, nextCursor, hasMore }` — and `&_after=<nextCursor>` continues it. Without a control the answer is the bare array. The keys carry an underscore because `first` is a legal input member (a listing's own page size); declaring `_first` or `_after` as input is `X_QUERY_INPUT_UNENCODABLE`. A size outside 1–500 (`query({ maxPage })` raises it, up to 10,000) or an `_after` without `_first` is **400** `X_INPUT_INVALID`; a cursor that is not this read's is **400** `X_CURSOR_INVALID`. `As of 2026-09`. **A declared `.limit()` is the size of the listing** (`As of 2026-10`): `_first` pages inside it and never past it, the last page inside it answers `hasMore: false` and `nextCursor: null`, and a read meant to be paged to the end declares no limit |
| In `openapi.json` | every read, as a `GET` path item: the input as `in: query` parameters, then `_first` and `_after`, and a `200` that is `oneOf` the rows and the envelope, each row carrying the `rows:` members inline. A `single: true` read: the input parameters only, a `200` that is the row (one object when no `rows:` is declared), a `404`, and `x-ultimate.single: true`. A bearer mount's document carries the same operation at its prefix |
| One object | `single: true` answers the row itself, or **404** `X_NOT_FOUND` — see below |

### A read with a validator — `etag: true`

```ts
// `postRecord` in examples/dummy: the like island re-reads it on every load of /posts/{id}.
import { can } from '@ultimat3/policy';
import { from, query, t } from '@ultimat3/query';

interface PostRow {
  readonly id: string;
  readonly orgId: string;
  readonly likeCount: number;
}
declare const posts: readonly PostRow[];

export const postRecord = query({
  input: t.object({ orgId: t.uuid, postId: t.uuid }),
  policy: can('post:read'),
  etag: true,
  sql: ({ orgId, postId }) =>
    from<PostRow>('posts', posts).where({ orgId, id: postId }).orderBy('id').limit(1),
});
// GET /_x/query/post-record?…                      → 200, ETag: "…", cache-control: private, no-cache
// GET /_x/query/post-record?…  If-None-Match: "…"  → 304, no body (same actor, same bytes)
```

| Fact | Rule |
|---|---|
| Who sends `If-None-Match` | the browser, from its own cache, on every reuse — `useQuery` and `queryClient` carry no code for it. An API client sends the `ETag` it holds |
| Proved | `examples/dummy/apps/web/e2e/read-revalidates.e2e.test.ts`: across a real reload, the read reaches the server and crosses the wire as headers only (`transferSize` 300), the island still handed the whole body |
| When to declare it | a read re-asked while its answer rarely moves — a seed read, a poll. Not a read whose rows must never touch the device's disk |
| Not with | `live: true` (its cursor is its validator) or `download:` — `X_QUERY_ETAG_INVALID` at `query()` |

### A read of one object — `single: true`

```ts
import { from, query } from '@ultimat3/query';
import { t } from '@ultimat3/action';
import { can } from '@ultimat3/policy';
import { database, entity, text, uuid } from '@ultimat3/entity';

const posts = entity('posts', {
  tenant: 'orgId',
  columns: { id: uuid().primaryKey(), orgId: uuid(), title: text() },
});
const db = database({ posts });
type Post = typeof posts.$row;

export const postById = query({
  input: t.object({ id: t.uuid }),
  policy: can('post:read'),
  single: true,
  sql: ({ id }) =>
    from<Post>('posts', () => db.posts.where({ id }).all())
      .where({ id })
      .limit(1),
});
// GET /_x/query/post-by-id?id=…  → 200 { id, title, … }  ·  404 X_NOT_FOUND
// await postById.client({ baseUrl })({ id })  → Promise<Row>
// await postById({ id })                       → readonly Row[]  (unchanged in process)
```

| Fact | Rule |
|---|---|
| The body | the FIRST row `sql` returns — the one every in-process `[0]` of the same read takes. Say `.limit(1)`: nothing counts the rest |
| No row | **404** `X_NOT_FOUND`, `@ultimat3/entity`'s code, whose fix prints the SQL. The policy runs first, so a caller it denies is still 403 |
| Page controls | `_first` or `_after` is **400** `X_INPUT_INVALID`, and neither is published |
| `rows:` | the envelope as usual, with the row as `data` |
| The MCP tool | the row itself, or `X_NOT_FOUND` — the route's answer on both counts, over `tools/call`. A declared `rows:` publishes the row as `outputSchema`, with no `rows` wrapper |
| Not changed | `read(input)`, `.as()`, `.page()` and `.live()` still answer rows. `useQuery` reads lists: a single read in an island is `.client()` or `queryClient` |

### Two spellings of that client, one URL

`.client({ baseUrl })` binds one read; `queryClient<Api['queries']>({ baseUrl })` binds every registered read at once, the way `rpc<Api['actions']>` does for writes. Both run `queryClientMethodFor`, so the URL cannot differ between them.

```ts
// apps/web/shared/client.ts — the app's one place for both
import { rpc } from '@ultimat3/action';
import { queryClient } from '@ultimat3/query';
import type { Api } from '../api';

declare const baseUrl: string;

export const client = rpc<Api['actions']>({ baseUrl });         // writes
export const queries = queryClient<Api['queries']>({ baseUrl }); // reads
```

| Fact | Rule |
|---|---|
| When the map-wide one is the only option | a surface that may not import the feature — `site/`, where an edge into `app/` is `X_BOUNDARY_VIOLATION`. `.client()` needs the query object; `queryClient` needs only the `Api` **type** |
| Why two clients and not one | actions and queries are two registries (`defineApi`'s `actions:` and `queries:` keys) answering two methods. A read taken off the action client is a name that does not exist on `Api['actions']` — a compile error, which is the point |
| Types | the read's own `input` and row type. A list read answers `readonly TRow[]`, `limit(1)` included; a `single: true` read answers `TRow` and rejects with `X_NOT_FOUND` when the route 404s |
| Failures | the server's own code, off `problem+json` — `X_INPUT_INVALID` stays `X_INPUT_INVALID`. A gateway answering HTML, a network fault and a 2xx body that is not JSON are `X_CLIENT_TRANSPORT_FAILED`, the same code an action's client answers. It was `X_RPC_FAILED` until 21.0.0 |
| Rows are JSON, with their instants revived | what the body parses to, plus every value the server answered as a `Date` handed back as one (`As of 2026-10`, #710): the route names them in `x-ultimate-dates` by path — one entry per column of a list — and `clientTransport` revives exactly those. The body and the OpenAPI document are unchanged; a client that ignores the header reads ISO strings. A query's rows are never parsed on the way out (a declared `rows:` publishes structure, it parses nothing), so the header is how the row type's `Date` stays true. The header is capped at 1,536 bytes (`WIRE_DATES_MAX_BYTES`): an answer whose instants need one path each — a `string \| Date` column, a `[label, instant]` tuple — past that is sent with no `x-ultimate-dates` (and no `dates:` line), the client reads those instants as ISO strings, and the operation is logged once at `warn` as `http.wire_dates_dropped`. `As of 2026-11-19`. |
| `then` is not a read | the proxy answers `undefined` for it, so `await queries` resolves to the client instead of fetching `/_x/query/then`. Same rule in `rpc` |

## A file at a signed URL — `download:`

`As of 2026-10-31`. A read whose answer is bytes — a recording, an export, an attachment, a sealed
object decrypted on the way out — is a `query` with `download:` instead of `sql:`. Same input,
same policy, same name, same route; never a base64 string inside a JSON answer.

```ts
import { open } from '@ultimat3/core';
import { can } from '@ultimat3/policy';
import { query, queryClient, t } from '@ultimat3/query';
import { disk } from '@ultimat3/storage';

export const runRecording = query({
  input: t.object({ runId: t.uuid }),
  policy: can('recording:watch'),
  download: {
    expiresInMs: 600_000, // 1 000 … 3 600 000; default 300 000
    async handle({ input }) {
      const key = `runs/${input.runId}/recording`;
      const { bytes } = await disk('debug').get(key);
      const plain = await open(new TextDecoder().decode(bytes), { purpose: `run-debug:${key}` });
      return { body: plain, contentType: 'video/mp4', filename: `run-${input.runId}.mp4` };
    },
  },
});

// an island: mint, then hand the URL to the element that plays or saves it
declare const video: { src: string };
const client = queryClient<{ runRecording: typeof runRecording }>({ baseUrl: '' });
const { url } = await client.runRecording.url({ runId: '00000000-0000-4000-8000-000000000001' });
video.src = url;
```

| Step | What happens |
|---|---|
| `client.runRecording.url(input)` | `GET /_x/query/run-recording?runId=…` with no `_token` — the MINT. The policy decides as for any read (401/403, the declared `rateLimit:`, `audit: true` records it); the answer is `{ url, expiresAt }` |
| the token | the claims — query, `fingerprint()` of the parsed input, expiry on `ctx.now()`, the minting actor without `facts` — `seal()`ed with the app master key (AES-256-GCM, purpose bound to the query). The ACTOR is ciphertext: no id, role or grant is readable. The query's path and its input are plain in the URL, as on every read — keep a secret out of a download's input |
| `GET <url>` | the SERVE, to whoever holds the URL — a `<video>`, a tab, a caller's own user — with no session. Seal checked first (`X_QUERY_DOWNLOAD_TOKEN_INVALID`, 403), then expiry (`X_QUERY_DOWNLOAD_TOKEN_EXPIRED`, 410), then the URL's input against the bound fingerprint (403). `handle` runs as the minting actor |
| the answer | the bytes, `content-disposition` (`attachment` default, `inline` on request; ASCII `filename` + exact `filename*`), `nosniff`, `content-security-policy: default-src 'none'; img-src 'self'; media-src 'self'; sandbox` (an inline file loads nothing elsewhere), `referrer-policy: no-referrer`, `cache-control: no-store`; `content-length` when the size is known; one `Range:` window as 206, 416 past the end |

`handle` answers `{ body: Uint8Array | Blob | ReadableStream, contentType, filename, disposition?, size? }`, or `body: (range?) => BodyInit` with `size` required. A `Uint8Array` or a `Blob` (a `Bun.file`, sliced lazily) is always range-served; a stream only with `size`, else whole with `accept-ranges: none`, and a window of one reads and drops its prefix. The function form opens only the window: `(range) => range === undefined ? disk.stream(key) : disk.streamRange(key, [range.start, range.end])`. A sealed object cannot take it, since an envelope opens whole. A sealed object is one AES-GCM envelope, so it is read with `get()` (bounded by `maxGetBytes`) and opened whole before a byte is served.

`.live()`, `.page()`, `.as()`, `sourceFor` and an MCP tool are `X_QUERY_DOWNLOAD_ONLY`; the
manifest marks the read `download: true` (rows ↔ download is breaking), and `x routes` lists it
on the read's own `GET /_x/query/<kebab>`. In-process, `await runRecording(input, { ctx })` is
the `DownloadFile` and `await runRecording.url(input, { ctx })` the path.

## Owns / never

| Aspect | Rule |
|---|---|
| Projects to | HTTP GET, typed client hook, live subscription, cache entry with tags, MCP read tool |
| Owns | result shape + row-level filtering |
| Never | write, enqueue a job, send mail, read headers or cookies, authorize inside `sql` |
| Never | return partial data to satisfy a policy — filter rows in `sql`, decide yes/no in `policy` |

## `live: true` requires deterministic, bounded SQL

A live query without a `.limit()` is `X_QUERY_LIVE_UNBOUNDED` wherever its source is built (`packages/query/src/live-bounds.ts`), so `x verify`'s `exercise` step rejects it. As of 2026-11.

| Requirement | Why | Failure |
|---|---|---|
| `limit` | an unbounded result set has no bounded change buffer and no bounded reconnect snapshot | `X_QUERY_LIVE_UNBOUNDED` (500) on every read, `exercise` included |
| `orderBy` | the window's order is what a reader sees; without one it is `id asc` (the order is always made total by the id) | none: the id order is served |
| No `now()`, `random()`, or non-deterministic function | the same `(input, row)` must always yield the same membership answer | not checked: the author's to keep |
| No cross-tenant predicate | tenant scoping comes from `ctx`, not from `input` | `X_FORBIDDEN` at subscribe |
| The source reads as its subscriber's tenant | a sync node shares one read per `(query, input)` **per org**, in a context carrying that org — so `repo.list(limit)` needs no org argument on a live query, exactly as on a request | a source naming another org is `X_TENANCY_ACTOR_MISMATCH`; a subscriber with no org reading a tenant table is `X_TENANCY_ACTOR_ORG_REQUIRED` |

**A patched row lands where `order by` returns it** (`As of 2026-10`). The matcher, `from()`'s in-memory execution and the cursor fallback compare two values by the column's DECLARED kind, through `@ultimat3/entity`'s own comparator — `@ultimat3/query` has none. A `bigint()` or `decimal()` column orders by its digits (its row value is decimal text: `'9'` before `'10'`), a `uuid()` is a value whatever its case, a `timestamp()` is an instant. The kinds resolve from the entity declared on the table `from(name, …)` names; a relation no entity declares has none, and its digits compare as text — as a `text` column's do. A custom `SqlSource` calling `compareRows`, `matchesFilter` or `isAfterKey` passes `kindsOf(shape.entity)`; `compareValues` is gone.

**A text order is refused until it is code-point order**, `As of 32.0.0`. The matcher orders a
text value by code point; Postgres orders it by the column's collation, and on an
`en_US.utf8` cluster that is `apple` before `Banana`. A patched row then lands where the next read
does not put it, and a full window evicts the wrong row. So a live query ordered by a declared text
column — `text()`, or `enumerated()`, `url()`, `tz()`, `locale()`, which store text — not declared `.collate('C')` is refused at subscribe with `X_LIVE_ORDER_COLLATION`, in every
environment (`packages/query/src/live-collation.ts`).

| Fix | Cost |
|---|---|
| append `.collate('C')` to the `text()` column's existing declaration — `name: text({ max: 40 })` becomes `name: text({ max: 40 }).collate('C')`, its bound and modifiers kept — then `x db gen "<table> name collate C"` | an in-place `alter column … collate "C"`; every read of that column orders by code point, not only the live one ([Code-point collation](Entities-And-Migrations#code-point-collation)) |
| order the live read by a key the entity already declares that both readers order alike — a timestamp, a number, a uuid, or a `collate('C')` text: `.orderBy('postedAt')`. The refusal names the best one the entity has, or, when it has none, says to declare one (`createdAt: timestamp().defaultNow()`) | none when reusing a declared key. A new key on a stored entity needs a migration. The text column can still be filtered on. The only fix for `enumerated()`, `url()`, `tz()`, `locale()`: they have no `.collate()` |

Not refused: a relation no entity declares (it has no kinds), and a text primary key reached only as
the automatic `id` tiebreak.

**A text range is said, not refused**, `As of 33.5`. `gt`, `gte`, `lt` and `lte` on such a column, in a live
query's `sql` or in the `scoped()` policy it is read under, have the same two orders: `name > 'B'` leaves
`apple` out in Postgres and takes it in on a live change. A changed row can then be shown to a subscriber
the next read leaves it out for. The process logs `query.live.range_collation` once per query and column,
with the edit: the same `.collate('C')`, or `eq` and `in`, which both read alike. Fix one in a policy first:
there it decides who sees the row. A refusal is planned for the next major.

A page is served `order by <declared keys>, "id" asc`, and so is a live window — `As of 2026-08`,
the initial window, the matcher's patch positions and the read a reconnect falls back to are one
ordering. A row tied on every declared key lands where its id puts it, not after the tie
group, and not wherever the database happened to return it. `x queries show <name> --json`
prints the order. A row that reaches the matcher with no `id` is `X_QUERY_NOT_PAGEABLE`, never a
patch aimed at a position no client holds.

A non-live query has none of these constraints — it is just a read.

## What a change to a live query reads

`As of 2026-12`. The change feed carries a row as it is **stored**. What a reader sees of it is `sql`'s to
say: a column may be left out, masked (`nick: '***'`), shortened or computed, on every row or on some.
Nothing in a `sql` tells the framework that it hands rows on as they are, so **every live query** is
answered the same way: the change decides *that* a window moved, a read of the window says *what* is in
it now, and what moved goes out as patches with the rows that read returned. Of a row that a live screen
shows it says what the same read says over HTTP. Which rows it shows can differ in two cases, both under a
`scoped()` policy. The window's `.limit()` is cut before anyone's scope
([below](#a-scoped-policy-narrows-the-read)). And a scope over a column that `sql` masks is asked of the
mask on a live screen, of the stored value over HTTP: never mask a column that a scope compares under
its own name. Return the mask under another; the rows then carry the stored value too, so where a
reader may not have it, read the list with `.page()`.

| A change | Reads |
|---|---|
| adds a row to a window, changes one in it or moves it | one: the query as declared, up to its `.limit()`. One per window, which is one `(query, input)` per org, on each `sync` node that has it open, however many screens show it |
| takes a row out of a window | one: for the row that takes its place in a full one, and for what the rows that stay say, a count of them for example |
| cannot move the window: another table, another tenant, a row its `.where()` leaves out or that sorts past the end of a full window | none |
| moves a row to another tenant | one for each window that shows a row of that `id` |
| arrives with others, in one tick or while a read runs | one for all of them |
| moves many windows | one each. A `sync` node starts eight at a time and a query has four out; one that runs for over a second no longer counts among the eight. A page that opens one of those windows does not wait behind the eight |

Measured with Postgres on the same machine and a window of 50 rows: a change that 1,000 open screens
show took 9 ms, 100 such changes in one tick took one read, and a change that moved 200 windows of one
query took 55 ms.

A page that holds 512 rows or more of one live query is sent the window whole when it reconnects, instead of the changes alone: a cursor names 512 rows at most (`CURSOR_ID_LIMIT`). So is one that holds more than 512, when one of the first 512 leaves and none comes in its place. Where its node has the window open, that costs a longer answer and no read.

**An open page holds what the same read answers, moments after the write**, whatever happens to that
read, with one exception. A `sync` node that misses a write (its bus was away, or it was starting) reads its
windows again after 1, 10 and 65 seconds. Where a standby holds that commit for longer still, the write
shows with the next change to the window, and on a quiet window that may be long:

| When | Then |
|---|---|
| the change is told before other sessions see its commit, as behind a synchronous standby | it waits until a read would hold the commit, one second at most; a commit seen later than that has its windows read once more. A node that starts, or missed changes while its bus was away, reads its windows again 1, 10 and 65 seconds later for the same reason. The node asks `select pg_current_snapshot()`, once for all the changes that wait |
| another page opens the window and its read already holds a write whose change is still to come | the pages that are open are sent it too, as patches |
| the read fails | it is made again after 0.1 s, then at most about a second apart for as long as it fails; many windows owed at once are asked for more slowly, up to 2 ms apart for each of them, which is 20 s for 10,000 |
| the read does not answer | it is given up after 10 s, cancelled in the database and made again. Until then it holds one of its own query's four places, and for its first second one of the node's eight as well: eight that hang at once hold up another query's reads for that second. One that never ends, because its `sql` awaits something of yours without a deadline, is counted for a minute after that: six of them, and the query is read again when the minute is over |
| a page moves to another `sync` node | it is sent the window whole. That node reads the window only if nobody there has it open, if the page has seen changes that window has not, if its cursor cannot say which (the node it comes from had heard of none yet), or if it stands where the page did and holds a row the page left without: a deleted row does not come back |

The reads go to the primary, whatever `sql` asks for: a standby may not have the write yet.

| To do | Why |
|---|---|
| give a live `sql` the index its `.where()` and `.orderBy()` ask for | it runs once a change, not once a visit |
| put what its subscribers share in `.where()`: the room, the channel, the run | a change elsewhere then reads nothing |
| read the database in it, not a cache | an answer cached before the change is what would be sent |
| to take a value back everywhere, return `null` or a mask for it | a column a live query leaves out of a row leaves the screens that show it, as soon as no live query on the page still shows it. A refetch over HTTP blanks nothing it leaves out |

## A sealed column never rides on a row

Nothing parses a query's row on its way out: a declared `rows:` is published as the row's structure, never applied to the row. A `.sealed()` column
stays behind because the repository row does not enumerate it
([Sealed columns](Entities-And-Migrations#sealed-columns)), `As of 2026-10`.

| Projection | Sealed column |
|---|---|
| `GET /_x/query/<name>` — list, `Page`, `single: true`, the record envelope's `data` and `records` | absent |
| the MCP read tool, a `cache:` entry in a shared tier | absent |
| a live snapshot and every patch | absent |
| `query(input)` / `.as(actor, input)` called on the server | `row.password` reads the plaintext |
| a derived row — `rows.map((row) => ({ ...row, initials }))` | absent; the spread drops it |
| a derived row that names it — `({ id: row.id, token: row.token })` | **sent.** The only way to send a secret is to write its name |

| Refused | Code |
|---|---|
| `live: true` with a sealed column in `.where()` / `.compare()` / `.orderBy()` | `X_MATCHER_UNSUPPORTED` at subscribe — a change row carries no sealed column, so nothing could tell whether a change moves the window |

## Row-level policy filtering

Policy is not a subscribe-time gate that then trusts the stream.

| Moment | Check |
|---|---|
| Subscribe | `policy` evaluated against `{ input, actor }`. Denied → `X_FORBIDDEN`, no subscription created |
| Initial snapshot | every row filtered through the same policy |
| The same query over HTTP, MCP, on the server or by `.page()` | every row filtered through the same policy, `As of 2026-12`. The rows are the same ones unless the policy is `scoped()` and the window full. Both hold at most `.limit()` rows, and the live window is cut there before the scope, a page after it: a page can hold rows that the shared window was cut before |
| Each incremental patch | re-checked per row. A row that fails is **dropped, never sent** |
| The rule throws | on a row: that row is dropped. On more rows than it lets through, or with an error that is no row's: the subscribe is refused with it, and a screen already open keeps its rows until the rule answers again ([which errors are a row's](Policies-And-Authz#where-a-policy-is-evaluated)) |
| Actor change (role revoked, org left) | the subscription re-evaluates; rows that no longer pass are delivered as `delete` ops |
| Actor moves to another org | the subscription is re-seated on that org's own window and sent its snapshot: a window is one tenant's, and two orgs never share one |
| A refused subscription, on the page | `useQuery`'s `failed` state carries the node's error as a branded `UltimateError` — its code, cause and fix — never `X_INTERNAL` |
| Topic guards (tier 1) | `X_TOPIC_FORBIDDEN` — cause names the actor and topic, never the topic's data |

One authz system. A live query cannot become a second door into your data — that is the failure mode that killed the `allow`/`deny` generation of frameworks ([The eight primitives](The-Eight-Primitives)).


**What a page of a live query is.** Cut from the whole read (its `.limit()` rows) after the rule was
asked, so a page is full while admitted rows are left, `nextCursor` names a row that was served, and
the last page says `hasMore: false`. It costs one whole read per page, which the `.limit()` bounds: a live window is what a
screen holds, so page a long listing with a query that is not live. The rule is asked about the
rows of the page and the next one. A rule with no function of
yours that is handed the row (`can(permission)`, `canActor()`, `canInput()`, and `and`/`or`/`not` of those) is
asked once and costs nothing per row or per page, and its read keeps the `cache.scope` it declares. Any other,
and every rule under `scoped()`, is asked about each row, whether it reads `row` or not, and its read is cached
per actor.

**A query that is neither live nor `scoped()` asks no rule per row.** Narrow it in `sql`, or wrap the rule
in `scoped()`: it is then asked about every row, live or not. A rule that reads `row` on a query with
neither is logged once per query as `query.policy.row_unasked`
([which reads ask a rule about each row](Policies-And-Authz#where-a-policy-is-evaluated)).

## A scoped policy narrows the read

A policy built with `scoped(rule, (actor) => conditions)` ([Policies](Policies-And-Authz#scope--a-policys-database-filter))
hands its conditions to every read it guards, `As of 31.11.0` (`packages/query/src/scope-compose.ts`).
Without it the rule filters after the page is cut, so a viewer whose hidden rows precede their
visible ones gets a short page.

| What happens | Where |
|---|---|
| each condition becomes a `.compare()` filter on the `from()` builder `sql` returned, before the page is cut | the SQL text, the live shape and the provider's `RowWindow.filters`, exactly as a `.where()` would |
| the rule still runs on every row returned; a row it refuses is dropped, never served | a scope wider than its rule costs rows, never leaks them (`read-scope.test.ts`) |
| the read's cache key is the actor's, whatever `cache.scope` says | the rows are that actor's |
| a `sql` that returns a hand-written `SqlSource`, not `from()` | `X_QUERY_SCOPE_UNCOMPOSABLE` (500) on the call — never served unscoped. For whoever the scope answers `[]` it is served, the rule asked per row |
| the shared live window a sync node reads per org | built with no scope, and each subscriber's conditions are asked of each row, then the rule: at the first snapshot, of the rows a change moved (one that leaves the scope is removed from that screen, one that enters it arrives) and after a re-auth (`As of 2026-12`). A change asks about its own rows alone: where the scope itself has changed, a membership that ended for example, the other rows stay on the screen until they change or the window is sent whole, as on a reconnect that needs it or a re-auth of another actor. The window's `.limit()` is cut before anyone's scope, so a live screen can hold fewer rows than `.page()` answers, or none; that is logged once per query, `query.policy.live_scope_after_cut`. Where the scope holds one value per reader (`eq`), take that column into the query's input and filter by it in `sql`: each value then has a full window. A scope that admits several, an `in` for example, has no such input: read that list with `.page()` |
| a condition on a column the rows do not carry | `X_QUERY_COLUMN_UNSELECTED`, on the call and at subscribe |
| a condition on a whole `money()`, an `arrayOf()` or `bytes()` column, or the order of a `json()` one | a page has the database's answer, and `X_INVARIANT_VIOLATED` for a whole money, which is two columns there. On a live query the subscriber it holds for is refused, `X_QUERY_SCOPE_UNCOMPOSABLE` at subscribe: each row is judged in memory. `is-null` and `is-not-null` are answered on both |
| a build with `sourceFor(…, { unenforced })` | no scope: there is no admitted actor to scope by |
| an `or` group or a `via` hop | handed to the provider on `RowWindow.nodes`, for `.andWhereNode(node)`; a provider that never looks at an item of it while a `via` is there (its length and a spread of the window are no look, a loop and `structuredClone` are; one that applies them without looking says so, `from(name, provider, { appliesNodes: true })`) has its read refused, `X_QUERY_SCOPE_UNCOMPOSABLE`: nobody narrowed those rows. That an item was looked at is all that is checked: applying every one is the provider's. On a live query the subscriber it holds for is refused, `X_QUERY_SCOPE_UNCOMPOSABLE` at subscribe — `.page()` serves it |

The top level is a conjunction, and `and()` over scoped clauses joins their scopes into one.

## NULL

`As of 2026-08`, one rule for the generated SQL, the in-memory source behind `from()` and the live
matcher alike. `null` and a column the row omits are the same absence.

| Operator | NULL is | Generated SQL |
|---|---|---|
| `=` `!=` `in` | a value — it matches itself and nothing else | `is null` · `is not null` · `is distinct from` · `in (…) or is null` |
| `>` `>=` `<` `<=` | unknown — a NULL on either side matches nothing | `"col" > $n`, which already matches no NULL |
| `orderBy`, the cursor | the largest value: last ascending, first descending | `asc nulls last` · `desc nulls first` |

`where({ deletedAt: null })` emits `"deletedAt" is null` and binds no parameter. `= $1` with a NULL
argument is *unknown* in Postgres and unknown is never true, so before this the same read matched
every row from a memory source and no row from a driver. A cursor across a nullable sort key had
the defect one page later: page two stopped at the first NULL, and the rows behind it were
unreachable. `x queries show <name> --json` prints the SQL that says so.

**Both pagination systems now answer this the same way, `As of 2026-08-24`.** `@ultimat3/entity`'s
repo cursor used to refuse a nullable sort key outright rather than answer where a NULL sorts; it
now writes the same two orderings down (`asc nulls last` / `desc nulls first`), carries the absence
in the cursor and reaches it in the seek. One answer, per axiom 1. What entity still refuses is
narrower and is not about ordering: a **nullable primary-key column** used as the tiebreak —
`null = null` is unknown, so two rows sharing a sort value are indistinguishable to the seek and one
of them is served twice or never ([Entities and migrations](Entities-And-Migrations)).

## Request memo (tier 1) dedupe

Three components on one page calling `liveFeed({ orgId })` resolve **one** query.

| Property | Behavior |
|---|---|
| Coverage | every query, `cache:` or not. `cache:` buys the tier behind the memo, never the memo itself |
| Store | a map per request context, keyed by query name + `input` fingerprint + the query's tags |
| Lifetime | one request. No cross-request reuse, no eviction policy to tune |
| Hit cost | ~0 |
| Concurrency | the entry is the read *in flight*, so a caller that races the first one joins it instead of starting a competing read |
| Scope safety | two actors never share an entry — each request has its own context, and `.as()` reads in a child of it |
| Authorization | parsing, the policy and `sql` run on every call. What the memo holds is the execution, never the decision |
| Failure | a rejection is evicted, so the next read in the request retries rather than replaying one failure |
| Invalidation | none — a write in the same request drops tier entries, not memo entries. `fresh: true` is the read-past, and what it read replaces the memo entry, so the next plain read of that key sees the write too |
| Inside a transaction | a read is kept only until the next write, lock or rollback in it, and never past its end (`As of 2026-12`). Asked twice with no write between, it is still one statement. A `select` that calls your own function counts as a write; a view over one does not, so read past it with `fresh: true` |
| After a transaction the request read in | every query is read once more, so no read answers a row older than one the request was already shown (`As of 2026-12`), one made inside `onCommit` or `onRollback` included. A transaction it only wrote in changes nothing: `fresh: true` is the read-past |

Streamed `<Hole>`s ([Routes and render modes](Routes-And-Render-Modes)) are the common case: independent holes, one round trip to Postgres. The same memo is what keeps an uncached lookup called once per row of a list to one round trip — `As of 2026-08`, per row is what it used to cost.

The memo collapses the *same* read asked twice. Fifty *different* row lookups collapse one layer down, in the repo: `findById` issued across one microtask of a request is one `where "id" in (…)` ([Entities and migrations → Point lookups batch themselves](Entities-And-Migrations#point-lookups-batch-themselves)) — or, named on the chain instead of inferred from a loop, one `preload()` per relation ([Entities and migrations → Preload states a relation the loop would infer](Entities-And-Migrations#preload-states-a-relation-the-loop-would-infer)).

Fifty *counts* collapse neither way — one `count()` per row is fifty different questions, so nothing above the repo can batch them. The repo answers them in one statement instead: `db.likes.where({ orgId }).andWhere('postId', 'in', ids).countBy('postId')` is a map keyed by the column's values, biggest group first, with a value nothing matched absent rather than `0` ([Entities and migrations → A count per row is one grouped count](Entities-And-Migrations#a-count-per-row-is-one-grouped-count)).

### A cached query inside a transaction, or behind a read replica

`As of 2026-12`.

| A `cache:` query read | Is answered by | Because |
|---|---|---|
| inside an open transaction | the database, on the transaction's own connection. No tier is read or written | an entry from before would hide your own write, and a rollback would leave everybody a row that never existed |
| after it ended, in the request that read inside it | the primary, once, then the request memo | a tier may still hold the row from before: until the bust lands, or for the whole `ttlMs` if nothing busts it |
| after it committed, in every other request | the tiers, once the action's `invalidates` has dropped the entry | the bust waits for the commit, and a rollback busts nothing |
| on a miss, with `DATABASE_REPLICA_URL` set and a tag declared | the **primary**, once per miss | the entry is kept until its tag is busted: a standby still replaying that write would refill it with the old row |
| on a miss, with `ttlMs` and no tag | the replica | it promises its `ttlMs` and nothing else |
| on a miss, after the request already read those rows | the page it preloaded, while no process has busted the tag since; else the database again, as for what it read by itself (its memo) | they may be from before the bust that emptied the entry, and what is stored is served to everyone |
| inside another cached query | the tier every process shares, then the database; with no such tier, this process's own | its own copy, or the request's, may be from before a bust it has not heard of, and the outer entry would serve that to everyone (`As of 2026-12`). An entry in the shared tier that a bust has already begun to clear is a miss (`As of 33.5`) |

Inside a transaction a cached query costs a statement: when the cached answer is good enough, read it
before the transaction opens. With a replica, the primary serves the misses of tagged queries, one
statement each; `client.stats` counts what each server answered.

## Audit: who saw what

`query({ audit: true })` writes one record per call into the sink an action's `audit: true` writes to — one contract, `@ultimat3/core`'s `AuditRecord` / `AuditSink`, one installed sink — the `auditSink` adapter port, set as `auditSink:` in `apps/<app>/runtime.ts` ([Adapters](Adapters#auditsink); 31.0.0 deleted `setAuditSink`). `As of 2026-10`.

| Rule | |
|---|---|
| What is a call | `read(input)`, `.as()`, the HTTP GET, `.page()` — one record each. `sourceFor(…)` + `execute()` (how `@ultimat3/mcp` serves a tool): one per `execute()`, or one at the build when it is refused |
| A memo or cache hit | **recorded**, `replayed: true` — an audit of a read is who saw what, not what the database computed |
| Outcomes | `allowed` · `denied` (a policy refusal, before or after the input parse) · `failed` (an unparsed input, a spent rate limit, a throwing source) |
| `surface` | `server` · `http` · `mcp` — the same vocabulary an action's record uses |
| `name` | the export name. `action` holds the same value, **deprecated**, removed in 25.0.0 — read `name` |
| `primitive` | `'query'` (an action's record says `'action'`) — what tells a read from a write in one sink |
| `input` | the parsed input, never the raw payload; a persisting sink redacts it through `auditableInput` |
| rows | **never on the record**, as an action's result never is |
| Not recorded | `explainQuery()`, `describeSql()`, the shared live window: built `unenforced`, no caller to attribute |
| No sink installed | `X_QUERY_AUDIT_SINK_MISSING`, before the input parse |
| The sink refuses | a denied/failed record: logged (`audit.sink.failed`), the caller gets the original error. An allowed record: the rows are withheld, `X_QUERY_AUDIT_SINK_FAILED` — a read commits nothing, so retry |
| Group commit | opt-in, `As of 31.11.0`: `postgresAuditSink({ executor, groupCommit: true })` (`@ultimat3/action`) queues each record up to 5 ms or 256 records (`{ maxRecords, maxDelayMs }` to change either) and writes the batch as one `x_audit` insert. Each call waits on its own batch, so the rule above holds per call: a failed batch is `X_QUERY_AUDIT_SINK_FAILED` (an action's, `X_AUDIT_SINK_FAILED`) on every allowed call it carried. Flushed on drain, before the pool closes. Any sink with a `writeMany(records)`: `batchedAuditSink(sink, opts)` from `@ultimat3/action/adapter`. A batch that committed but lost its reply stores nothing twice (`As of 2026-11-19`): each accepted write keeps one row id through the single retry, and an insert skips a row already stored with identical facts — a different row under that id still fails `unique_violation` |

## Every cached query carries a tag

The contract. **Not yet a gate** — `As of 2026-08` `X_CACHE_UNTAGGED_QUERY` is reserved: no code path raises it, and `x errors explain X_CACHE_UNTAGGED_QUERY` refuses it ([Error codes → Reserved codes](Error-Codes#reserved-codes)).

| Case | Today |
|---|---|
| a cached query no tag covers | cached under a key no `invalidates` fan-out reaches — stale until its `ttlMs`, and forever without one |
| a tag no entity declares | `X_CACHE_TAG_UNKNOWN`, whose fix is the `declareTags([...])` call to paste — the opposite mistake, and the one that is enforced |
| the `x verify` gate | no step reads a query's tags. Nothing fails |

Until it is a gate, tag coverage is a review item, not a build error. Declare the tag — `CacheTagRegistry` and `declareTags` in [Caching and invalidation](Caching-And-Invalidation).

## Subscription caps

Load shedding is a decision with a typed error, not a fall-over.

| Code | Trigger | Fix |
|---|---|---|
| `X_SUBSCRIPTION_LIMIT` | a socket, tenant or node reached a cap; the error names which scope refused, and which knob | `raise maxPerSocket / maxPerTenant / maxEntries on the LiveQueryRegistry (per socket, default 128), or unsubscribe unused live queries` — and a **channel topic** cap answers `maxTopicsPerSocket` / `maxTopicsPerNode` on the `ChannelHub`. All constructor options, none an `app.config.ts` field |
| `X_CURSOR_STALE` | resume cursor outside the change buffer and no snapshot path supplied | `pass 'snapshot' to resumeFrom() so the fallback path can re-snapshot instead of failing` |
| `X_TRANSPORT_UNAVAILABLE` | the fanout bus is unreachable | point `NATS_URL` at a reachable nats-server |

Verbatim shapes: [`packages/realtime/src/errors.ts`](https://github.com/developerz-ai/ultimate/blob/main/packages/realtime/src/errors.ts). Full index: [Error codes](Error-Codes).

## Testing

`x test live` — its own runner, its own fixture shape. Runs against a cloned Postgres plus an in-process replicator and in-process NATS.

| Asserted | Why it catches regressions |
|---|---|
| Initial snapshot | the `sql` is right, ordered, and bounded |
| Incremental patch on write | the matcher's enter/leave/update decision is right for the changed row, and the patch holds what the read returns |
| Reconnect delta | resume from an LSN produces the same state as a fresh snapshot |
| Policy-filtered row never delivered | the per-row re-check actually runs |

Every `query({ live: true })` emits a test covering snapshot + one patch + one policy-filtered row, green on the first run. Extend it as the query grows — an untested live query is a red build.

```
x test live --json
x verify              # runs all six test types
```

## Introspection

| Command | Output |
|---|---|
| `x queries list --json` | `name`, `live`, `capability`, `tags`, `ttlMs` — the table header is `cmd-registries.ts`'s own |
| `x queries show <name> --json` | generated SQL, tag set, MCP tool shape |
| `x cache graph --json` | what a write to each tag evicts, including this query's entry |

## Rules

- One query per read shape. Two queries differing by a boolean is one query with a boolean `input` field.
- Filter rows in `sql`; decide yes/no in `policy`. Never mix.
- `live: true` needs `orderBy` + `limit`, always.
- Presence, typing indicators, and cursors are tier 1 channels forever — never model ephemeral state as rows ([Realtime](Realtime)).
- A cache miss must be correct and merely slower. No query may depend on a hit.
- NULL is a value to `=`/`!=`/`in`, unknown to `>`/`<`, and the largest value to `orderBy`. Never
  write a filter that reads a NULL a fourth way.
- One order, three readers: the generated SQL, the cursor and the live matcher all serve
  `<declared keys>, "id" asc`. Never sort a window by the declared keys alone.
- Cache keys are framework-generated. A hand-built key is a rejected PR.
