# @ultimat3/query

Owns the `query` primitive: reads, live reads, cursors, the incremental matcher. Tier 3.

## Boundary

- May import: `core`, `schema` (t0), `cache`, `db`, `i18n`, `time` (t1), `entity`, `policy`, `http` (t2).
- Never import: `action`, `jobs`, `realtime` (sideways), or any tier 4-5 package.
- Reads only. A query that writes is an `action` in the wrong file.

## Files

| File | Job |
|---|---|
| `query.ts` | the primitive: `query()`, `describeQuery`, `queryHash`; the front door for the read path |
| `read.ts` | **the one read path** (`runQuery`, `sourceFor`) + the private declaration store `sql` lives in |
| `parsed-input.ts` | `parsedQueryInput`: the parse alone, the input every `(query, input)` key hashes |
| `rows-override.ts`, `adapter.ts` | `@ultimat3/query/adapter`'s `overrideRows(query, rows \| fn \| undefined)`: canned rows where `sql()` is, AFTER the parse and the policy, never cached, no rule per row. Never on the barrel: `@ultimat3/testing`'s `stub()` is its one caller |
| `contract-test.ts` | `.contract()`, the generated suite; its `X_CONTRACT_*` codes are borrowed (`QUERY_BORROWED_ERROR_CODES`) |
| `exercise.ts` | the exercise twin. "Reached" is `sql()` built a source, read off the refusal (`beforeSql`). No transaction |
| `exercise-declarations.ts` | action's twin: `.contract({ exercise })` reads the app's `defineExercise()` entry by the query's name |
| `declared-errors.ts` | `judgedSql` / `judgedRead`, around `sql` and the source's `execute` in `read.ts`. `errors:` is checked where it is lifted (`facade.ts`), not in `query.ts` |
| `declared-errors-contract.ts`, `openapi-errors.ts` | `.contract()`'s source scan; core's builder bound to http's status |
| `http-pin.ts` | a read's pinned `http.path`, its check at `query()`, `servedQueryPath`, `queryHttpPinOf` |
| `http-pin-error.ts`, `input-null-error.ts` | what the browser client raises, without `errors.ts`'s titles |
| `facade.ts` | the fluent surface: binds each projection, re-implements none |
| `http.ts` | route projection (`GET /_x/query/<kebab>`, `enforcedBy: 'handler'`) |
| `client.ts` | typed read client (browser-safe); dispatches through `@ultimat3/core`'s `clientTransport`, never `fetch` |
| `client-scale-pins.ts` | compile-time pin: `queryClient` over 100 reads in 50 modules |
| `record-answer.ts` | a read's HTTP answer: bare rows, or the record envelope for an entity's branded `rows:` |
| — | flight control is **`@ultimat3/core`**'s `client-flight.ts` + `client-wire.ts`, re-exported. No local copy |
| `registry.ts` | export-name registration, `describeQueries()`, the `registerPrimitiveRegistrar('query', …)` announcement |
| `live.ts` | `LiveQuery` descriptor + cursor arithmetic + `spendQueryLimit` (a live subscribe's spend) |
| `rate-limit-gate.ts` | **the one place** a read's declared `rateLimit:` is spent |
| `subscribes.ts` | the relations a live read declares, and the two assertions that keep them true |
| `live-bounds.ts` | `X_QUERY_LIVE_UNBOUNDED`: a live source with no `.limit()`, refused after `sql()` in `read.ts` |
| `sealed-shape.ts` | a live read keyed on a `.sealed()` column is refused at subscribe (`X_MATCHER_UNSUPPORTED`) |
| `matcher.ts` | change event → minimal patch, `refill` when the window cannot place the row, or `X_MATCHER_UNSUPPORTED` |
| `pagination.ts` | `paginate()` over core's cursor codec — no offset, ever |
| `cursor-value.ts` | what a sort value becomes inside a cursor, and back |
| `input-shape.ts` | what a read's `input:` may be, given that its route is a query STRING |
| `sql.ts` | `explainQuery()` / `describeSql()` |
| `validate.ts`, `validate-unknown-keys.ts` | the input parse: `X_INPUT_INVALID`, `issues` + `issuesTruncated` on `meta`; an undeclared key is an issue (#1281) |
| `cache.ts` · `cache-fill.ts` · `cache-lease.ts` | the read path: the request memo · the fill through tiers · its TTLs |
| `search.ts` | `search()`, a query FACTORY over `.searchable()` columns |
| `source.ts` | `SqlSource` contract + `from()` in-memory reference |
| `shape.ts` | shared read vocabulary (filters, ordering, seek keys) |
| `column-kinds.ts` | `kindsOf(relation)`: a column's DECLARED kind, from `QueryShape.entity` |
| `policy-gate.ts` | **the only** file that asks `@ultimat3/policy` for a decision |
| `scope-compose.ts`, `scope-tree.ts` | a scope in the source, the rule per row (`RuleChecked`); a live window's (`inLiveScope`) |
| `policy-warnings.ts` | a policy a read could not apply |
| `row-tally.ts` | a row rule that throws: the row is out, or the read fails |
| `seen-commits.ts` | which commits a read holds |
| `audit-gate.ts` | `audit: true` — **the only** file that calls an `AuditSink` (core's): one record per call, an audited source per `execute()` |
| `audit-errors.ts` | `X_QUERY_AUDIT_SINK_MISSING` / `X_QUERY_AUDIT_SINK_FAILED` (titles in `errors.ts`) |
| `download.ts` | `query({ download })`: the build, the in-process file, the mint, the serve — through `admittedCall` |
| `download-token.ts` | the `_token`: claims `seal()`ed under the master key, opened against one query, one input, the clock |
| `download-http.ts` | the download route: mint JSON without `_token`, the file with it (`content-disposition`, and `Range:` by http's `objectResponse`; only `bodyOf` slices a body) |
| `download-errors.ts` | the four `X_QUERY_DOWNLOAD_*` classes (titles in `errors.ts`) |
| `search-string.ts` | `searchOf`: the input as a search string — the client's request and a minted URL, one encoding |
| `openapi.ts` | the read half of `openapi.json`; a declared `rows:` is published inline through `toWireOutputSchema`, today's bytes otherwise |

## Invariants — the read path

- Every surface goes through `sourceFor`: the policy's actor half (`guardQueryBeforeInput`), parse input,
  evaluate policy, build the source. A second read path is the one unforgivable change here.
- **A `live: true` read asks its rule per row on EVERY surface**, as the socket does, when the rule READ
  `row` on admission (`guardQueryReadsRow`); then its key is the actor's and a page is cut from the whole
  read (`windowOfWhole`), so a cursor is about served rows alone. Neither live nor scoped: a warning,
  rows unchanged until a major. A throw about a row (`isAboutRow`) drops it; any other, or more throws
  than admitted rows (`RowTally`), fails the read. `row-rule.test.ts`, `row-throws.test.ts`.
- **An explicit `ctx` is INSTALLED, never merely passed** — the ambient context (which
  `@ultimat3/entity`'s tenant guard reads) must be the identity `guardQuery()` decided about.
  `read-context.test.ts` asserts ambient, `options.actor` and `options.ctx` are one caller.
- **Skipping a read's policy costs a WRITTEN REASON** (`unenforced?: string`; blank refused).
  `ToLiveOptions.enforce` stays a boolean, translated into `SHARED_WINDOW_REASON`.
- The declaration never leaves `read.ts`. `defOf`/`stashDef`/`hasDef` are never re-exported from
  `src/index.ts` — that omission is the enforcement. A query has no `.def`; outside the package read
  `.input`/`.policy`/`.cache`/`.mcp`/`.isLive` or `describe()`. A projection is reached through the
  query (`liveFeed.live()`); new methods are bound in `facade.ts`. **No MCP tool is projected
  here**: `@ultimat3/mcp`'s `toolFrom` is the one projection, through
  `sourceFor(…, { surface: 'mcp' })` (`index.test.ts`, `dsl.test.ts`, `type-pins.ts`).
- `src/index.ts` re-exports `t` from `@ultimat3/schema` **verbatim** (`index.test.ts` asserts identity).
- **`LiveQuery` describes the read *and* runs it** (`execute()`, never memoised).
  `@ultimat3/realtime`'s shared window reads through it.
- `mcp` is opt-in: `openapi.ts` asks core's `isMcpExposed`.
- **A read has ONE tool name, the export name verbatim** (`index.test.ts`).
- **`queryClient` is the map-wide read client (mirror of `rpc`)**; both spellings run
  `queryClientMethodFor`. **`toQueryRoute` and `client()` derive the same URL from core's `queryPath`, or from the read's pin, which both read from the declaration.**
- **`QueryClient` typechecks at any app size, and a `.test.ts` cannot say so** (`tsconfig.json`
  excludes them): `client-scale-pins.ts` is source, so a regression is a `typecheck` error. The map
  it pins is the intersection `@ultimat3/action`'s `Merge` hands over; that package pins `Merge`.
- **The route coerces (`coerceQuery`), `runQuery` validates.** No `request.query(schema)` and no
  `meta.input` on the route.
- **The client and the route are two halves of one encoding.** `searchOf` sends a `Date` as its ISO
  instant and names a `[]` / `null` member under `_empty` / `_null`; `searchInputOf`
  (`input-shape.ts`) puts them back. Absence is the schema's answer, a REQUIRED array's `[]`.
  `http-round-trip.test.ts` pins both ends.
- **A `single: true` read answers the row or `X_NOT_FOUND` by ONE rule** (`single-answer.ts`:
  `oneRowOf`, `readAnswer`) — the route and `@ultimat3/mcp`'s served tool both call it.
- **`rateLimit:` is spent ONCE, in `buildSource`** (`rate-limit-gate.ts`'s `spendReadLimit`), for
  every enforced build — route, `page()`, the MCP tool (`surface: 'mcp'`, judged as `'mcp'`, as an MCP action is).
  `'server'` and an `unenforced` build spend nothing. A live subscribe spends via `live.ts`'s
  `spendQueryLimit`, called by realtime per subscriber. `toQueryRoute` sets `rateLimitedBy:
  'handler'` and no stage bucket. Counted in `@ultimat3/http`'s installed store; key
  `query:<name>|<subject>`. `toBucket` is http's — never a local copy. `rate-limit-surfaces.test.ts`.
- **`deprecated:` is a compat WINDOW**: `Deprecation` / `Sunset` / `rel="successor-version"` on every
  answer, rendered ONCE at projection (`X_QUERY_DEPRECATION_INVALID` at mount). Versioning is two
  deployments behind one ingress.
- **The span wraps the whole read** (`readRows`); bounded
  attributes only — never the input or an actor id. `telemetry.test.ts` asserts the extent through
  `currentSpan()`.
- **`policyCapability` is a display label; `policyPermissions` (`QueryDescriptor.permissions`) is
  what a report matches on.** Both are `@ultimat3/policy`'s, imported from there.
- **`client.ts` injects `traceparent`** before the caller's headers.
- **A read is `no-store`, and its policy is `enforcedBy: 'handler'`** — `runQuery` is the one
  evaluation (`http.test.ts` counts exactly one).
- **`meta.auth` comes from `@ultimat3/policy`'s `admitsAnonymous`** (a walk of the tree), never the root
  combinator. Never re-exported here (`index.test.ts`).
- `registry.ts` announces `registerQueries` in core's registrar table at import; `defineApi` in
  `@ultimat3/action` depends on it (`X_REGISTRAR_MISSING` otherwise).
- `registerQuery`/`registerQueries` are on `@ultimat3/query/loader` (`loader.ts`), never the barrel:
  `defineApi` is an app's one path; `x`'s loader and framework fixtures import the subpath
  (`loader.test.ts` pins both).
- Authz goes through `enforce(surface, policy, { input, actor, ctx })`; a live denial keeps its 4403
  close code on `QueryDeniedError.denial`. Policy runs per subscriber for live queries — never cache a
  decision across actors.
- **This package strips NO column, and must not start.** A query has no output parse; a
  `.sealed()` column is absent from every projection because `@ultimat3/entity`'s repository row
  does not ENUMERATE it (`serverOnly`, `packages/entity/src/sealed.ts`). So nothing on the read
  path may rebuild a row property by property from a column list or `Object.getOwnPropertyNames`
  — `JSON.stringify`, a spread and `Object.keys` are the only walks. `sealed-egress.test.ts` pins
  HTTP (list, `Page`, single, envelope), MCP, live, the cache tier and a derived row.
- **A live read keyed on a sealed column is refused at subscribe** (`assertNoSealedKey`, called by
  `toLiveQuery`): a change row carries none, so the window would be read once and never patched.
  The refusal names the column, never the filter's value.
- **The document's row and the MCP tool's are one narrowing** (`toWireOutputSchema`, `As of 2026-11`). Inline, never a component: the CLI merges only `paths`. Structure only: rows are never re-parsed, so a bound or a closed object is a promise nothing enforces. `openapi.test.ts`, `sealed-egress.test.ts`.

## Invariants — download

- **A download is a `query`, never a ninth primitive** (`docs/history/primitive-factories.md`):
  `download:` replaces `sql:` and every rows option is refused beside it (`X_QUERY_DOWNLOAD_INVALID`).
- **Its stored `sql` throws `X_QUERY_DOWNLOAD_ONLY`** — the ONE refusal every rows projection meets.
  Never add a per-projection `download` check.
- **Mint and in-process call go through `admittedCall`** (`read.ts`, the front half `buildSource`
  shares). The serve re-parses through it as `unenforced` with a written reason: the token IS the
  policy's decision. Never re-run it at serve (no `facts`); a round trip that changes the input
  is judged at mint.
- **The token is SEALED, never signed**: it carries the actor. Seal before expiry before input —
  an expired forgery is a forgery. `X_SEAL_KEY_MISSING` stays a 500 (the server's fault).
- **`audit: true` records the mint, `rateLimit:` spends at the mint** — a player's `Range:` GETs
  are one admitted read.
- `download-http.ts`: a function `body` is handed the window by `objectResponse`, with `size` required by type and by `assertFile`.

## Invariants — audit

- **`audit: true` observes the read path, never forks it**: `buildSource` fills the trace (`input`,
  parsed-or-nothing on a pre-parse denial); `readRowsIn` sets `replayed`. The record shape and the
  sink are `@ultimat3/core`'s (`AuditRecord`, `installAuditSink` on `./adapter`) — shared with `@ultimat3/action`, and
  `AUDIT_RECORD_FIELDS` is the parity pin both packages' tests assert (`audit.test.ts`).
- **A memo or cache hit is recorded** (`replayed: true`): an audit of a read is who saw what.
- **One record per CALL**: `runQuery` and `readCall` (`.page()`) record the whole call;
  `sourceFor` hands out an audited source (one record per `execute()`, `@ultimat3/mcp`'s served
  tool included) and records a refused build at once. An `unenforced` build records nothing.
- **Never the rows.** The sink is resolved before the parse (`X_QUERY_AUDIT_SINK_MISSING`); a
  refused allowed record withholds the rows (`X_QUERY_AUDIT_SINK_FAILED`); a refused denied/failed
  record is logged and the original error wins. `audit-surfaces.test.ts`.

## Invariants — the client

- **Flight control is `@ultimat3/core`'s, and NOT re-exported** (`clientFlight`,
  `DEFAULT_CLIENT_RETRY`, `isTransientFailure`, `isSuperseded` — `X_HELPER_COPY` refuses a value
  re-export; only the types `ClientFlight`/`ClientRetry` the options name). Fix the pipeline in `packages/core/src/client-flight.ts`. No new error
  code, curve, fence or retry loop here; `bun run flight-copies` says so.
- **`isTransientFailure` INVERTS `retryDecision`'s unclassified default**: a caller's own
  `AbortError` is terminal.
- **`ClientFlight` is a TYPE inside `client.ts`, never a value.**
- **Every read dispatches through core's `clientTransport`; `client.ts` calls no `fetch`.** The
  transport owns `Accept`, trace/budget headers, the principal fence, the error decode and the record
  envelope; the flight handed to it dedups concurrent identical reads. `bun run browser-transport`
  is the guard.
- **`@ultimat3/query/client` is the read client without the barrel** — `client.ts`
  imports core from `@ultimat3/core/page`, the page keys live in the leaf `page-keys.ts`, and
  `client.ts` never imports `page-controls.ts` or `stable.ts`. `client-bundle.test.ts` fails on any
  titles table in the graph or past its ceiling; `client-subpath.test.ts` pins the specifier.
- **The record envelope is derived from `rows:`** — `answersRecords(rows)` (`hasEntityRows`,
  `@ultimat3/entity`), decided once at projection for `http.ts` and `openapi.ts`, sent on every
  answer. No `rows:` is byte-identical on the wire.
- **The `sideEffects` array is load-bearing**: `errors.ts` and `registry.ts` run at import. Never `false`.

## Invariants — numbers, search, live declarations

- **Every numeric option is refused when not FINITE** (`finiteOption()`: the read cache's `ttlMs`,
  `search()`'s `page.max`, `page.default`, `termMax`). `finite-bounds` pins this package at zero.
- **`search()` is a FACTORY over `query()`**: it owns the input schema (`q` + a bounded `limit`),
  refuses a blank term and calls `.search(term)` on the chain the app hands it (structural
  `SearchChain`). No `PRIMITIVE_FACTORIES` row (it returns a query from the query package). **It serves
  ONE page**: `windowOf.execute` refuses only when rows would be CUT; `onePage.seek` narrows with
  `Builder.limit()`, never `Builder.seek()`, so the chain's own ranking survives; no `total()`.
  Its three refusals (blank term, a cursor, a window that cuts rows) are caller-reachable, so each
  is `X_INPUT_INVALID` — never core's `assert`. `search.test.ts`'s fixture must stay NOT
  id-ascending.
- **`subscribes:` is DECLARED (nothing can derive it) and CROSS-CHECKED**: `toLiveQuery` asserts
  `shape.entity` is among the declared names at first subscribe (`X_QUERY_SUBSCRIBES_DRIFT`) —
  membership, never equality. An empty list, or one on a non-live read, is refused at `query()`
  (`X_QUERY_SUBSCRIBES_INVALID`).
- **A read's `input:` must survive a query STRING** (`input-shape.ts`, `X_QUERY_INPUT_UNENCODABLE`):
  refused are structural members (`object`, `record`, `money`, or an array/union of one), a REQUIRED
  nullable member, a non-object top level; a `null` IN a list, when sent. No introspection: left alone.

## Invariants — ordering, cursors, the matcher

- The matcher patches from `QueryShape`, never from SQL text.
- `paginate` has no `offset` and never grows one; it is reachable only as
  `query.page(input, { first, after })`. **A page is bounded**: `first` is 1…`MAX_PAGE_SIZE`
  (10,000 — `@ultimat3/entity`'s, imported; this package never re-publishes it). **The wire's
  bound is `MAX_WIRE_PAGE_SIZE` (500)**, raised per read by `maxPage` (`assertMaxPage` at
  `query()`, `X_QUERY_MAX_PAGE_INVALID`); the route and `openapi.ts` both read `target.maxPage`.
- **A declared `.limit()` bounds the LISTING, on every page**: the window is
  `min(rowsLeft, first + 1)`, and a limited read's cursor carries the rows served so far at the
  tail of its key (after the typed id). A cursor without it is `X_CURSOR_INVALID` on a limited
  read. `Builder.seek()` takes the smaller limit too. `pagination-limit.test.ts`.
- **A `RowProvider` may be a list, a sync function or an async one** (`source.test.ts`). A
  function is HANDED the `RowWindow` (`after`, `limit`, `order`, `filters`) on every `execute()`,
  and the builder re-applies all four over its answer (`pagination-window.test.ts`).
- **A cursor is a position, not a row**: `isAfterKey` (`source.ts`) is the one definition of "after";
  never reintroduce a row lookup. The seek predicate is spelled out per key
  (`(a < $1) or (a = $2 and id > $3)`), never a row-value comparison.
- **NULL has one meaning, `isNull`**: `=`/`!=`/`in` treat NULL as a value (`is null`,
  `is distinct from`, `in (…) or is null`); range operators treat it as unknown; `order by` treats it
  as the largest value (`asc nulls last` / `desc nulls first`). Never bind a parameter where NULL is
  the tested value. `in` with an empty or non-array operand is `1 = 0`.
- **The id is the tiebreak that makes the order total.** No id is `X_QUERY_NOT_PAGEABLE`, never
  `String(undefined)`. **`totalOrder`** (declared keys, then `id asc`) is the served order for SQL,
  memory and `positionFor`; never add `id` to `QueryShape.orderBy`. A live read asks for it via
  `SqlSource.total()` (called by `buildSource` for `surface === 'live'`), never `seek(null, limit)`.
- **The keyset tiebreak keeps the id's TYPE** (`SeekKey.id: unknown`), carried at the tail of `key`
  through `serializeSortValue` (`pagination-id-type.test.ts`).
- **A sort value carries its TYPE through the cursor** (`cursor-value.ts`: `{ $x: 'date' | 'bigint',
  v }`; `undefined` → `null`). Untaggable values are `X_CURSOR_VALUE_UNSUPPORTED` where the cursor is
  minted.
- **This package has NO comparator.** How two values compare is `@ultimat3/entity`'s
  `compareByKind` / `sameValueOfKind`, asked under the column's declared kind (`kindsOf(shape.entity)`,
  `column-kinds.ts`). `compareRows`, `matchesFilter(s)` and `isAfterKey` REQUIRE the `KindOf`; never
  add a `typeof` branch here — fix the rule in entity. `equalOrBothNull` adds only this package's
  NULL rule. `compare-parity-fixture.ts` is the one table: `compare-parity.test.ts` (entity, matcher,
  `from()`) and `compare-parity.live.test.ts` (Postgres). `grep compareValues src` stays empty.
- **A relation no entity declares has no kinds** — digits there are text, as in a `text` column.
  `shape-order.test.ts` reads `@ultimat3/entity`'s `COLUMN_KINDS`, one case per kind.
- **A refill is owed by a FULL window only** (`held >= shape.limit`). **A move OUT of a full window is
  a `refill`, never an `add`.**
- **A position is decided against the rows the WINDOW holds**: `unprojectedOrderKey` — a held row
  missing an ordering column (`Object.hasOwn`, never a value check) gets a `refill` rather than a
  guess. A delete is addressed by index and still patches.
- **`tagKeys` is `@ultimat3/cache`'s** — the only public one; never restore a local copy.
- **A fingerprint is `@ultimat3/core`'s** (`canonicalJson` + SHA-256/16 `fingerprint`), tagging `Date`,
  `Map`, `Set`. `query-hash.test.ts` pins it at `queryHash` and `cacheKeyFor`. `stable.ts` keeps
  `columnOf`; core's `isJsonObject` is imported from core (`X_HELPER_COPY` refuses a re-export).
- The cursor codec is `@ultimat3/core`'s; this package supplies only the scope (`queryHash(name,
  input)`) — of the RAW input (known limit: a stripped key re-scopes a cursor; kept so outstanding
  cursors stay valid). A live hash is the parsed input's (`builtFor`). An unverified cursor is `X_CURSOR_INVALID` (`CursorInvalidError`, core's — imported from `@ultimat3/core`, never re-exported).

## Invariants — caching

- **The request memo holds the read, not the rows**: `readOnce` publishes the in-flight promise
  before its first await; a rejection is evicted. `requestMemo(ctx)` is `@ultimat3/cache`'s
  `memoFlights`: one store, 8 MiB per ctx, never a second here.
- **Every read is memoized; only a `cache:` read goes through the tier** (`readThrough`). One key
  function, `cacheKeyFor`, over the PARSED input `admitAndBuild` returns — never `raw`, or a
  stripped `?junk=N` is an entry and a read per N (`read-cache-key.test.ts`). Outside, a key
  hashes `parsedQueryInput(query, raw)`.
- **A cache key carries the read's AUTHORITY** (`readAuthority`; `cacheKeyFor`'s fourth argument is
  required). `scope` defaults to `'actor'`; `'tenant'` with no `orgId` narrows to the actor.
  **`'actor'` is core's `actorAuthority`**: grant set and facts. `undefined` (`sharedAuthority`) skips
  the tier; the memo goes by the facts as they are now (`ownAuthority`; `undefined`: no memo). Rows a
  rule was asked about: `asked:`. `cache-facts.test.ts`.
- **`cache.ttlMs` is judged at `query()`** (`X_QUERY_CACHE_TTL_INVALID`). A `cache:` read always
  expires: `def.cache.ttlMs ?? DEFAULT_READ_CACHE_TTL_MS` (60 s); an unset TTL is OMITTED so the tier
  defaults.
- **A fill is FENCED inside `cacheStack.read`**, never a second time here (`cache-fence.test.ts`).
- **This package owns NO cache store**: a `cache:` read fills `cacheStack(registeredTiers(), { clock })`,
  uncached with none registered. Never call `tier.invalidateTags()` here.
- **The read path reads NO clock**: a relative `ttlMs`.
- **In a transaction: no tier, the memo keyed by `transactionRevision()` (memory's: none); over, one READ in moves it on** (`eraOf`).
- **A tagged fill reads the primary** (`withPrimaryReads`), an untagged one the replica; neither takes a row from before a bust (`quietSince`), nor, nested, a near tier's.
- **The memo holds an execution, never a decision**: `buildSource` (parse, guard, `sql()`) runs first,
  on every call.
- **`fresh: true` skips the memo going in, publishes going out.** Canned rows, an `unenforced` read and
  one with no key touch neither.

## Commands

```
bun test ./packages/query/
bun run typecheck
```

Why each rule above is shaped the way it is: [`docs/history/query.md`](../../docs/history/query.md).
