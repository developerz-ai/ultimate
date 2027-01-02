# Data layer

Postgres, no ORM. `postgresDriver()` (`packages/entity/src/pg-driver.ts`, `pg-sql.ts`) emits hand-written parameterised SQL, and it stays legible so an agent can read the statement and self-correct ([`../idea/01-stack.md`](../idea/01-stack.md)). `@ultimat3/entity` owns the schema→type→repo chain; nothing else touches SQL.

## Entity

A table + its domain type + invariants **the database also enforces**.

```ts
export const posts = entity('posts', {
  columns: {
    id: uuid().primaryKey(),
    orgId: uuid().references(() => orgs.id, { onDelete: 'cascade' }),
    title: text({ max: TITLE_MAX }),
    status: enumerated(POST_STATUSES).default('draft'),
    publishedAt: timestamp().nullable(),
    createdAt: timestamp().defaultNow(),
    deletedAt: timestamp().nullable(),   // presence alone makes the entity soft-deletable
  },
  tenant: 'orgId',
  invariants: (c) => [
    invariant('post_title_present', c.title.trimmed().minLength(1)),
    invariant(
      'post_publish_coherent',
      c.satisfies(hasCoherentPublishState, ['status', 'publishedAt']),
    ),
  ],
  indexes: [{ on: ['orgId', 'publishedAt'], order: 'desc' }],
});
```

| Aspect | Rule |
|---|---|
| Signature | `entity(name, init)` — name first, `init` is `{ columns, tenant?, primaryKey?, invariants?, indexes?, tags? }` |
| Projects to | SQL DDL, domain type (`typeof posts.$row`), migration, repo, admin screen, seed factory, cache tag |
| `tenant` | required on any multi-tenant entity; names the column, not a value. `.tenant()` on the column says the same thing, `init` wins when both appear, and with neither a column named `orgId` is inferred — silence never means unscoped |
| `invariants` | one callback `(c) => [...]`, each entry `invariant(name, expr)` written in the expression language, so one declaration yields the TS check **and** the `CHECK`/`UNIQUE` the migration emits. `c` is typed from `columns`, so a typo is a compile error that names the real column |
| `trimmed()` | strips leading and trailing **spaces** only, exactly as the `btrim(col)` it emits — a tab-only title passes `trimmed().minLength(1)` on both sides. `c.title.matches(/[^ \t\n\r\f\v]/)` refuses all-whitespace; `\S` is refused, because the two regex engines disagree on it |
| A JS-predicate invariant | `c.satisfies(fn, [...columns])` and `c.matches(fn)` cannot be translated, so they report `kind: 'assert'` with `sql: null` — a rule the DB does not know is a rule a migration script can violate, and it is never faked as a CHECK |
| A pattern invariant | `c.<col>.matches(/re/)` — a **`RegExp`**, not a predicate — renders `col ~ '…'` into a real CHECK. Nothing is translated: `pattern.source` is the string `.test()` runs *and* the string spliced into the constraint, so the two engines cannot drift. A construct JS and Postgres read differently (`\b`, `.`, `\w`, `\s`, a backreference, a POSIX class, …) is **refused at declaration** with the portable spelling in the `fix:`, never emitted as a lookalike — `packages/entity/src/pattern-portability.ts` names the subset and measures every exclusion against a live server |
| Soft delete | the presence of a `deletedAt` column, not a flag — there is no `softDelete:` option |
| Never | business logic, I/O, HTTP awareness, policy decisions |

Two enforcement points, one declaration. The TS check gives a typed error with a field path; the DB constraint means a bulk `UPDATE` from a migration, a psql session, or another service cannot write a row the app considers impossible.

## Repo

Generated per entity. The **only** place SQL lives.

`Repo<T>` in [`packages/entity/src/repo.ts`](../../packages/entity/src/repo.ts) is the contract both drivers implement — `memoryRepo()` and `postgresRepo()`, one meaning.

| Method | Notes |
|---|---|
| `findById(id)` | tenant filter applied automatically; returns `null`, never throws on miss. Inside a request, the calls issued in one microtask are **one** `where "id" in (…)` ([`coalesce.ts`](../../packages/entity/src/coalesce.ts)) — same scope, same soft-delete filter, one round trip. An id that is a foreign key on a page this request read resolves that key for the whole page instead ([`jit-preload.ts`](../../packages/entity/src/jit-preload.ts)), which is what batches a sequential `for … of` loop |
| `findMany(args)` | cursor-paginated only (below); leaves its page's foreign key values behind for the preload above |
| `inBatches(size)` | not on `Repo<T>` — a `ReadBuilder` terminal, `for await (const batch of db.<table>.where({ … }).inBatches(500))`. `findMany` in a loop over its own cursor ([`batch.ts`](../../packages/entity/src/batch.ts)), so a batch **is** the page `page()` would have returned at that position and there is no second read path. The handle is the iteration: `break`, a throw and `await using` all stop the next statement, and `.cursor` is where it stopped — `.after(cursor)` resumes it |
| `preload(name)` | not on `Repo<T>` — a `ReadBuilder` chain method, `db.<table>.preload('<relation>')`, resolved by `page()`/`all()`/`one()`. One more `where <key> in (…)` per named relation, over the page `findMany` already read ([`preload.ts`](../../packages/entity/src/preload.ts)); several relations resolve concurrently, and naming one twice is one statement |
| `insert(values)` / `update(id, patch)` | invariants run before the statement |
| `insertAll(rows)` | many rows, one `insert into … values (…), (…) returning *` ([`pg-sql.ts`](../../packages/entity/src/pg-sql.ts) builds *every* insert, so `insertAll([row])` is the text `insert(row)` produced). Resolves with the rows as stored; past 65535 bind parameters it is several statements in one transaction ([`bulk-write-send.ts`](../../packages/entity/src/bulk-write-send.ts)), so a call is all or nothing. The `(…), (…)` list compiles in one `sql` call ([`pg-values-list.ts`](../../packages/entity/src/pg-values-list.ts)) |
| `insertAllCount(rows)` / `upsertAllCount(rows, args)` | optional; the typed handle's `{ returning: false }`. The same chunks with no `returning`, a count back, nothing decoded |
| `copyAll(rows)` | optional; one `COPY … FROM STDIN` through `@ultimat3/db`'s `copyIn` when `canCopyIn(client)` ([`pg-copy.ts`](../../packages/entity/src/pg-copy.ts)), else the count-only insert. Every row names the same columns ([`copy-plan.ts`](../../packages/entity/src/copy-plan.ts)) |
| `upsertAll(rows, args)` | `insertAll` that resolves a collision — `on conflict (…) do update set …`, or `do nothing`. Resolves with the rows this call **wrote**, so a skipped row is absent. What both drivers must agree on lives in [`bulk-write.ts`](../../packages/entity/src/bulk-write.ts) |
| `delete(id)` | soft-deletes when the entity declares `deletedAt`, hard-deletes when it does not |
| `deleteWhere(filter, options?)` | delete by equality filter plus `options.where` (a chain's predicates, any operator — `.deleteAll()`); resolves with the **number of rows removed** |
| `updateWhere(filter, patch, options?)` | update by the same predicates (`.updateAll(patch)`); resolves with the **number of rows written** |
| `updateMany(rows)` | optional; a different patch per id, one `update … from (select …)` per bind-count chunk ([`pg-update-many-sql.ts`](../../packages/entity/src/pg-update-many-sql.ts)). Absent on a hand-written `Repo`, the typed handle sends one `updateWhere` per row |
| `count(args)` | the same plan as `findMany`, without the page |
| `countBy(column, args)` | the grouped count — one entry per distinct value of `column`, over exactly the rows `count(args)` counts, in one `group by` statement where a `count()` per row was N. What both drivers must agree on lives in [`count-by.ts`](../../packages/entity/src/count-by.ts) |
| `aggregateBy(spec, args)` | optional; several measures per group in one `group by`, with an optional time bucket. Past 1000 groups it is refused. A hand-written `Repo` without it answers `X_AGGREGATE_UNSUPPORTED`. What both drivers must agree on lives in [`aggregate-by.ts`](../../packages/entity/src/aggregate-by.ts) |
| `Transactor.run(fn)` | joins the ambient transaction if one exists, opens one otherwise |
| custom | added in the feature's `repo.ts`, returning schema-parsed rows |

One family, three members:

| Path | Trigger | Cost |
|---|---|---|
| Microtask coalescing ([`coalesce.ts`](../../packages/entity/src/coalesce.ts)) | several `findById` calls land in one microtask | one `where id in (…)` — nothing to opt into |
| Sibling JIT preload ([`jit-preload.ts`](../../packages/entity/src/jit-preload.ts)) | the first `findById` whose id is a foreign key on a page this request read | one `where <key> in (…)` for the whole page; every later lookup in the loop is memory — nothing to opt into, and `postgresDriver({ jitPreload: false })` is the one switch that turns it off |
| Eager preload ([`preload.ts`](../../packages/entity/src/preload.ts)) | `.preload('<relation>')` named on the chain | one `where <key> in (…)` per relation, resolved before the caller sees a row |

Reach for `preload()` when the relation is part of what the page *is* — a list rendered with its authors, rows handed to something that will not call back into the repo, or a read a reviewer should see stated rather than inferred from a loop. The other two ask for nothing: a same-microtask fan-out and a sequential `for … of` loop already get them for free. All three read their keys through one file ([`batch-read.ts`](../../packages/entity/src/batch-read.ts)) — one spelling of a key, one 500-id bind cap — so a bound and a key's identity cannot disagree between them. What each may widen is its own: the two implicit paths share a scope key and refuse to widen across a tenant, a soft-delete visibility, a projection or an entity, because they answer a statement the caller already sent; `preload()` sends its own, so it carries the chain's tenant predicate onto it and refuses when it cannot.

That family collapses one *lookup* repeated per row. The other repeated statement is an aggregate — one `count()` per row, the shape `recountLikes` had — and no batch reaches it, because each of those statements asks a different question. `countBy(column)` asks all of them at once:

```ts
// One statement for every post in `ids`, not one `select count(*)` each.
const counts = await db.likes.where({ orgId }).andWhere('postId', 'in', ids).countBy('postId');
for (const id of ids) await db.posts.update(id, { likeCount: counts.get(id) ?? 0 });
```

| Rule | Mechanism |
|---|---|
| Counts the predicate, never the page | the plan `count(args)` builds, so the filters, the tenant predicate and `deleted_at is null` are in the statement Postgres runs and `limit`/`after` bound nothing |
| A value nothing matched is absent, never `0` | what `group by` returns, and the only way a caller can tell "none" from "never asked". The `?? 0` is the caller's |
| NULL is one group, keyed `null` | the memory driver reads the property as `?? null`, so it lands where Postgres puts its NULL rows. `0`, `''` and `false` stay the values they are |
| Ordered biggest group first | ties by the value, `null` last — applied in [`count-by.ts`](../../packages/entity/src/count-by.ts) *after* the rows are in, because a hash aggregate returns groups in whatever order it built them and a `Map` filled row by row returns insertion order, so an `order by` in the statement would let the two drivers disagree about a result they agree on |
| Groupable columns are a closed set | `uuid`, `text`, `char`, `boolean`, `integer`, `bigint`. A `timestamptz` is a `Date`, a `jsonb` is an object, `money` is two columns — a `Map` compares those by identity, so the map could only ever answer `undefined`. `X_INVARIANT_VIOLATED` naming a column of that entity that is groupable |
| The group count is bounded, and the bound is a refusal | `MAX_GROUPS` (1000). The statement asks for one group past it, exactly as a page reads one row past its limit; the extra group is `X_INVARIANT_VIOLATED` spelling `andWhere('<column>', 'in', <values>)`. A truncated map reads exactly like a complete one, and a caller recounting from it writes the wrong number to every row it missed |
| One statement, fixed output names | `select "post_id" as group_value, count(*) as group_count … group by "post_id" limit $n` ([`pg-sql.ts`](../../packages/entity/src/pg-sql.ts)) — aliased so an entity may still declare a column called `count`, and the grouped value is re-parsed by the column that declared it, since `int8` arrives as a string |

`upsertAll` refuses four things before a statement exists, each of them otherwise a `42P10`, a cross-tenant write, a `21000` or a silent surprise:

| Refusal | Why it is not the server's job |
|---|---|
| A conflict target no declared unique constraint matches | Postgres answers `42P10`, which arrives as `X_DB_UNAVAILABLE` and names nothing to edit. The entity already holds `$primaryKey`, `$indexes` and `$invariants`, so the target is checkable at the seam. All three spellings of one constraint count — the key, `unique()`/`indexes:`, and `invariant(name, c.unique([…]))` — or the refusal would ask for a second declaration of a constraint that exists. A partial unique index is not a target on any of them, since `on conflict` would have to repeat its predicate |
| A target omitting the tenant column under `onMatch: 'update'` | `X_TENANCY_UNSCOPED`. `upsertAll` builds no read plan, so nothing else puts an org predicate in the statement: a target that omits the tenant column matches a row stored by another tenant and rewrites it, tenant column included. `'nothing'` stays legal — it writes nothing to a row it does not own |
| A batch repeating one conflict target under `'update'` | `ON CONFLICT DO UPDATE command cannot affect row a second time` (`21000`) on the server, and a silent last-one-wins in memory. The two drivers have to mean one thing |
| An uneven batch under `'update'` | `excluded.<column>` for a row that omitted the column is that column's *default*, not the stored value, so "leave the others alone" is not what runs. `insertAll` and `'nothing'` accept one and render `default` in the missing cell, which is what the same row means on its own |

A collision overwrites every column the batch writes minus three closed sets — the conflict target, which is how the row was found, the primary key, which is where it lives, and the soft-delete stamp, which is whether the row is there at all. A soft-deleted row still occupies its conflict target, so `excluded."deleted_at"` would clear a delete the app made; excluded from the set list rather than refused, since `$parse` fills that `deletedAt: null` in before the plan is built. A null anywhere in the target collides with nothing, in both drivers, because a Postgres unique index is `NULLS DISTINCT`.

The two filtered writes are not conveniences — and a chain's `.updateAll(patch)` / `.deleteAll()` are the same two, the chain's predicates passed as `options.where`. `delete(id)` and `update(id, patch)` both need a single-column primary key — `singleKeyOf` throws `X_INVARIANT_VIOLATED` on a composite one — so on a join table (`likes`, `blocks`, `participants`) they are the only write paths there are. Without them a composite-key row is create-only: `likes` could be liked and never unliked, and `participants.lastReadAt` could never be marked read. They double as the bulk forms of `delete`/`update` in the ordinary case, too — one statement for a loop that would otherwise delete or patch a row at a time, the same role `insertAll`/`upsertAll` play for a per-row insert loop. Four properties make them safe to be the only filtered writes:

| Property | Mechanism |
|---|---|
| Bounded by construction | an empty filter is `X_WRITE_UNFILTERED`, never every row; an empty patch is `X_PATCH_EMPTY`, never a counted no-op. In the filter an `undefined` value is dropped before either count, so `updateWhere({ id }, { lastReadAt })` on a forgotten variable lands on the error rather than on the table; a chain predicate with an `undefined` value is refused outright (`X_WRITE_UNFILTERED`), since the rest of the chain would still bound — and so widen — the write. `limit()`, `after()` and `search()` on a write chain are `X_INVARIANT_VIOLATED` (`assertWritableChain`) |
| Tenancy applies | `writeWherePlan`/`updateWherePlan` ([`write-where.ts`](../../packages/entity/src/write-where.ts); `@ultimat3/entity/adapter` exports them under their shipped names `deletePlan`/`updatePlan`) build the plan a read builds and run `assertScoped`, so the org predicate is in the statement Postgres executes. The empty-filter guard runs **first**: an org predicate bounds the blast radius to one tenant, which is still all of that tenant's rows |
| Soft delete respected | the entity's `deletedAt` column is the same switch `delete(id)` uses. Soft entities delete via `update … set deleted_at = $1 … where deleted_at is null`, so a second delete matches nothing and the original stamp survives; `updateWhere` carries the same `deleted_at is null` clause `update(id, patch)` does, so a deleted row is not silently patched back into shape |
| Stamps are the framework's | `touch()` in `query.ts` is the one place `onUpdateNow()` columns are written, for `update(id, patch)` and `updateWhere` alike. It leaves an empty patch empty, so whether `X_PATCH_EMPTY` fires depends on the call and not on whether the entity happens to declare `updatedAt` |

Rules:

- Routes never touch the DB — build error (`route-touches-db`, [`02-boundaries.md`](./02-boundaries.md)). Routes call actions/queries; only `repo.ts` runs SQL.
- Services compose repos. A service that imports HTTP cannot be reused by a job — build error.
- Cross-feature access goes through the other feature's `service.ts`, never its `repo.ts`.

## Multi-tenancy

Defense in depth, because a single missed `WHERE` is a data breach.

| Layer | Mechanism | Failure |
|---|---|---|
| 1. Context | the org rides on `ctx.actor`, and **no pipeline stage sets a tenant**. This row said `ctx.tenantId` was "set once, at stage 7" until 2026-08-23 and every part of that was false: `Ctx` ([`packages/core/src/context.ts`](../../packages/core/src/context.ts)) has no `tenantId` field, there is no tenant stage, and the refusal is not `X_NO_CONTEXT`. Believing it means believing the request pipeline filters your rows — it does not | `X_TENANCY_UNSCOPED`, raised by [`packages/entity/src/tenancy.ts`](../../packages/entity/src/tenancy.ts) when a tenant-scoped query reaches the driver with no org predicate |
| 2. Repo | `scopedPlan` appends the org predicate to every generated statement; `ORG_COLUMN` is `orgId` and a column literally named that is inferred without `.tenant()` | **nothing static covers hand-written SQL.** `x verify` has no tenancy step — `VERIFY_STEP_NAMES` ([`packages/cli/src/verify-step.ts`](../../packages/cli/src/verify-step.ts)) lists none, and [`tenancy.ts`](../../packages/entity/src/tenancy.ts) says so in its own comment. The tenant is a request-time value, so a compiler could only prove that *some* argument was passed. `assertScoped` is exported and calling it is **voluntary**: a hand-written `db().query(…)` that forgets the org predicate compiles, passes the gate and ships |
| 3. Write guard | insert/update stamps the tenant from context, refuses a mismatching literal (`tenancyRowMismatch`) | `X_TENANCY_ACTOR_MISMATCH` |
| 4. Plan guard | a plan built with no org predicate, or one naming a tenant the actor does not act as | `X_TENANCY_UNSCOPED` / `X_TENANCY_ACTOR_MISMATCH` — one code for the predicate and the row, because it is one mistake in two places |
| 5. Postgres RLS | opt-in, `database: { rowSecurity: true }` in `app.config.ts`. `x db gen` writes the `ultimate_tenant` policy on every tenant table, migrations run as `x_migrator`, and a serving role that bypasses policies is refused at boot ([`row-security-boot.ts`](../../packages/cli/src/row-security-boot.ts)). The setting is per transaction, so no pooled connection carries a tenant to the next request | a row of another tenant is not there: a read, an update or a delete does not find it, and an insert is refused by the server. A statement that names a partition itself finds no row where row security is on for that partition and it has no policy of its own: only a read through the table is judged by the table's. The migration and the `partitions()` job turn it on; a partition an older release made is open until the job's next run, and a role that may read it by name reads every tenant's rows. After an upgrade look before you rely on it, `x doctor` does not: `select c.oid::regclass from pg_class c where c.relispartition and not (c.relrowsecurity and c.relforcerowsecurity) and exists (select from pg_partition_ancestors(c.oid) a join pg_class p on p.oid = a.relid where p.relrowsecurity)` names each open one, and no row is the answer you want. A policy somebody wrote on a partition stays and lets in what it says. One another role owns is closed where the migrator may alter it; else the `partitions()` job fails with `X_DB_ROW_SECURITY_DRIFT` and names it |
| 6. Cache keys | query name + parsed-input fingerprint + tags, never hand-built. `As of 2026-08` the actor is **not** a part, so the tenant must be in the read's input | a `cache:` read scoped by actor rather than by input is a cross-tenant hit ([`../idea/05-caching.md`](../idea/05-caching.md)) |
| 7. Live queries | subject includes the tenant; policy re-checked per delivered row | [`07-realtime-internals.md`](./07-realtime-internals.md) |

## Cursor pagination only

There is no `offset` in the repo API. Not discouraged — absent.

```ts
const page = await ctx.posts.list({
  where: { orgId },
  orderBy: [['createdAt', 'desc'], ['id', 'desc']],   // total order required
  limit: 20,
  after: cursor,                                       // opaque
});
// page.rows, page.nextCursor, page.hasMore — core's `Page`: nextCursor is null exactly when !hasMore
```

Generated SQL — a keyset predicate, index-friendly:

```sql
SELECT * FROM posts
WHERE org_id = $1
  AND (created_at, id) < ($2, $3)      -- decoded from `after`
ORDER BY created_at DESC, id DESC
LIMIT 21;                              -- 21 to detect "has more" without a count
```

### The offset failure case, spelled out

Feed ordered `createdAt DESC`, 20 per page.

| Time | Event | Consequence |
|---|---|---|
| T0 | client reads page 1: `LIMIT 20 OFFSET 0` → posts `#100 … #81` | fine |
| T1 | someone publishes post `#101` | the whole list shifts down by one |
| T2 | client reads page 2: `LIMIT 20 OFFSET 20` → rows 21–40 of the *new* ordering | rows 21–40 are now `#81 … #62` |
| result | `#81` appears **twice** (last of page 1, first of page 2); `#80` is **never returned** | duplicate + skipped row |

Under deletes it inverts: a delete between reads skips a row silently, and the user never learns there was one. Under concurrent writes at feed velocity, offset pagination is not "slightly off" — it is **lossy**, and the loss is invisible to every test that seeds a static fixture.

Keyset pagination is correct under concurrent writes because the cursor names a *position in the ordering*, not a count of rows that existed at some earlier instant. `(created_at, id) < ($2, $3)` returns exactly the rows after that position, whatever happened to the rows before it.

| Also true | Detail |
|---|---|
| Cost | offset scans and discards `OFFSET` rows; page 500 costs 500× page 1. Keyset is an index seek — page 500 costs the same as page 1 |
| Total order required, and **supplied** | a non-total order makes the cursor ambiguous, so `totalOrder` ([`plan.ts`](../../packages/entity/src/plan.ts)) appends the entity's primary key to whatever the caller declared, in the last declared key's direction. The author does not have to write `['id', 'desc']` and nothing refuses them for omitting it — the example above spells it out because that is the order the statement will run in. `@ultimat3/query` does the same for a read primitive. The one thing that IS refused is a nullable primary-key column in that position: `null = null` is unknown, so the tiebreak cannot break a tie |
| Cursor contents | `base64url([scope, id, key])` + a truncated HMAC-SHA256 of that body. A tampered or cross-query cursor is `X_CURSOR_INVALID`, not a silent wrong page — [below](#cursor-contents) |
| Live queries | the same total-order requirement, because the matcher needs a deterministic window ([`07-realtime-internals.md`](./07-realtime-internals.md)) |
| UI need for page numbers | `approximateCount()`, `As of 2026-08-24`. `count()` is an exact `count(*)` over the chain's predicate and MVCC gives it no shortcut, so past a few million rows it is the read that trips a web role's `statement_timeout` — and no index helps. `approximateCount()` is one row out of `pg_class` (`reltuples`, via `to_regclass` so a `search_path` change cannot answer for another schema's table of the same name), constant time whatever the table grows to. **The whole table, never the chain's filters**: a filtered chain is `X_APPROXIMATE_COUNT_FILTERED` rather than an estimate answering a different question than the one asked, and `null` — never `0` — when the table has never been `ANALYZE`d. `page()` still reads `limit + 1`, so "is there a next page" costs no count at all |

### Cursor contents

One codec for the whole framework — `encodeCursor` / `decodeCursor` in `@ultimat3/core`. The repo, the read primitive's `paginate()` and the admin's tables sign and verify the same string, so a cursor cannot mean three things with three trust levels.

```text
base64url(JSON [scope, id, key]) "." hmac-sha256(body, secret)[0:32]
```

| Part | Contents | Buys |
|---|---|---|
| `scope` | the read plus its arguments: entity, filters, sort order | a cursor from another query, another filter or a flipped sort is `X_CURSOR_INVALID`, never a wrong page |
| `key` | the ordering tuple of the last row of the page, in `orderBy` order | the keyset predicate is rebuilt from the cursor — no server-side page state to expire |
| `id` | that row's primary key | the tiebreak that makes the order total. A read that returns rows without one is `X_QUERY_NOT_PAGEABLE`, never a cursor signed over `"undefined"` |
| signature | truncated HMAC-SHA256 over the body, compared in constant time | a client can replay a position it was handed, never invent one |

| Rule | Detail |
|---|---|
| Secret | `ULTIMATE_CURSOR_SECRET`, with a dev default so `x dev` pages unconfigured. `configureCursorSigning(secret)` overrides it in-process; `usesDevCursorSecret()` reports the dev key is still in use, and `x doctor` turns that into `X_CURSOR_SECRET_DEV` when the process is running in production — the shipped key is published, so there it is a forgeable position |
| Rotation | rotating the secret invalidates every open cursor — clients restart from `after: null` |
| Signed, not encrypted | the client already holds the rows the cursor points at. Tamper-evidence, not authorization: policy still runs per page |
| Opaque | never parsed, extended or built by hand on either side of the wire |
| Admin tables | `@ultimat3/admin` catches `X_CURSOR_INVALID` and renders page one — a stale bookmark should not be an error page for an operator |

## Read replicas

`As of 2026-08-24`. Three files in `@ultimat3/db`, and the split between them is the point: one decides *what a statement is*, one decides *what a scope has done*, and one decides *which handle it goes on*.

| File | Decides |
|---|---|
| [`replica-route.ts`](../../packages/db/src/replica-route.ts) | whether a statement is provably a plain read. An **allow-list** — `select` / `table` / `values` / a read-only `with`, minus locking reads, `select … into` and the functions a standby answers instead of refusing. Everything it cannot vouch for, `begin` and `set` included, is the primary's |
| [`replica-scope.ts`](../../packages/db/src/replica-scope.ts) | whether this scope has written. One mutable bit on an async context — the same shape `TxState.live` uses — so a write ten frames and three `await`s below the opener is seen by every later read |
| [`replica-client.ts`](../../packages/db/src/replica-client.ts) | which handle the statement goes on, what happens when the replica refuses, and the counters that make both visible |

**Opt in twice**, and the second one is the safety argument rather than an ergonomic one. `packages/db` cannot see a request boundary: `@ultimat3/http` opens the `Ctx` and nothing tells tier 1 when a request ended, so a write-marker keyed on `Ctx.requestId` would be a map that only grows — and any eviction policy that forgot a request that WROTE serves it a stale row, which is worse than the capacity problem replicas exist to solve. With no scope open nothing routes and the client is byte-identical to a single-pool one, so "nobody opened one" fails to today's behaviour rather than to a wrong answer.

| Guarantee | Mechanism |
|---|---|
| read-your-writes | one write anywhere in the scope pins every later read in it to the primary. A replica is behind by an unbounded amount — streaming lag is not a number this tier can know — so "the row I just inserted" is the one question a standby is guaranteed to answer wrong |
| a transaction is one server | `reserve()` is delegated to the primary, so `BEGIN`, the body and `COMMIT` share one connection there. `runRoot` also marks the scope written unless `readOnly: true`, because it sends through the reserved connection and never through the router |
| a replica outage costs latency, never an answer | a failed statement is re-run on the primary — **exactly-once**, since only plain reads reach that path and a `25006` refusal never executed. Three consecutive failures park the replica for 10 seconds |
| it is observable | `client.stats` — `replica`, `primary`, `fallbacks`, `parked` — plus a `db.replica_fallback` warning per fallback |

`DATABASE_REPLICA_URL` is the pool half, read once by `defaultClient()`. It **must** name a read-only standby: the server's own `25006` is the safety net under a classifier that cannot be complete, and against a writable node a misroute becomes a write on the wrong server, silently.

**Nothing opens the scope yet.** `withReplicaReads` ships first; wrapping a request in it is the app's line, so no production traffic is routed until that lands.

## Serializable retry

`withTransaction(fn, options)` re-runs `fn` **only** after a `40001` (serialization failure) or a
`40P01` (deadlock), and only when the caller asked for it. `retry` is extra attempts after the
first, default `0`.

| Rule | Detail |
|---|---|
| Opt in wherever `isolation: 'serializable'` is set | under SERIALIZABLE a serialization failure is normal traffic, not an exception. Until the option existed, a team choosing it for ledger correctness saw those surface to the user as "cannot reach the database" with no way to write their own retry — nothing distinguished a `40001` from a dead socket |
| `fn` re-runs **from the top and must be idempotent** | the same contract `job.handle` has. `onRollback` undos fire before each retry, in reverse registration order |
| Every other failure is raised on the first attempt | a constraint, a timeout, a dead socket or a throw from `fn` is a failure re-running cannot change, and retrying would turn one error into `retry + 1` of them |
| `retry: 0` raises the driver's own `X_DB_SERIALIZATION_FAILURE` | its `fix:` is `withTransaction(fn, { retry: 8 })` — the instruction the caller needs. Wrapping it would answer "raise your budget" to someone who has no budget |
| A budget that is not a whole number `>= 0` is refused at the call | `attempts = retry + 1` turned a `NaN` — what `Number(process.env.DB_RETRY)` answers for an unset variable — into a loop whose body never ran, so `fn` was called **zero** times and the caller got "lost its race on all 0 attempts" for a transaction that was never begun |
| `retry` inside another `withTransaction` is refused | a nested scope is a `SAVEPOINT`, and measured against Postgres 17 a `40001` aborts the **whole** transaction: the `ROLLBACK TO SAVEPOINT` that would start attempt two answers `25P01`. The retry has to own the `BEGIN` |

**Each re-run waits first, as of 2026-08-23.** Exponential from 10 ms, capped at 500 ms, **full**
jitter, between attempts only — never after the last one, because there is nothing behind it to
give the contention room for. **The default is unchanged: `retry` absent or `0` waits nothing.**
Re-running instantly is what this loop did until then, and it is the deadlock reproduced rather
than resolved: both losers wake in the same microsecond, take the same locks in the same order, and
one of them loses again — so a budget of 8 was spent inside a single round trip's worth of wall
clock.

The constants are `TRANSACTION_RETRY_BACKOFF` in
[`packages/db/src/transaction-backoff.ts`](../../packages/db/src/transaction-backoff.ts) and the
curve is `@ultimat3/core`'s ([`20-flight-control.md`](./20-flight-control.md)). `base: 10` because
the winner is already committing and one round trip to a Postgres on the same network is under
2 ms — a provider-outage base would put a `retry: 8` budget seconds past the deadline of the request
it is serving. `max: 500` because this loop holds a connection on a request's critical path; a
minute-long ceiling belongs to a queue, where nobody is waiting on the other end. `sleep` and
`random` are injectable and production passes neither.

## How a transaction ends

`As of 2026-10-02`. Source: [`transaction.ts`](../../packages/db/src/transaction.ts),
[`commit-tag.ts`](../../packages/db/src/commit-tag.ts),
[`sibling-turn.ts`](../../packages/db/src/sibling-turn.ts),
[`transaction-errors.ts`](../../packages/db/src/transaction-errors.ts).

Rule: `withTransaction` resolves only when the server answered `COMMIT` with `COMMIT`. Postgres
aborts the whole transaction on any statement error and answers the next `COMMIT` with the tag
`ROLLBACK` and **no error** — so a body that caught a failed statement used to resolve, fire
`onCommit`, and store nothing.

| Situation | Outcome | Hooks |
|---|---|---|
| body returns, nothing failed | `COMMIT`; resolves | `onCommit`, registration order |
| body throws | `ROLLBACK`; the body's error | `onRollback`, reverse order |
| body **catches** a failed statement and returns | `X_DB_TRANSACTION_ABORTED`, cause = the first failing statement; `COMMIT` is never sent, `ROLLBACK` is | `onRollback` |
| `COMMIT` answered `ROLLBACK` (an abort the scope did not see) | `X_DB_TRANSACTION_ABORTED` | `onRollback` |
| `COMMIT` rejects with a SQLSTATE — a deferred constraint, `40001` | the server's error; rolled back | `onRollback` |
| `COMMIT` rejects with **no** SQLSTATE — the socket went first | `X_DB_COMMIT_UNKNOWN`; durable or not, unknowable here; never retried | **neither** — an undo would revert a write the database may have kept, an effect would announce rows it may not have |

**Two detectors, one code.**

| Detector | Where | Sees |
|---|---|---|
| the abort flag | `DbTx.query`/`one`/`execute` and the scope's own `SAVEPOINT`/`RELEASE` | a rejection **carrying a SQLSTATE** — the server refusing a statement it read. Set once, with that error as the cause |
| the COMMIT tag | both statement funnels (`sendOn`, PGlite's `send`) | any `COMMIT`/`END` whose command tag is `ROLLBACK` — every COMMIT in the process, a hand-written one on a reserved connection included |

- A rejection with no SQLSTATE does **not** set the flag: a refusal raised before the send
  (`X_INVARIANT` for an Invalid Date) left the transaction untouched.
- The flag is cleared by exactly one thing: a `ROLLBACK TO SAVEPOINT` the server accepted.
- The tag check is not redundant. On PGlite a statement sent on the *client* inside its own live
  transaction joins the session without passing the scope's handle; only the tag reports its abort.
- The first failure is rendered into `cause` and **not** chained as `sourceError`: `sqlState()`
  unwraps that chain, and "was this a unique violation" must not be answered yes by an error that
  means the whole unit of work is gone.

### Nested scopes

A nested `withTransaction` is a `SAVEPOINT`.

| Situation | Outcome |
|---|---|
| nested body throws | `ROLLBACK TO SAVEPOINT`; the body's error; the outer scope continues. **This is the way to make one statement fallible** |
| nested body catches a failed statement and returns | the nested call rejects `X_DB_TRANSACTION_ABORTED`; its savepoint is rolled back, the flag clears, the outer scope continues |
| nested scope opened on an already-aborted transaction | `X_DB_TRANSACTION_ABORTED` naming the first failure; no `SAVEPOINT` is sent |
| `ROLLBACK TO SAVEPOINT` fails | the nested call still rejects with the body's error; the root is marked aborted, so its `COMMIT` is refused — committing would store work the scope reported rolled back |
| `isolation`, `readOnly: true`, `deferrable: true`, or a `client` other than the root's `tx.origin` | `X_INVARIANT`, before any statement — the outermost `BEGIN` fixed them, and a savepoint lives on the root's connection. `retry` is refused the same way |
| another tenant than the root's | runs, and does not do what it says with row security on: the outermost `BEGIN` told Postgres whose rows it may touch. Said once per place, `db.transaction.tenant_changed` with `X_DB_TENANT_CHANGED`: at `error` with row security on, at `warn` without. 34.0.0 refuses it. Postgres is not told the new tenant instead: a statement of the outer scope that runs beside it on the same connection would be judged by it, and read another tenant's rows |
| two sibling scopes under one parent (`Promise.all`) | run **one after the other**, per parent. Savepoints are a stack: interleaved, `RELEASE x_sp_1` destroyed `x_sp_2` |
| a sibling waits longer than `siblingWaitMs` (default 30 s, `0` = no deadline) | `X_DB_SIBLING_SCOPE_TIMEOUT` naming the parent and the savepoint holding the turn. The waiter never opened; its place in the queue is handed on |

The deadline exists for one shape: a body that awaits a sibling started **after** it waits for
itself. Nothing else bounded that wait — `statement_timeout` covers a statement in flight, and a
scope waiting for its turn has sent none — so it was a permanent hang. The cycle cannot be detected
(whether a body is awaiting a given promise is not observable); a bound can be kept.

## Transactional outbox

`<job>.enqueue` writes the job row **in the same transaction as the business write**.

```ts
async handle({ input, ctx }) {
  const post = await ctx.posts.publish(input.postId);              // INSERT/UPDATE
  if (input.notify) await notifySubscribers.enqueue({ postId: post.id, orgId: input.orgId });  // same tx
  return post;
}
```

How `enqueue` finds the transaction: the pipeline's `handler` stage opens the transaction and puts the handle in the ALS store. The job handle's `enqueue` resolves the ambient jobs facade — what `ctx.jobs` names — and that facade reads it. There is no `tx` parameter to pass, therefore none to forget.

```
stage 13 handler
  BEGIN
    repo write            → uses ctx.tx
    jobs.enqueue          → INSERT INTO x_jobs (...) using ctx.tx
    cache.invalidate(tag) → INSERT INTO x_outbox (kind='cache', ...) using ctx.tx
  COMMIT                                  ← the commit *is* the enqueue
stage 14 post-commit
  notify the worker pool (LISTEN/NOTIFY), release outbox rows to the relay
```

| Bug class removed | Without an outbox |
|---|---|
| Ghost job | enqueue succeeded, transaction rolled back → worker processes a post that does not exist |
| Lost job | transaction committed, broker publish failed → the email is never sent and nothing logs |
| Double side effect | handler retry re-enqueues → two welcome emails |
| Ordering inversion | worker reads the row before the writer's commit is visible → "not found", then a retry storm |

`redis` and `nats` drivers are not exempt: the outbox table stays the transactional record and a relay moves committed rows onto the broker. Atomicity is not negotiable ([`08-jobs-internals.md`](./08-jobs-internals.md)).

## Migrations that cannot lie

| Rule | Enforcement |
|---|---|
| Schema is the source; migrations are the ledger | `x db gen "<name>"` diffs schema vs. applied migrations and writes SQL |
| One writer, `As of 2026-08` | `x db gen` alone writes `packages/db/migrations`. `x new` scaffolds none, so a new app's first command is `x db gen "initial"` and until it runs the `drift` step is red naming it — once the app declares an entity. **Zero declared against zero recorded is agreement**, so a scaffold with no `entity()` is green and goes red on the first one |
| A foreign key is its own statement | `alter table … add constraint`, emitted after every table statement (and reversed first in `down`), never a `references` clause inside `create table` — entity registration order is the app's import order and says nothing about which table a key points at. No topological sort and no cycle error: separate constraints need no order |
| `onDelete` is declared and reaches no SQL | `references(() => orgs.id, { onDelete: 'cascade' })` above is carried nowhere below the declaration: `describeEntity` renders a reference as `"<entity>.<column>"`, so every generated key records `onDelete: null` and drift does not compare the rule. Add the clause to the generated `add constraint` by hand, before applying it ([`wiki/Known-Gaps.md`](../../wiki/Known-Gaps.md)) |
| Applied set is recorded in-DB | `x_migrations` table: name, checksum, applied_at, build id |
| Editing an applied migration | checksum mismatch → `X_MIGRATION_CONFLICT`, `fix: x db gen "<followup>"` |
| Drift in the source | `X_DB_DRIFT` from `checkSourceDrift`, naming the schema and migration hashes that moved — `x verify`, no database needed |
| Drift in the database | `X_DB_DRIFT` from `checkDrift`, naming the table, column or index the live catalog disagrees on — `x db migrate` and `ROLE=migrate` |
| Irreversible migrations | `x db gen` refuses to **generate** a drop whose `down` cannot restore the rows: `X_MIGRATION_IRREVERSIBLE`, whose `fix:` is the same command plus `--allow-destructive` |
| Concurrent versions | `ROLE=migrate` takes the advisory lock by a bounded `pg_try_advisory_lock` poll — 500ms apart, 60s budget — so a second version in flight waits, then applies. A lock still held at the budget is `X_MIGRATE_CONCURRENT` and a non-zero exit |
| The schema is committed as SQL, `As of 2026-10` | `packages/db/schema/` — one file per object, the framework's `x_` tables under `framework/` — written by `x db gen` and `x db migrate` from a scratch replay of the migrations, never by hand. `x verify`'s `drift` step replays again, compares bytes, and loads the dump back: `X_SCHEMA_DUMP_DRIFT`, `fix: x db gen`. Layout and limits: [Migrations and backfills → The schema dump](../../wiki/Migrations-And-Backfills.md#the-schema-dump) |
| An object no migration creates | `x db migrate` reports a trigger, function, view, type or sequence the dev database holds and a replay does not produce: `X_DB_DRIFT`, kind `unexpected-object` |
| Destructive statements | a committed `up` that drops, truncates or retypes must carry the `-- destructive: true` line, or `x verify`'s `drift` step refuses to **ship** it: `X_MIGRATION_DESTRUCTIVE`, one finding per file. `@ultimat3/db`'s `destructive.ts` owns the classifier both the generator and the gate read, so they cannot disagree about one file |

```
X_DB_DRIFT: schema differs from migrations
  cause: table "posts" has column "publish_at" not present in any migration
  fix:   x db gen "add publish_at"
```

Drift detection compares three things — the declared entities, the migration ledger, and the live catalog — so it catches both "you edited an entity and forgot to generate" and "someone ran DDL by hand". Two checks, because one cannot be both: `x verify`'s `drift` step hashes the entity source against what `x db gen` recorded and opens no database, which is what lets the gate run in CI; `x db migrate` diffs the live catalog against `x_migrations` on the connection it just migrated over, which is the only place hand-run DDL is visible. Framework tables (the `x_` namespace) are declared by no migration and are never drift.

## Template-DB parallel testing

```
bun test --workers 8
  once:        migrate + seed → myapp_test_tpl
  per worker:  CREATE DATABASE myapp_test_N TEMPLATE myapp_test_tpl   (~100-400ms)
  per file:    truncate the tables that file touched
  teardown:    drop on exit
```

Real Postgres, truly parallel. Rejected alternatives and why, plus worker→DB assignment mechanics: [`14-testing-internals.md`](./14-testing-internals.md).

The short version of why not transaction-rollback isolation: the outbox commits, `LISTEN/NOTIFY` commits, logical replication reads committed data. A test wrapped in a rollback tests a code path production never runs.

## Codes

| Code | Meaning | Fix |
|---|---|---|
| `X_DB_DRIFT` | schema ≠ migrations ≠ catalog | `x db gen "<name>"` |
| `X_MIGRATION_CONFLICT` | the ledger disagrees with this build — an applied migration's checksum changed | `x db gen "<followup>"` |
| `X_MIGRATION_IRREVERSIBLE` | generating this plan would drop rows the `down` cannot restore | `x db gen "<name>" --allow-destructive` |
| `X_MIGRATION_DESTRUCTIVE` | a committed `up` destroys data and does not say so | add `-- destructive: true` to the migration file |
| `X_DB_SERIALIZATION_FAILURE` | the transaction lost its serialization race, and either nobody asked for a retry or the budget ran out | `raise the retry budget — withTransaction(fn, { retry: 8 })` — or cut the contention: narrow what the transaction reads, or drop to `isolation: 'repeatable read'` |
| `X_DB_TRANSACTION_ABORTED` | a statement failed inside a transaction and its error was caught, so the server rolled the unit of work back — or a `COMMIT` was answered `ROLLBACK` | `await withTransaction(() => fallible()).catch(fallback)` — a nested scope is a savepoint — or rethrow |
| `X_DB_COMMIT_UNKNOWN` | the connection failed while `COMMIT` was in flight; durable or rolled back, unknowable here | `psql "$DATABASE_URL"` — a session: select a row the transaction wrote, and re-run only when it is absent |
| `X_DB_SIBLING_SCOPE_TIMEOUT` | a nested scope waited past `siblingWaitMs` for a sibling that never finished | `await withTransaction(first); await withTransaction(second)` — one after the other |
| `X_DB_TENANT_CHANGED` | a nested scope was opened for another tenant than the outermost one. Logged in 33.x, thrown from 34.0.0 | `await withTransaction(audit); await withTransaction(tenantWork)` — each opened under its own actor |
| `X_MIGRATE_CONCURRENT` | another migrator holds the advisory lock | `psql "$DATABASE_URL" -c "select pid, state from pg_stat_activity join pg_locks using (pid) where locktype = 'advisory'"` — terminate the wedged backend, then `x db migrate` |
| `X_TENANCY_ACTOR_MISMATCH` | a predicate, row or patch named a tenant other than the actor's | drop the `orgId` argument, or `crossTenant('<why>', fn)` |
| `X_TENANCY_UNSCOPED` | a tenant-scoped plan has no org predicate | `scopedPlan('<entity>', tenantColumn, '<op>', plan)` |
| `X_CURSOR_INVALID` | signature mismatch, or a cursor from another query, filter or sort order | restart pagination from `after: null` |
| `X_INVARIANT_VIOLATED` | a write broke a declared invariant; `data.invariant` names it | fix the value, or relax the invariant |
| `X_MATCHER_UNSUPPORTED` | a `live:` query the matcher cannot patch incrementally — no total order, or an operator outside `= != in > >= < <=` | set `live: false` and poll, or reshape to equality filters + `orderBy` + `limit` |
| `X_WRITE_UNFILTERED` | `where({}).deleteAll()` / `where({}).updateAll(patch)` — no filter, so every row | name the columns that bound it; a whole-table write is a migration, `x db gen "<name>"` |
| `X_PATCH_EMPTY` | `where(filter).updateAll({})` — nothing to write | name the columns to write |
