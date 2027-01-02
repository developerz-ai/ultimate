# Entities and migrations

An `entity` is a table + its domain type + its invariants. The single source of the DB schema, the TS type, and the parse boundary.

| Aspect | Rule |
|---|---|
| Projects to | SQL DDL, domain type (`typeof posts.$row`), migration, repo type, admin screen, seed factory |
| Owns | column types, defaults, invariants, tenant column |
| Never | business logic, I/O, HTTP awareness, policy decisions |

One `entity()` call per table: in the feature's own `entity.ts`, where `x g entity` writes it, or in `packages/db/src/schema/<name>.ts` for tables several features share, as the reference app does. Migrations sit beside the entities in `packages/db/migrations/` as plain SQL. Neither holds **any business logic**. Reads and writes go through `@ultimat3/entity`'s own `postgresDriver()`, which compiles a query plan to parameterised SQL — no ORM in the request path ([`pg-driver.ts`](https://github.com/developerz-ai/ultimate/blob/main/packages/entity/src/pg-driver.ts)).

## Six projections

| Projection | Where it lands | Consumed by |
|---|---|---|
| SQL DDL | the generated migration — columns, CHECKs, indexes | Postgres |
| Domain type | `export type Post = typeof posts.$row` | actions, queries, Solid component props |
| Migration | `packages/db/migrations/*.sql` | `x db migrate`, `ROLE=migrate` |
| Repo type | the feature's `repo.ts` signature | `ctx.<service>` inside `handle` |
| Admin screen | `apps/admin/` | operators, and the admin app's MCP surface |
| Test factory | `defineFactory(posts, { defaults })` from `@ultimat3/testing` | all six test types |

One inferred chain, no hand-typed link:

```text
entity('posts', { columns })  →  typeof posts.$row + invariants  →  action input/output  →  typed client + MCP tool  →  component props
```

Rename a column and the entity type changes, the action's output stops matching, and the component prop errors — all at typecheck, before a test runs. The values stay: [Renaming a column](Migrations-And-Backfills#renaming-a-column).

## Shape

`As of 2026-08`:

```ts
import { entity, enumerated, integer, invariant, text, timestamp, uuid } from '@ultimat3/entity';

const POST_STATUSES = ['draft', 'published'] as const;
const TITLE_MAX = 120;

const orgs = entity('orgs', { columns: { id: uuid().primaryKey() } });

export const posts = entity('posts', {
  columns: {
    id: uuid().primaryKey(),
    orgId: uuid().references(() => orgs.id, { onDelete: 'cascade' }).tenant(),
    title: text({ max: TITLE_MAX }),
    body: text(),
    status: enumerated(POST_STATUSES).default('draft'),
    likeCount: integer().default(0),
    publishedAt: timestamp().nullable(),
    createdAt: timestamp().defaultNow(),
    updatedAt: timestamp().defaultNow().onUpdateNow(),
  },
  tenant: 'orgId',   // said out loud; inferred from `.tenant()` or an `orgId` column if omitted
  invariants: (c) => [
    invariant('post_title_present', c.title.trimmed().minLength(1)),
    invariant('post_like_count_non_negative', c.likeCount.atLeast(0)),
  ],
  indexes: [{ on: ['orgId', 'publishedAt'], order: 'desc' }],
});

export type Post = typeof posts.$row;
```

The entity name is the first argument. Everything else is the init object:

| Field | Meaning |
|---|---|
| `columns` | types + defaults + FKs. Money is `bigint` minor units + `char(3)` currency, never a float; timestamps are `timestamptz`, stored UTC |
| `table` | the physical table, when it is not the entity's own name. For a schema this framework did not generate — see [Adopting an existing database](#adopting-an-existing-database) |
| `tenant` | the tenant column. Omitted, it is inferred from `.tenant()` or a column named `orgId` — silence never means unscoped |
| `shared` | `'<why its rows belong to no tenant>'` — for an entity with no tenant column whose references reach one that has a tenant (a price list every org's subscriptions point at). Without it the `exercise` step reports `X_ENTITY_TENANT_UNDECLARED`; blank is refused at `entity()` with the same code, and beside a tenant column it is `X_INVARIANT_VIOLATED`. See [Policies and authz](Policies-And-Authz#the-static-tenant-check) |
| `global` | `'<why every tenant reads the same rows>'` — for an entity with no tenant column that references none (a plan catalog), `As of 2026-11-14`. A query reading only global entities is the tenant proof's `global` verdict, not `unproven`; projected on `$describe().global`. Blank is `X_ENTITY_TENANT_UNDECLARED`; beside a tenant column, or beside `shared`, `X_INVARIANT_VIOLATED`. See [Policies and authz](Policies-And-Authz#the-dynamic-tenant-proof) |
| `scan` | `'<why it stays small>'` — a bounded table (`'a closed catalog of 8 rows'`) the `exercise` step's plan sweep may see read whole. Without it a sequential scan of it is `X_QUERY_UNINDEXED`; blank is `X_INVARIANT_VIOLATED`. See [Testing](Testing#the-plan-and-scale-sweeps) |
| `invariants` | `(c) => [invariant(name, expr), …]` — named predicates enforced on write, projected to a CHECK or UNIQUE constraint where expressible. `c` is typed from `columns`, so a typo is a compile error |
| `indexes` | composite and partial indexes; a single unique column says `.unique()` instead, and `.references()` and `.tenant()` bring their own. On a table that already exists `x db gen` builds it with `create index concurrently` by default (`As of 2026-11`), in a migration of its own, outside a transaction; `concurrently: false` is the plain build, marked `-- lock-heavy: true` ([Indexes built concurrently](Migrations-And-Backfills#indexes-built-concurrently--expand--contract)). Key parts — `expression`, `orders`, `include`, `operatorClass` — under [Index key parts](#index-key-parts) |
| `version` | the optimistic-lock column, `As of 2026-11`: `update(id)` must carry it and fails `X_ENTITY_STALE` (409) when it moved. See [An optimistic lock](#an-optimistic-lock--version) |
| `primaryKey` | composite keys only — a single key is `.primaryKey()` on the column |
| `tags` | extra cache tags this entity participates in, beyond its own `entity:<name>` |
| `view` · `readOnly` | a relation Postgres derives, a table the app never writes: [Views](#views), [Read-only tables](#read-only-tables) |
| `retain` · `history` | [Lifecycle](#lifecycle-retention-history-counters) |
| `appendOnly` | `true`: rows are written once and never changed or removed, refused by the repository and by a trigger `x db gen` writes (`X_ENTITY_APPEND_ONLY`) |
| `partitionBy` | `{ column, interval, ahead?, retain? }`: range partitions on a date in the primary key. Never beside `retain` |
| `retired` | physical columns the previous release still reads: the first half of a two-release column drop, below |
| `persist` | `true` keeps this entity's records on the browser's disk: [Realtime](Realtime) |
| `search` | `{ column?, language? }`, when the search column is not `search_tsv` or the language not `'english'`. Which columns are searched is `.searchable()` on the columns |

Presence of a `deletedAt` column is what makes an entity soft-deletable — not a flag.

### Index key parts

Four optional fields beside `on`, `As of 2026-11`. Each absent by default, so no existing index
name, schema hash or migration moves. A bad combination is `X_INVARIANT_VIOLATED` at `entity()`
(`declared-index-keys.ts`), never a server syntax error inside `ROLE=migrate`.

```ts
import { entity, text, timestamp, uuid } from '@ultimat3/entity';

export const users = entity('users', {
  columns: {
    id: uuid().primaryKey(),
    orgId: uuid().tenant(),
    email: text(),
    status: text(),
    title: text(),
    createdAt: timestamp().defaultNow(),
  },
  indexes: [
    { on: ['email'], unique: true, expression: 'lower(email)' }, // unique(lower(email))
    { on: ['orgId', 'createdAt'], orders: ['asc', 'desc'] },
    { on: ['orgId', 'status'], include: ['title'] }, // an index-only scan reads title
    { on: ['title'], using: 'gin', operatorClass: 'gin_trgm_ops' }, // what text `contains` needs
  ],
});
```

| Field | Rule |
|---|---|
| `expression` | the ONE key is this SQL, over **physical** column names; `on` names the columns it reads (the name and the covering rule read those). A unique expression index is no `upsertAll` conflict target (Postgres `42P10`), and no key for a concurrent `refreshView` (`X_JOB_REFRESH_VIEW_INVALID`) |
| `orders` | one direction per key, `null` writes none. btree only; never beside `order` |
| `include` | `INCLUDE` payload columns, the entity's own properties. btree only, never empty |
| `operatorClass` | `'gin_trgm_ops'` on every key; needs `using: 'gin'`. `x db gen` writes `create extension if not exists pg_trgm` in the migration that first builds one |

A column's own non-unique index (`.references()`, `.tenant()`; there is no `.index()`: write one in `indexes:`) that the primary key, another total
btree index or a unique invariant already leads with is **not emitted**: every write would pay for
it twice. Since 32.0.0 it is left out of `$describe()`, so an existing app's next `x db gen` drops
the one its table still holds (`drop index concurrently`). One the author also wrote in `indexes:`
is theirs and kept. `RegistryEntry.coveredIndexes` (`CoveredIndex`: `name`, `columns`, `coveredBy`)
names each, and which index serves instead — what `x doctor` lists from the newest snapshot. Generating a drop can remove it from this listing before the migration runs.

### Substring search is `contains` on a text column

`andWhere('title', 'contains', term)` on a `text()` or `char()` column is a case-insensitive
substring match, `As of 2026-11`: `"title" ilike $1`, the term bound with `%`, `_` and `\` escaped
— a `%` typed into a search box is a percent sign. On `jsonb` and `arrayOf()` it stays `@>`
containment (`text-contains.ts`). Memory answers the same (both sides lower-cased; Unicode
`toLowerCase`, so only locale-specific folds such as Turkish dotted I can differ). On a
`.collate('C')` column a term with an accented letter is matched under the database's own collation,
`As of 2026-12`: `C` folds ASCII alone, and `MÁLAGA` missed `Málaga`.

Served only by a trigram index: `indexes: [{ on: ['title'], using: 'gin', operatorClass:
'gin_trgm_ops' }]`. Nothing checks it at runtime; the `exercise` step's plan sweep reports a
sequential scan as `X_QUERY_UNINDEXED`, its fix that exact declaration (`trigramDeclaration(col)`,
exported). Ranked full-text search stays [`.search()`](#full-text-search--the-searchindex-port).

### A `json()` column is compared as a value

`eq`, `neq` and `in` take the value itself, `As of 2026-12`: `andWhere('settings', 'eq', { theme:
'dark' })`. Both drivers compare as `jsonb` does: keys in any order, numbers by amount, a list in
its own order. A bare `null` in these filters is the test for SQL NULL; the JSON `null` a NOT NULL
column can store is `andWhere('settings', 'contained-by', null)`, and every row but those
`andWhere('settings', 'neq', { toJSON: () => null })`. `contains` is the operator for "holds at
least this".
`JSON.stringify(value)`, the one operand Postgres answered before, still finds the value it spells
and is logged once per column (`entity.json.text_operand`), not once per call; from 34.0.0 a string
is only a string.

The value is read once per call, before the first statement. A key that is `undefined` is left out and
logged (`entity.json.unset_key`), and the call answers for what is left. An `updateAll` or `deleteAll`
by `contains` or `neq` is `X_WRITE_UNFILTERED` where an object lost every key it had, at whatever
depth. `{ account: { id: undefined } }` is `{ account: {} }` then: `contains` would reach every row
whose `account` is an object, and `neq` every row but those whose whole value is `{ account: {} }`:
one with another key beside it is reached. An empty object you wrote yourself is meant, and answered.

### `or`, a related row, and no related row

`andWhereNode(node)` adds one predicate tree to a chain, in the one statement:

| Node | Rows |
|---|---|
| `{ column, op, value }` | what `andWhere(column, op, value)` answers |
| `{ or: [...] }` · `{ and: [...] }` | any member holds · every member holds |
| `{ via: { column, entity, target }, where: [...] }` | a row of `entity` matching `where` has this row's `column` as its `target` |
| `{ none: { column, entity, target }, where: [...] }` | no such row exists, `As of 2026-12`: invoices never paid, people who never signed in |

```ts
import { database, entity, enumerated, uuid } from '@ultimat3/entity';

const invoices = entity('invoices', {
  columns: { id: uuid().primaryKey(), orgId: uuid().tenant() },
});
const payments = entity('payments', {
  columns: {
    id: uuid().primaryKey(),
    orgId: uuid().tenant(),
    invoiceId: uuid().references(() => invoices.id),
    status: enumerated(['ok', 'refused']),
  },
});
const db = database({ invoices, payments });

export const unpaid = (orgId: string) =>
  db.invoices
    .where({ orgId })
    .andWhereNode({
      none: { column: 'id', entity: 'payments', target: 'invoiceId' },
      where: [
        { column: 'orgId', op: 'eq', value: orgId },
        { column: 'status', op: 'eq', value: 'ok' },
      ],
    })
    .orderBy('id')
    .limit(100)
    .page();
```

| | |
|---|---|
| Tenancy | the related entity is read under its own tenant and soft delete, as a read of it would be: a deleted payment is no payment, and neither is another tenant's. In a request the actor's tenant applies by itself; a job, a script or a seed names it in the hop's `where` too, as above, or the read is `X_TENANCY_UNSCOPED` |
| NULL | a row whose own `column` is NULL has no related row, so `none` answers it and `via` does not. A NULL `target` matches nothing under either; `not in` would answer no row at all |
| `undefined` in a `none`'s `where`, or in a list there | `X_ENTITY_PREDICATE_NODE_INVALID`, in a read too: no row matches it, so every row would be answered |
| the two columns of a `none` | of one kind, an `integer()` and a `bigint()` being one: else `X_ENTITY_PREDICATE_NODE_INVALID`. Postgres compares no text with a uuid, so no row would ever be found |
| the related entity, in memory | named in a `database({ … })` over the same driver, as `payments` is above. A `none` into one that is not is `X_ENTITY_PREDICATE_NODE_INVALID`: the driver holds no rows of it, so every row would have none |
| an empty list in a `none`'s `where` | answers every row: a block list with nobody on it blocks nobody |
| `updateAll()` / `deleteAll()` | take an `or`, an `and` and a `via`, and reach exactly the rows the read would. A `none`, anywhere in the tree, is `X_WRITE_UNFILTERED`: one that finds nobody, by a typo or a tenant that is not yours, spares nobody, and the write would reach every row the rest matches. Read the rows with it, look at them, then write by key: `.where({ id }).deleteAll()` |
| Index | the `target` column's, which a `.references()` key has. Postgres plans `none` as an anti-join (`not exists`) |
| Drivers | Postgres and memory. A `defineDriver` store takes `or` and `via` by capability, and answers `none` with `X_DRIVER_UNSUPPORTED` |

### Which invariants reach the database

"Where expressible" is a rule, not a hedge. An invariant reports a `sql:` string or `sql: null`, and
`$describe()` tells you which — a rule the database does not know is a rule a bulk `UPDATE` from a
migration or a psql session can violate.

| Written as | Reaches SQL | Note |
|---|---|---|
| `c.title.trimmed().minLength(1)` · `c.likeCount.atLeast(0)` · `c.email.contains('@')` · `c.a.eq(c.b)` · `c.endsAt.atLeast(c.startsAt)` · `c.flag.isTrue()` · `c.publishedAt.isNull()` / `.isNotNull()` | yes | `CHECK`. `trimmed()` strips leading and trailing **spaces** only, as one-argument `btrim` does — a tab is a character on both sides. `atLeast` / `eq(<number>)` compare the number the column holds, so a `bigint()` or `decimal()` row (a decimal string) is judged by its digits. `atLeast` takes another column of the row too (`As of 2026-12`): two numbers, two `timestamp()` or two `date()`, a mixed pair or text refused at `entity()`. An end at its start passes |
| `iff(c.status.eq('published'), c.publishedAt.isNotNull())` | yes | `(a) = (b)` — a rule that holds *exactly when* another does |
| `allOf(c.a.isNull(), c.b.isNull())` · `anyOf(c.a.isNull(), c.b.isNull())` | yes | `(a) and (b)` / `(a) or (b)`, two or more operands, three-valued as SQL's (`As of 2026-11`): "both unset", "at most one set". Two invariants are already a conjunction; `allOf` is for where ONE predicate must say it — an index `where: (c) => allOf(…)`, or inside `anyOf`/`iff`. One app-only operand makes the whole rule `sql: null`; a `unique` operand, or fewer than two, is `X_INVARIANT_VIOLATED`. `not` stays absent: `isNull`/`isNotNull` are the negations a CHECK needs |
| `c.unique(['orgId', 'userId'])` | yes | `UNIQUE`, not a CHECK — a single row cannot see a duplicate |
| `c.slug.matches(SLUG_PATTERN)` — a **`RegExp`** | yes | `slug ~ '…'` |
| `c.slug.matches(isValidSlug)` — a **function** | **no** | `sql: null` |
| `c.satisfies(fn, ['status', 'publishedAt'])` | **no** | `sql: null`, by construction — a JS function over several columns |

**A patch is refused as the row would be.** `insert` judges the whole row before its statement; an
`update` or `updateAll` patch only becomes a row on the server, so there the CHECK judges first,
and its `23514` on a rule this entity declares answers `X_INVARIANT_VIOLATED` naming that rule (a
422), the same as `insert`. A CHECK no invariant declares stays `X_DB_STATEMENT_FAILED`. As of
2026-11; before it a refused patch was a 500.

**A rule over a nullable column passes `NULL`, in the app as in the CHECK.** Every operator but
`isNull()`/`isNotNull()` answers SQL's *unknown* for a NULL operand, in TypeScript too, and a rule
holds unless its FINAL verdict is false. That is per comparison: a composite decides by its own
three-valued logic, so `allOf(c.a.eq(1), c.b.eq(1))` refuses `a = NULL, b = 2` (false beats
unknown) while `anyOf(c.a.eq(1), c.b.eq(1))` passes it (no operand true, one unknown) — in both
halves. So `c.slug.matches(SLUG_PATTERN)` on a `.nullable()` slug accepts a
NULL in `$assert`, the memory driver and Postgres alike (`invariant-null.test.ts`, every operator on
PGlite). To refuse NULL, declare the column NOT NULL or add `.isNotNull()`. As of 31.3; before it
the app refused the NULL its CHECK stored.

**`iff` renders `=`, not `IS NOT DISTINCT FROM`, and that is not an oversight.** `=` between two
booleans where either is NULL yields NULL, which a CHECK **passes** and the app now passes too. The
total form would make Postgres **refuse a row TypeScript accepted**, which reaches the caller as a
raw `23514` instead of `X_INVARIANT_VIOLATED`. Where both operands are total — a non-nullable
column, an `IS NOT NULL` — the two spellings are the same predicate, measured.

Pass the pattern, not a function wrapping it. `matches(isValidSlug)` and `matches(SLUG_PATTERN)`
read almost identically and only one of them reaches a constraint.

**Nothing is translated.** `pattern.source` is the string `.test()` runs *and* the string spliced
into the CHECK — one string, two engines, so they cannot drift. That is only safe because the
constructs where the two engines disagree are **refused at declaration**:

| Refused | Because | Write instead |
|---|---|---|
| `\b` | Postgres reads it as BACKSPACE — `'foo' ~ '\bfoo'` is **false** | a predicate; the rule stays app-only |
| `.` | matches `\n` in Postgres, not in JS | `[^\n\r]` |
| `\w` `\W` | locale alphanumeric — `'é' ~ '^\w$'` is **true** | `[A-Za-z0-9_]` |
| `\s` `\S` | `'\u00a0'` is whitespace to JS, not to Postgres | `[ \t\n\r\f\v]` |
| `\A` `\Z` | anchors in Postgres, letters in JS | `^` `$` |
| `\1`–`\9`, `(?<name>…)`, `(?i)`, `[[:alpha:]]`, a non-ASCII range endpoint | backreference, named group, embedded flag, POSIX class, collation-ordered range | a predicate |
| a surrogate escape `\uD800`–`\uDFFF` (any astral character written in a regex literal) | JS matches the pair as one character, Postgres reads two code points no text holds — its CHECK refused every row. `As of 2026-11-19` | a predicate |
| a repetition bound above 255 (`{256}`) | Postgres refuses the migration: invalid repetition count. `As of 2026-11-19` | a smaller bound, or a predicate on `length` |
| a `-` straight after a range or `\d`/`\D` inside a class, not last (`[a-z-9]`, `[\d-z]`) | Postgres refuses an invalid range; JS reads a literal `-`. `As of 2026-11-19` | `-` last in the class: `[a-z9-]` |
| a quantified lookaround (`(?=…)*`, `(?!…){2}`) | JS allows it (Annex B), Postgres refuses the operand. `As of 2026-11-19` | the lookaround unquantified |

The refusal is `X_INVARIANT_VIOLATED` at `entity()` time — before a migration exists — and names the
construct, its index, both readings, and the portable spelling where there is one. The subset is
measured against a live server and re-measured by its own tests, so a future Postgres that closes a
gap turns those tests red rather than leaving a stale exclusion in place.


## The fluent surface

Every projection is a method on the entity — `posts.$view(['id', 'title'])`, never `view(posts, ['id', 'title'])` — and every declared field is lifted onto it under a `$`. An entity has no `.def`.

| Member | Is | Rule |
|---|---|---|
| `posts.title` | a column reference | the columns are the entity's own properties, which is what forces the `$` sigil onto every framework member |
| `$row` | the phantom that carries the row type | `export type Post = typeof posts.$row`. Reading it as a value throws `X_INVARIANT_VIOLATED` — a type was meant |
| `$schema` | the Standard Schema the columns already describe | forms and actions hand input to it; the row shape is never declared a second time |
| `$parse(value)` | the parse boundary | fills declared defaults, then validates every column through the column that owns it. Throws on a bad value |
| `$view(keys)` | the row projection | `const PostView = posts.$view(['id', 'title'])` — what an action names as its `output`. An unknown key is a compile error, and `X_INVARIANT_VIOLATED` at declaration for a JS caller |
| `$assert(row)` | every invariant, run | called by the repo on insert and on update; reports **every** failing invariant at once, so one round trip fixes all |
| `$describe()` | the manifest row | name, table, primary key, physical columns, invariants, indexes (name **and** column list, uniqueness, predicate, direction — a name cannot be parsed back into columns), tags, `cacheTag`, `softDelete`, `orgScoped` |
| `$cacheTag` | `entity:<name>` | the string `@ultimat3/cache` invalidates by |
| `$tagFor(id)` | `entity:<name>:<id>` | row-level invalidation for live queries |
| `$tenantColumn` | the tenant column's property key, or `null` | presence is what turns tenancy on — resolution order under **Tenant column rule** below |
| `$name` `$table` `$columns` `$primaryKey` `$indexes` `$invariants` `$tags` `$softDelete` | the declaration, lifted | readable. `$table` is `table:` when the entity declares one, else `$name` verbatim — never pluralised or snake-cased for you |

`entity` is the one primitive whose surface is `$`-prefixed, and the type says why: `type Entity<Row, C> = EntityCore<Row, C> & C` — the entity **is** its columns. `posts.title` is a column reference, so an unprefixed member would make `view`, `name` or `tenant` an illegal column name; with the sigil, a column called `name` and the entity's own name coexist as `posts.name` and `posts.$name`. `action`, `query` and `job` carry no sigil because nothing is merged into them. Reaching for `posts.view([…])` after reading [Actions](Actions) does not typecheck — there is no such member, only `$view`, and there is no free `view(entity, keys)` to import either. Nothing is hidden the way an action's `handle` is: an entity has no body to protect, so the whole declaration reads back, and the sigil protects the column namespace instead. Registration is not a second step — `entity()` registers itself as it is declared, which is why a duplicate name is `X_ENTITY_DUPLICATE` at import rather than a silent last-one-wins.

`$view()` is what closes the type chain. `output: posts.$view(['id', 'title', 'excerpt'])` returns a Standard Schema over `Pick<Row, K>`, so renaming a column stops the key list itself from compiling, and the action's output type and every consumer of it fail in the same pass — not at runtime as a missing field. It is also **introspectable**, `As of 2026-09-05`: the view carries the same schema IR a `t.object` does, so that `output:` reaches `openapi.json`, the MCP tool's `outputSchema` and the typed client with each column's own constraints (`text({ max: 2000 })` publishes `maxLength: 2000`). Until then a view was refused at registration with `X_SCHEMA_UNSUPPORTED` and every app kept a hand-copied `t.object` beside its entity — a copy that had already drifted in the reference app. What it catches is the key list and the projected type; a value is still checked at runtime, by the column that owns it rather than by a second copy of its rule. A view never invents a default: it projects a row that already exists, so an absent required column is missing data.

## Tenant column rule

Every multi-tenant entity declares `tenant`. Every query against it is tenant-scoped or it fails:

```
X_TENANCY_UNSCOPED: a tenant-scoped query has no org predicate
  cause: posts.findMany() was built without an org predicate but the entity has an orgId column, and
         no request context carried an actor to take the tenant from
  fix:   runWithContext(ctxOf({ actor: userActor({ id, orgId }) }), fn)   // the actor's org scopes the
         plan — or name the tenant: db.posts.where({ orgId }), …
```

Which column that is, in order — first match wins:

| Order | Source | Detail |
|---|---|---|
| 1 | `tenant: 'workspaceId'` | the declaration, said out loud. It need not be named `orgId` and need not carry `.tenant()`. Declared, it wins outright — a `.tenant()` mark elsewhere is not a conflict, just not the winner |
| 2 | `.tenant()` on a column | the first column marked, in declaration order |
| 3 | a column named `orgId` | literal property name, no mark needed |
| 4 | none of those | `$tenantColumn` is `null` and the entity is not tenant-scoped |

Omitting `tenant` keeps steps 2–4, so silence never means unscoped. A `tenant` key naming no column is a declaration error — because the alternative is a silently unscoped table. The error lists the columns to pick from and both edits that resolve it, so the declaration is repaired without opening the entity file:

```
X_INVARIANT_VIOLATED: a domain invariant rejected this row
  cause: posts.tenant: tenant: 'workspaceId' names no column — pick from: id, title, body, orgId
  fix:   set tenant to one of id, title, body, orgId in entity('posts'), or remove the tenant key — inference then takes the .tenant() column, else one named orgId
```

Removing the key is a real option, not a hedge: inference (steps 2–4) still applies, so the table stays scoped whenever a column is marked `.tenant()` or named `orgId`.

| Consequence | Detail |
|---|---|
| Repo methods | inject the tenant predicate from `ctx.actor.orgId`. A route that imports the database is `X_BOUNDARY_ROUTE_TO_DB` |
| Cache keys | framework-generated from the query name, its parsed input and its tags — never hand-built. The tenant reaches the key through the **input**, so a `cache:` read must take it there ([Caching and invalidation](Caching-And-Invalidation)) |
| Live queries | the tenant predicate is part of the matcher, not a post-filter |
| Vector search | tenant + policy filters applied **in SQL**, so similarity search cannot leak across tenants |
| Foreign keys | a reference holds its two ends to one tenant, in the database: below |

### Same-tenant keys

A `references()` with both ends tenant-scoped is a composite key, and refuses a row pointing into another tenant. `As of 2026-11-02`, the default.

```ts
import { entity, text, uuid } from '@ultimat3/entity';

const orgs = entity('orgs', { columns: { id: uuid().primaryKey() } });
const posts = entity('posts', {
  columns: { id: uuid().primaryKey(), orgId: uuid().references(() => orgs.id).tenant() },
});
const items = entity('items', {
  columns: { id: uuid().primaryKey(), orgId: uuid().references(() => orgs.id).tenant() },
});

export const comments = entity('comments', {
  columns: {
    id: uuid().primaryKey(),
    orgId: uuid().references(() => orgs.id).tenant(),
    postId: uuid().references(() => posts.id), // (org_id, post_id) -> posts (org_id, id)
    // the plain key, on purpose
    catalogId: uuid().references(() => items.id, { crossTenant: 'a shared catalog row' }),
    body: text(),
  },
});
```

| Edge | Key |
|---|---|
| both ends scoped | `<table>_<column>_tenant_fkey` over `(tenant, column)`. A self-reference too |
| an end with no tenant (`orgId -> orgs.id`), or the tenant column itself | the plain `<table>_<column>_fkey` |
| `crossTenant: '<reason>'` | the plain key. A blank reason, and a reason on an edge that was never same-tenant, are `X_INVARIANT_VIOLATED` |
| a null key | checked by nobody, as on any foreign key |

| Question | Answer |
|---|---|
| The refusal | `X_DB_FOREIGN_KEY_VIOLATION`, the same code and text as a dangling id: no existence oracle |
| Raw SQL | meets the same key. It is the database's, not the repo's |
| Memory driver | refuses a target **found under another tenant**, same code. Not found stays accepted. What a delete does to the children (`onDelete`) is `setMemoryParity('strict')`'s, [below](#where-the-memory-driver-is-kinder) |
| The index behind it | a unique `(tenant, column)` on the target, one per referenced table, skipped when a total unique over those columns exists. `x db gen` declares it for you, and keeps it while a retired column's key still needs it |
| `onDelete: 'set null'` | written `on delete set null (<column>)`, or the tenant column would go too. Needs Postgres 15+ |
| Onto live tables | `x db gen "same-tenant keys"`: all deferred, in order — build the index, add the key `not valid`, validate, drop the old key. Writes keep landing and the old key holds until the new one validates |
| Validate fails `X_DB_FOREIGN_KEY_VIOLATION` | rows already point across tenants, and that is the finding. Decide those rows, or state `crossTenant` on an edge that means it |

### Where the memory driver is kinder

Unit tests run on the memory driver. Three things Postgres does it does not do by default, and says
once per constraint in the log (`entity.memory.parity`), `As of 2026-12`: refuse a duplicate under a
partial unique index, act on the children of a deleted row, refuse the rest of a transaction after a
caught failure. One switch in the test preload makes it answer as Postgres does:

```ts
import { setMemoryParity } from '@ultimat3/entity';

setMemoryParity('strict'); // the default is 'warn'; the next major's is 'strict'
```

"Insert, on duplicate update" inside one transaction is the usual find: the failed insert has lost the
transaction. Use `upsertAll`, or put the insert in a nested `transactor().run`, which is a savepoint.
The table of cases: [`@ultimat3/entity`](https://github.com/developerz-ai/ultimate/blob/main/packages/entity/README.md#two-drivers-one-meaning).

### Locking a row or a key

A read-modify-write through the handle loses updates. `db.<table>.lock` does not. `As of 2026-11-02`.

```ts
import { database, entity, integer, uuid } from '@ultimat3/entity';

const posts = entity('posts', {
  columns: { id: uuid().primaryKey(), likeCount: integer().default(0) },
});
const invoices = entity('invoices', {
  columns: { id: uuid().primaryKey(), year: integer(), number: integer() },
});
const db = database({ posts, invoices });

// The row exists: lock the row.
export async function like(postId: string): Promise<void> {
  await db.posts.lock(postId, async (post, tx) => {
    await db.posts.update(postId, { likeCount: post.likeCount + 1 }, { tx });
  });
}

const nextNumber = async (year: number): Promise<number> =>
  ((await db.invoices.where({ year }).max('number')) ?? 0) + 1;

// The row does not exist yet, so there is nothing to lock: lock a key that names the series.
// Five calls at once answer 1, 2, 3, 4, 5; without the lock, 1 five times.
export async function issueInvoice(year: number): Promise<number> {
  return db.invoices.lockKey(`number:${String(year)}`, async (tx) => {
    const invoice = await db.invoices.insert({ year, number: await nextNumber(year) }, { tx });
    return invoice.number;
  });
}

// Two series held at once, whichever order a caller names them in.
export async function issuePair(a: number, b: number): Promise<void> {
  await db.invoices.lockKeys([`number:${String(a)}`, `number:${String(b)}`], async (tx) => {
    await db.invoices.insert({ year: a, number: await nextNumber(a) }, { tx });
    await db.invoices.insert({ year: b, number: await nextNumber(b) }, { tx });
  });
}
```

Every writer of the series takes the same key, or the lock guards nothing: put the numbering in one
function. Keep the unique index (`c.unique(['year', 'number'])`): the lock avoids the conflict, the
index proves it.

| | `lock(id, (row, tx) => R, options?)` | `lockKey(key, (tx) => R, options?)` | `lockKeys(keys, (tx) => R, options?)` |
|---|---|---|---|
| Postgres | `select … for update`, the read path's own statement | `pg_advisory_xact_lock(hashtextextended('<table>:<tenant or ->:<key>', 0))` | the same per key, every key in ONE statement, taken in sorted order — two callers naming overlapping keys in any order never deadlock |
| Scope | that row | one key, one table, one tenant: org A's key never blocks org B | each key as `lockKey`'s, deduplicated |
| Absent, another tenant's, soft-deleted | `X_NOT_FOUND` | n/a | n/a |
| No actor on a scoped entity | `X_TENANCY_UNSCOPED`, as a read | `X_TENANCY_UNSCOPED`, as a read | `X_TENANCY_UNSCOPED`, as a read |
| Blank key | n/a | `X_INVARIANT` | `X_INVARIANT`; so are an empty list and more than `MAX_LOCK_KEYS` (64) distinct keys — the fix is one coarser key |

| Rule | Detail |
|---|---|
| Transaction | its own, committed when `fn` returns, rolled back when it throws. Nested in `withTransaction` it is a savepoint, and the lock lives to the root COMMIT |
| Writes inside `fn` | with `{ tx }`, the rule on every write. Memory undoes only what names it |
| Bound | no wait option. The role's `statement_timeout`. A deadlock is `X_DB_SERIALIZATION_FAILURE` |
| Memory driver | a queue per key, reentrant within one async chain; a nested lock joins the outer one's transaction; `update(id)` and `delete(id)` wait for a row's holder, the filtered writes and `upsertAll` do not; a waiter past 5 s is `X_DB_STATEMENT_TIMEOUT`, Postgres' code, usually two locks taken in opposite order |
| A hand-written `Repo` | all three are optional on the contract; the handle answers `X_LOCK_UNSUPPORTED`. Memory and `defineDriver` build `lockKeys` from their one-key lock, held in the same sorted order inside one transaction (`holdInOrder`, `lock-key.ts`) |
| `crossTenant()` with no `orgId` | holds its own `<table>:-:<key>`, no org's. Name `orgId` to take that org's key |

#### No two ranges overlap: a room booked once

`As of 2026-12`. There is no range operator: two ranges overlap when each starts before the other
ends, and `lt` and `gt` say that on Postgres, on the memory driver and in a live query alike.

```ts
import { database, entity, invariant, timestamp, uuid } from '@ultimat3/entity';

const bookings = entity('bookings', {
  columns: { id: uuid().primaryKey(), roomId: uuid(), startsAt: timestamp(), endsAt: timestamp() },
  invariants: (c) => [invariant('booking_ends_after_start', c.endsAt.atLeast(c.startsAt))],
  indexes: [{ on: ['roomId', 'startsAt'] }],
});
const db = database({ bookings });

const overlapping = (roomId: string, startsAt: Date, endsAt: Date) =>
  db.bookings
    .where({ roomId })
    .andWhere('startsAt', 'lt', endsAt)
    .andWhere('endsAt', 'gt', startsAt);

export async function book(roomId: string, startsAt: Date, endsAt: Date): Promise<boolean> {
  return db.bookings.lockKey(`room:${roomId}`, async (tx) => {
    if ((await overlapping(roomId, startsAt, endsAt).count()) > 0) return false;
    await db.bookings.insert({ roomId, startsAt, endsAt }, { tx });
    return true;
  });
}
```

| | |
|---|---|
| Back to back | ten to eleven and eleven to twelve do not overlap: neither comparison includes its bound |
| The lock | ten callers for one hour at once: one books it. Without it they all read an empty hour and all book |
| Moving a booking | the same key, and `.andWhere('id', 'neq', id)`, or it overlaps itself |
| Every writer | takes the key, or the lock guards nothing: keep the insert and the move in one function |
| Live | `from('bookings', …).where({ roomId }).compare('startsAt', '<', to).compare('endsAt', '>', from)`: a row enters as it comes to overlap |

#### Holding a key in your own transaction — `holdKey`, `holdKeys`

`lockKey(key, fn)` opens a transaction, or nested in `withTransaction` a savepoint: two statements
(`SAVEPOINT`, `RELEASE`) that exist so `fn`'s writes roll back alone when its throw is caught and the
outer transaction commits anyway. A caller that already owns the rollback does not need them.
`holdKey(key)` takes the same lock in the open transaction and sends nothing else:

```ts
import { withTransaction } from '@ultimat3/db';
import { database, entity, text, uuid } from '@ultimat3/entity';

const members = entity('members', {
  columns: { id: uuid().primaryKey(), role: text({ max: 20 }) },
});
const db = database({ members });

export async function promote(id: string, role: string): Promise<void> {
  await withTransaction(async () => {
    await db.members.holdKey('owners'); // select pg_advisory_xact_lock(…)
    await db.members.update(id, { role });
  });
  // sent: BEGIN, lock, update, COMMIT — lockKey nested here sends BEGIN, SAVEPOINT, lock, update, RELEASE, COMMIT
}
```

| | `holdKey(key, options?)` | `holdKeys(keys, options?)` |
|---|---|---|
| Postgres | `lockKey`'s statement, alone, in the caller's transaction | `lockKeys`' statement: every key, sorted, in one. Two transactions whose only overlapping keys are these never deadlock; keys held from earlier calls in the same transaction are outside that order |
| Scope, tenancy, blank key, empty list, more than 64 | as `lockKey` | as `lockKeys` |
| `options` | `HoldOptions`: `RepoOptions` without `tx` (the tenant, `orgId`), and `shared`. A hold is taken in the transaction the call runs in, never one it names | the same |
| Held | to the ROOT transaction's COMMIT or ROLLBACK. A savepoint it was taken in keeps it when released and releases it when rolled back to, as Postgres does for every lock taken after a savepoint | the same |
| Answers | `void` | `void` |
| No open transaction | `X_LOCK_HOLD_OUTSIDE_TX`: an autocommit transaction-scoped lock would be released at once. Wrap the work in `withTransaction`, or use `lockKey(key, fn)`, which opens its own | the same |
| Memory driver | the same queue as `lockKey`, held to the root memory transaction's end and released by a savepoint rolled back to, as on Postgres; calls on one key in one transaction share one wait; refused outside a transaction | the same, keys taken in sorted order |
| A hand-written `Repo`, a `defineDriver` store | optional on the contract: `X_LOCK_UNSUPPORTED` | the same |

One way for each case: inside `withTransaction`, where a throw undoes the whole unit, `holdKey`. A
callback whose writes must roll back on their own while the outer transaction goes on, `lockKey` —
the savepoint is what that costs.

**Many that rely on it, one that changes it: `{ shared: true }`** (`As of 33.7`). Any number of
transactions hold a key shared at once. One that wants it alone, `holdKey(key)` or `lockKey(key, fn)`,
waits until all of them have ended, and they wait for it:

```ts
import { withTransaction } from '@ultimat3/db';
import { database, entity, integer, text, uuid } from '@ultimat3/entity';

const plans = entity('plans', { columns: { id: uuid().primaryKey(), perSeat: integer() } });
const orders = entity('orders', {
  columns: { id: uuid().primaryKey(), planId: uuid(), note: text({ max: 200 }) },
});
const db = database({ plans, orders });

/** Many at once: each needs the plan to stay as it is until its own commit. */
export const order = (id: string, planId: string, note: string) =>
  withTransaction(async () => {
    await db.plans.holdKey(planId, { shared: true }); // select pg_advisory_xact_lock_shared(…)
    await db.orders.insert({ id, planId, note });
  });

/** One at a time, and never in the middle of an order. */
export const reprice = (planId: string, perSeat: number) =>
  withTransaction(async () => {
    await db.plans.holdKey(planId);
    await db.plans.update(planId, { perSeat });
  });
```

| | A key held shared |
|---|---|
| The key | the one `holdKey`, `holdKeys`, `lockKey` and `lockKeys` take: same table, tenant and hash |
| Order, among transactions that hold nothing of the key yet | first come, first served: a shared hold that comes after one waiting to have the key alone waits behind it, so a stream of readers never keeps a writer out |
| A transaction that holds it, again | never waits for itself, and goes before those in line: shared again at once, alone as soon as the other shared holders have ended |
| Two that hold it shared and both ask for it alone | each waits for the other. Postgres ends one with `X_DB_SERIALIZATION_FAILURE`; the memory driver ends the wait at 5 s, `X_DB_STATEMENT_TIMEOUT`. Where a transaction will change what it reads, take the key alone from the start |
| The embedded database | takes the same lock. It runs one transaction at a time, so there nobody waits for a key |
| `lock`, `lockKey`, `lockKeys` | have no `shared`: a callback has what it locked alone |
| `holdKeys(keys, { shared: true })` | every key shared, in the same sorted order |
| A hand-written `Repo` whose `holdKey` ignores it | takes the key alone: a longer wait, and no promise broken |
| `pg_advisory_xact_lock_shared` by hand | `x doctor` warns (`X_SUPERSEDED_WORKAROUND`). The handle locks `hashtextextended('<table>:<tenant>:<key>', 0)`. Where the lock by hand is on any other number, move both sides in one change, or they no longer meet |

### An optimistic lock — `version`

A form open for minutes cannot hold a row lock. `entity({ version })` makes a write that read a
stale row fail instead of overwriting it, `As of 2026-11`:

```ts
import { database, entity, integer, text, uuid } from '@ultimat3/entity';

const notes = entity('notes', {
  columns: { id: uuid().primaryKey(), body: text(), lockVersion: integer().default(0) },
  version: 'lockVersion',
});
const db = database({ notes });

// `lockVersion` is the one the editor read; it travels in the mutator's input.
export async function saveNote(id: string, body: string, lockVersion: number): Promise<void> {
  await db.notes.update(id, { body, lockVersion });
}
```

| Write | Rule |
|---|---|
| `update(id, patch)` | the patch must name the version (else `X_ENTITY_VERSION_INVALID`, 500). The statement is conditioned on it and increments it: `where "lock_version" = $n`, `set "lock_version" = "lock_version" + 1`. Moved since the read: `X_ENTITY_STALE` (409); absent: `X_NOT_FOUND` |
| `updateMany(rows)` | every row names its version; one stale row refuses the whole batch, nothing written |
| chain `updateAll` · `updateWhereReturning` · `transition` · soft delete | increment it on every matched row and may not set it (`X_ENTITY_VERSION_INVALID`). Compare-and-set over a filter goes in the filter: `where({ id, lockVersion: 3 }).updateAll(patch)` |
| `upsertAll` | `onMatch: 'update'` — the default — is refused: it would overwrite rows it never read. `onMatch: 'nothing'` is allowed |
| `insert`, `insertAll`, `copyAll`, hard delete | untouched; an insert takes the column default |
| Declaration | the column is an `integer()`, not nullable, with a `.default(n)`, neither key nor tenant column — else `X_ENTITY_VERSION_INVALID` at `entity()` |

Memory, Postgres and `defineDriver` answer alike (`entity-conformance-version-lock.ts`); a
`defineDriver` store gets one compare-and-set write per row. No mutator option: the version is a
column of the row, so the input carries it and a stale submit answers 409 through any surface
(`packages/action/src/mutator-version.test.ts`).

## The repo

A feature's `repo.ts` is the only module that touches the database, and every statement in it goes
through the typed handle. `As of 2026-10`.

```ts
// apps/web/app/widget/repo.ts — as `x g entity widget` writes it
import { db } from '@myapp/db';
import type { Insertable } from '@ultimat3/entity';
import type { Widget, widget } from './entity';

export type NewWidget = Insertable<typeof widget.$columns>;

export async function byId(id: string): Promise<Widget | undefined> {
  return (await db.widgets.where({ id }).one()) ?? undefined;
}

export type ListSort = 'createdAt' | 'title';

export async function list(
  limit = 50,
  sort: ListSort = 'createdAt',
  dir: 'asc' | 'desc' = 'desc',
): Promise<readonly Widget[]> {
  return db.widgets.orderBy(sort, dir).limit(limit).all();
}

export async function insert(row: NewWidget): Promise<Widget> {
  return db.widgets.insert(row);
}
```

```ts
// packages/db/src/client.ts — the handle. `x g entity` adds the import and the line.
import { database, type Driver, entity, uuid } from '@ultimat3/entity';

declare const driver: Driver;
const post = entity('posts', { columns: { id: uuid().primaryKey() } });
const widget = entity('widgets', { columns: { id: uuid().primaryKey() } });

const entities = {
  posts: post,
  widgets: widget,
};

export const db = database(entities, { driver });
```

| The handle owns | So the repo never writes |
|---|---|
| tenancy — every read runs under the actor's org | an org parameter, a `.where({ orgId })`, an `org_id = …` in SQL. No function in a generated repo takes or names an org. A read with no actor is `X_TENANCY_UNSCOPED`; an actor with no org is `X_TENANCY_ACTOR_ORG_REQUIRED`; a row written for another org is `X_TENANCY_ACTOR_MISMATCH` |
| codecs — money, timestamps, [sealed columns](#sealed-columns) | row decoding, a column list, money's three columns |
| paging — `.limit(n)`, then `.after(cursor).page()`; a raw join pages with `keyset()` from `@ultimat3/db` ([below](#paging-a-raw-join)) | an offset, or a paging module |
| the transaction — inside `withTransaction` the handle is the transaction, and a statement on it after the scope ended is `X_DB_TRANSACTION_CLOSED`: `await` it, or `outsideTransaction(fn)` for work that must outlive the scope | a client argument |
| locks — `db.posts.lock(id, fn)` for a row, `db.posts.lockKey(key, fn)` for a key, both under the tenant | `for update` by hand, or an advisory lock |
| abandonment — once `ctx.signal` is aborted with a coded reason (`X_TIMEOUT`, a job's cancellation) a write rethrows that reason: a transaction rolls back and neither driver writes. A client hang-up is not a refusal. `runToCompletion(fn)` for work that must land. A pooled Postgres read in flight when `ctx.signal` aborts is cancelled on the server and throws `X_ABORTED` (`packages/db/src/statement-cancel.ts`, pinned by `pg-read-cancel.live.test.ts`); a read sent after the abort, or inside a transaction, runs — cleanup in a `finally` still reads. `As of 2026-11` | a check of the signal before each write |

| Raw `sql` | Where |
|---|---|
| belongs | a `query`'s source, built with `from()`; a migration |
| is the exception | a `repo.ts` or a `repo-<part>.ts`, for what the handle cannot say: a join, an aggregate, a CTE, a window. Its unit test runs [the migrated-database recipe](Testing#database-state-and-what-a-run-leaves-behind): the handle's `testDriver()` follows the installed client, so the handle's writes and the join meet in one database |
| is refused | a `repo.ts` or a `repo-<part>.ts`, for `select *` / `insert` / `update` / `delete` on one table, and `select * … where id = ? for update` (`db.<table>.lock(id, fn)`) |
| is refused, any statement | `order by date_trunc('milliseconds', …)`: the index cannot serve it. `keyset()` pages at the column's own precision |

| Enforced by | What fails |
|---|---|
| `tsc` | `db.widgets` exists only when `widget` is in the set; a renamed column is an error in the repo |
| the `repo-raw-sql` guard — `X_REPO_RAW_SQL`, `boundaries` step | a `sql` literal in a `repo.ts` or a `repo-<part>.ts` the handle can express; the `fix:` is the handle call |
| `X_DB_HANDLE_UNREGISTERED` — `x g entity`, `x g resource` | a `client.ts` with no `const <set> = { … }` passed to `database()`, or an `index.ts` that does not export the handle; the `fix:` is the lines to add |

### Paging a raw join

`keyset()` (`@ultimat3/db`): keyset paging for a statement the handle cannot say. `.after()` on the
handle, `keyset()` in a raw read: two surfaces, never two ways for one read. `As of 2026-11-06`.

```ts
import { db, keyset, raw, sql } from '@ultimat3/db';

export async function feed(orgId: string, after: string | null) {
  const page = keyset({
    scope: `posts.feed:${orgId}`,
    keys: [
      { column: raw('p.created_at'), kind: 'timestamptz', direction: 'desc' },
      { column: raw('p.id'), kind: 'uuid', direction: 'desc' },
    ],
    after,
    limit: 50,
  });
  const rows = await db().query<{ id: string; title: string; author: string }>(
    sql`select p.id, p.title, m.name as author, ${page.select}
        from posts p join members m on m.id = p.author_id
        where p.org_id = ${orgId} and ${page.where}
        order by ${page.orderBy} limit ${page.limit}`,
  );
  return page.page(rows); // core's Page: { rows, nextCursor, hasMore }
}
```

| Question | Answer |
|---|---|
| Microseconds | each key is selected as `col::text` and bound back as `$n::<kind>`: exact. A `Date` would drop them, and a seek from a floored position drops rows |
| The plan | `order by` stays on the bare columns: an index on `(created_at desc, id desc)` answers it as an Index Only Scan. `date_trunc('milliseconds', …)` measured 100 ms against 0.2 ms on 300,000 rows |
| Kinds | `timestamptz`, `uuid`, `text`, `integer`, `bigint` |
| Directions | all one way: a row comparison. Mixed: the or-chain |
| A nullable key | `As of 2026-11-14`: declare it — `{ column: raw('p.published_at'), kind: 'timestamptz', direction: 'desc', nullable: true }`. NULL's place is written into `order by` (`nulls: 'first' \| 'last'`; default `asc nulls last`, `desc nulls first`, the entity driver's), the cursor carries present/absent, and the seek is the or-chain. The last key stays not null |
| A null key | on a key not declared `nullable`, `X_KEYSET_NULL_KEY` on any row of the page: a row comparison has no null order. A nullable last key is the same code, at `keyset()` |
| A cursor from another read | `X_CURSOR_INVALID`. The scope is yours plus the keys: the same scope under another sort is refused too |
| Memory | none: raw SQL has no memory path. Test it on the migrated database |

The generated `repo.test.ts` runs all three functions against the in-memory driver, inside
`runWithContext` — the actor is what scopes the read, so a test names one, and asserts that an
actor in another org reads nothing with no org named in any call. Row equality is
`expect(row).toEqualRow(other)`: a sealed column is a non-enumerable property, which `toEqual` skips.

After `x g entity <name>`: `bunx x db gen "create <table>"`, then `bunx x db migrate`. The generator
prints both, with `bun install` first when it added a workspace dependency
([CLI reference](CLI-Reference)).

A feature with more than one table: `x g entity <second> --feature <feature>` writes `entity-<second>.ts` + `repo-<second>.ts` (and a test beside each) next to the first entity's `entity.ts`, and registers it on the handle the same way (`As of 27.6.2`). One file per table; `x db gen` picks every one up from the registry.

## Point lookups batch themselves

`findById` called several times in one microtask of one request is **one** statement, `As of 2026-08`:

```ts
import { entity, postgresRepo, uuid } from '@ultimat3/entity';

const users = entity('users', {
  tenant: 'orgId',
  columns: { id: uuid().primaryKey(), orgId: uuid() },
});
const repo = postgresRepo(users);
declare const posts: readonly { readonly authorId: string }[];
declare const orgId: string;

// One `select … where "id" in ($1, $2, $3, …)`, not one statement per post.
const authors = await Promise.all(posts.map((post) => repo.findById(post.authorId, { orgId })));
```

Nothing to opt into — no `dataloader()`, no `batch()`. `findById` keeps its signature and its meaning, which is the only way the fix reaches code that is already written.

| Property | Behavior |
|---|---|
| Window | one microtask, closed before the statement goes out. A sequential `for … of` loop shares no microtask — its `await` ends the window — so what batches one is the page it is looping over (below) |
| Lifetime | one request. The batch is keyed by context identity, so it dies with the request and never crosses one |
| Never shared with | another tenant, another soft-delete visibility, another projection, another entity, another client. The coalesced statement has to be one each single lookup would have been served by |
| Scope | the tenant predicate and `deleted_at is null` are **inside** the statement, so an id that is missing, soft-deleted or another tenant's still reads as `null` — never another caller's row |
| Wide batches | past 500 ids, several whole statements rather than one Postgres refuses for its bind count |
| Outside a request | a job, a script, a migration: the single statement it always was |

## A page batches the loop it causes

A `for … of` loop awaits between iterations, so no two of its lookups share a microtask. The page
they came from batches them instead, `As of 2026-08`:

```ts
import { entity, postgresRepo, uuid } from '@ultimat3/entity';

const members = entity('members', {
  tenant: 'orgId',
  columns: { id: uuid().primaryKey(), orgId: uuid() },
});
const posts = entity('posts', {
  tenant: 'orgId',
  columns: {
    id: uuid().primaryKey(),
    orgId: uuid(),
    authorId: uuid().references(() => members.id),
  },
});
declare const orgId: string;

const page = await postgresRepo(posts).findMany({ orgId });
for (const post of page.rows) {
  // Two statements for the whole loop: the page, then one `where "id" in (…)` over every author
  // on it. Every lookup after the first is memory.
  const author = await postgresRepo(members).findById(post.authorId, { orgId });
}
```

Nothing new to write, and nothing to opt into: the relation is the `references()` the column
already declares, so the fix reaches loops that are already written.

| Property | Behavior |
|---|---|
| Trigger | the first `findById` whose id is a foreign key value on a page this request read. It resolves that key for **every** row of the page, in one statement |
| Never shared with | a different scope key (another tenant, another soft-delete visibility, another projection, another entity), another client, or a lookup after any write |
| A cache fill | uses no row read before the last bust of its tag, by any process (`As of 2026-12`): the entry is served to everyone. A loop of cold cached lookups is still one statement, and a few more after a bust; while the shared tier cannot be asked, one each |
| Scope | the tenant predicate and `deleted_at is null` are inside the preload statement — it is the statement each single lookup would have sent, widened to the page's ids — so a page's ids can never resolve rows outside the reader's own scope |
| A write | drops everything preloaded, of any entity, before the statement goes out: a trigger or a cascade rewrites rows the statement never named. After it the page is read back 8 ids at a time, then 64, then 512, then up to the 2,000 rows one request holds |
| Lifetime | one request. What is held is the ids, not the rows, keyed by context identity |
| Wide pages | one statement names at most 500 ids, the same bound the microtask batch has: a wider read is several, one after another (512 ids are two) |
| Outside a request | a job, a script: a page leaves nothing behind, and every lookup is the statement it always was |

## Preload states a relation the loop would infer

The eager, declarative third of the family: the relation is named on the chain and resolved
before the caller sees a row, `As of 2026-08`:

```ts
import { database, entity, text, uuid } from '@ultimat3/entity';

const orgs = entity('orgs', { columns: { id: uuid().primaryKey(), name: text() } });
const members = entity('members', {
  tenant: 'orgId',
  columns: { id: uuid().primaryKey(), orgId: uuid(), name: text() },
});
const posts = entity('posts', {
  tenant: 'orgId',
  columns: {
    id: uuid().primaryKey(),
    orgId: uuid(),
    authorId: uuid().references(() => members.id),
  },
});
declare const orgId: string;

export const db = database({ orgs, posts, members });

// Two statements: the page, then one `select … where "id" in (…)` over its authors.
const page = await db.posts.where({ orgId }).preload('author').page();
page.rows[0]?.author;        // the member row, or null — always present
```

Nothing new to declare: `'author'` is the relation the `authorId` foreign key on `posts` already
produces — `preload()` names it, it does not define it. A name no foreign key produces is
`X_PRELOAD_UNKNOWN_RELATION`, resolved and thrown when `preload()` is called, on the chain and not
a page later.

| Property | Behavior |
|---|---|
| Shape | a `belongsTo` attaches the row or `null`; a `hasMany` attaches an array, empty when there are none. Always present, so "no author" and "nobody preloaded the author" cannot read the same |
| Statements | one extra statement per named relation, resolved **concurrently** — two `preload()` calls are two statements in flight, never one after the other. Naming one relation twice is one statement |
| Ceiling | `preload('<relation>', { max })` — the most related rows one relation may attach to one page; default 10,000 (`MAX_PRELOADED_ROWS`, the largest page a read may ask for). Past it the read is refused with `X_INVARIANT_VIOLATED`, never truncated |
| First n per parent | `preload('<relation>', { perParent: n, order?, direction? })`, a `hasMany` only (`As of 2026-11`): at most `n` related rows per parent — "the last 3 messages of each conversation" — in ONE `cross join lateral` statement per 500 parents, each reading `n` rows off an index, not one `limit(n)` read per parent. `order` is a column of the related entity, `direction` defaults to `desc`; unnamed, the related key descending. `perParent` on a `belongsTo`, an `order` without `perParent`, or `n` outside 1–10,000 is `X_INVARIANT_VIOLATED`. A repository without `latestBy` (hand-written, `defineDriver`) answers through paged `findMany` reads: the same rows, more statements |
| Terminals | `page()`, `all()`, `one()` resolve every named relation. `count()`, `countBy()` and `plan()` do not — a count reads no row to attach one to |
| Projection | attached after `select()`. `select()` is widened internally with the relation's own key, so a projection can drop neither the key the preload reads nor the relation it attaches — `plan().select` reports the widened list, the one that actually ran |
| Tenancy | the page's own tenant predicate carries onto the related read only when **both** entities are scoped by a column of that same name — a value that scopes one entity is a guess on another, and a source scoped by `workspaceId` may carry an ordinary `orgId` predicate that is a filter and not its tenancy. Carrying nothing is not silence: the related read builds its own plan, so it is refused as `X_TENANCY_UNSCOPED` rather than answered with a guess |
| Soft delete | the related read is `findMany`, so `deleted_at is null` applies exactly as it does to any other read |
| Wide relations | past 500 ids, whole statements — the same bound the two batches above share. A `hasMany` wider than one page costs another keyset page rather than a silent truncation |
| Reach | a table reads only the entities its own `database()` call named. A relation to one outside the set is `X_INVARIANT_VIOLATED`; the fix names the missing entity in that same `database({ … })` call |

Reach for it when the relation is part of what the page *is* — a list rendered with its authors,
rows handed to something that will not call back into the repo, or a read a reviewer should see
stated rather than inferred from a loop. The other two members of the family ask for nothing:
`findById` batches a same-microtask fan-out for itself, and a `for … of` loop over a page is
already two statements, above.

## The newest row per group is `latestBy`

"The last message of each conversation" is one statement, not one `.orderBy().one()` per
conversation, `As of 2026-11`:

```ts
import { database, entity, timestamp, uuid } from '@ultimat3/entity';

const messages = entity('messages', {
  columns: {
    id: uuid().primaryKey(),
    orgId: uuid().tenant(),
    conversationId: uuid(),
    createdAt: timestamp().defaultNow(),
  },
});
const db = database({ messages });

// select distinct on ("conversation_id") … order by "conversation_id", "created_at" desc, "id" desc
export const lastMessages = (orgId: string, ids: readonly string[]) =>
  db.messages
    .where({ orgId })
    .andWhere('conversationId', 'in', ids)
    .latestBy('conversationId', { order: 'createdAt' });
```

| Property | Behavior |
|---|---|
| Rows | one per group the chain matches; a group with no row is absent. Ordered by the group, `null` last |
| Newest | `order` (required) in `direction` (default `desc`); ties go to the primary key in the same direction |
| Scope | the chain's filters, tenancy and soft-delete visibility, as `page()`. Sealed columns cannot be the group or the order |
| Bound | more than `MAX_LATEST_GROUPS` (1,000) groups is `X_INVARIANT_VIOLATED`, never truncated — the read asks for one group past the bound |
| Refused on the chain | `orderBy()`, `limit()`, `after()`: one row per group is the whole shape, and it has no cursor (`X_INVARIANT_VIOLATED`) |
| Cost | `DISTINCT ON` reads every row of the matched groups, then keeps one each. Bound the groups with `andWhere(group, 'in', …)`; for a few rows per parent over long histories, `preload(rel, { perParent })` reads `n` per key off an index |
| Drivers | Postgres and memory in one pass each (`pg-latest-by.ts`, `memory-latest-by.ts`). `Repo.latestBy` is optional: a hand-written repository or a `defineDriver` store is answered by paged `findMany` reads folded in process (`latestRows`, `latest-by.ts`) — correct, never one statement |

## Reading a whole table is a loop of pages

A page is bounded on purpose, so reading everything is iteration — and the iteration is a terminal
on the same chain, not something written around `page()`, `As of 2026-08`:

`.all()` is that one page too — 50 rows unless the chain says `.limit(n)`. When a next page existed
and the chain named no limit, it refuses with `X_ENTITY_ALL_TRUNCATED`, in every environment (since
32.0.0), naming the entity, the call site when the stack supplies one (a promise returned
un-awaited can leave no caller frame) and both ways out: `.inBatches(n)` for every row,
`.limit(n)` for one page meant. A page that only reads like the whole set is never answered.

```ts
// One statement per batch, one page of rows in memory at a time.
import { database, entity, uuid } from '@ultimat3/entity';

declare const search: { index(rows: readonly object[]): Promise<void> };

const members = entity('members', {
  tenant: 'orgId',
  columns: { id: uuid().primaryKey(), orgId: uuid() },
});
const posts = entity('posts', {
  tenant: 'orgId',
  columns: {
    id: uuid().primaryKey(),
    orgId: uuid(),
    authorId: uuid().references(() => members.id),
  },
});
const db = database({ members, posts });
declare const orgId: string;

for await (const batch of db.posts.where({ orgId }).preload('author').inBatches(500)) {
  await search.index(batch);
}
```

A batch **is** the page `page()` would have returned at that position: same filters, same tenancy,
same soft-delete visibility, same `select()`, same `preload()`. Nothing here is a second read path.

Stopping early keeps the position, which is what makes a long backfill a job that can run out of
time and pick up where it stopped:

```ts
import { database, entity, text, uuid } from '@ultimat3/entity';
import { type Ctx } from '@ultimat3/core';

declare const checkpoint: string | null;
declare const deadline: Date;
declare const search: { index(rows: readonly object[]): Promise<void> };

const posts = entity('posts', {
  tenant: 'orgId',
  columns: { id: uuid().primaryKey(), orgId: uuid() },
});
const checkpoints = entity('checkpoints', {
  columns: { id: uuid().primaryKey(), cursor: text().nullable() },
});
const db = database({ checkpoints, posts });
declare const id: string;
declare const orgId: string;
declare const ctx: Ctx;

await using batches = db.posts.where({ orgId }).after(checkpoint).inBatches(500);
for await (const batch of batches) {
  await search.index(batch);
  if (ctx.clock.now() > deadline) break;
}
await db.checkpoints.update(id, { cursor: batches.cursor });   // resume with .after(cursor)
```

| Property | Behavior |
|---|---|
| Statements | one per batch, each asking for one row past it exactly as a page does. An empty batch is never yielded, so a consumer never checks `batch.length` |
| Position | keyset, never OFFSET — a row written mid-iteration cannot make the loop skip or repeat one. `.after(cursor)` starts it, `.cursor` is where the next batch starts, `null` once exhausted |
| Closing | `break`, `return` and a throw all stop the next statement; `await using` is the same guarantee for a handle held in a variable, and `close()` is idempotent. One handle is one iteration — a second `for await` continues it rather than restarting the table |
| Batch size | a whole number of rows, at least one. A chain that also called `limit()` is `X_INVARIANT_VIOLATED`: one number with two meanings, and neither reading is safe to guess |
| Sort order | an ordering no cursor can carry is refused at `inBatches()`, not one batch later — a result that fits in a single batch mints no cursor, so deferring it would hide the mistake until the table grew. **An ordinary nullable sort column is no longer one of them, `As of 2026-08-24`**: NULL has a written-down place (`asc nulls last` / `desc nulls first`), the cursor carries it and the seek reaches it. What is refused is a **nullable primary-key column** — the tiebreak `totalOrder` appends precisely so two rows sharing a sort value cannot straddle a page boundary, and `null = null` is unknown, so it cannot do that job. Reachable only through `primaryKey: [...]`; drop `.nullable()` from the column |
| Unsortable kinds | `orderBy` on a `json`, `bytes` or array column is refused at plan time, at any row count (`X_INVARIANT_VIOLATED`). It paged wrongly or threw past page 1. Order by a scalar |
| Patches | `update`, `updateAll` validate named columns, with `insert`'s issues, before the statement, on both drivers. Absent stays absent, `null` clears a nullable column |
| Tenancy | the plan's, as everywhere else: an unscoped chain is `X_TENANCY_UNSCOPED` on its first batch |
| Heavy rows | a batch past the [page byte bound](#a-page-is-bounded-in-bytes) is re-read from the same cursor at half the rows, down to one, and the smaller size is kept for the batches after it (`batch-bytes.ts`): a sweep over heavy rows finishes. At most `⌈log2(size)⌉` refused statements per batch; one row over the bound on its own is still `X_ENTITY_PAGE_TOO_LARGE`. `As of 2026-11` |

### A page is bounded in bytes

`MAX_PAGE_SIZE` bounds rows; `MAX_PAGE_BYTES` (64 MiB, exported) bounds what they weigh, measured on
the raw rows before one is decoded. Past it the read is `X_ENTITY_PAGE_TOO_LARGE` (500), never a
truncated page. `As of 2026-11`:

| Property | Behavior |
|---|---|
| Where | every `findMany`: `page()`, `all()`, `one()`, a batch. Postgres weighs the page it answered (`pg-driver.ts`), memory and a `defineDriver` store the projected page — so a test against memory refuses the page production would |
| Weight | a string by its length, binary by `byteLength`, 8 per scalar or `Date`, a parsed `jsonb` walked; counting stops at the bound |
| The `fix:` | names the heaviest column and pastes onto the read: `.select({ id: true, title: true }).limit(n)` — every column but that one, and the row count that fits |
| A constant | no per-call or per-driver option. As of 2026-11 the heaviest page in both tracked apps' suites is 16,560 B (120 `users` rows), about 4,000× under the bound |
| Cost | as of 2026-11, Bun 1.4.4: 3–4 µs per 51-row page of flat columns, 11–12 µs with a small `jsonb` per row |

## A count per row is one grouped count

The batching family above collapses a *lookup* repeated per row. A `count()` per row is not a
lookup — each statement asks a different question, so no batch reaches it. One statement asks all of
them, `As of 2026-08`:

```ts
// One statement for all of `ids`, not one `select count(*)` per post.
import { database, entity, integer, uuid } from '@ultimat3/entity';

const posts = entity('posts', {
  tenant: 'orgId',
  columns: { id: uuid().primaryKey(), orgId: uuid(), likeCount: integer().default(0) },
});
const likes = entity('likes', {
  tenant: 'orgId',
  columns: { id: uuid().primaryKey(), orgId: uuid(), postId: uuid() },
});
const db = database({ likes, posts });
declare const orgId: string;
declare const ids: readonly string[];

const counts = await db.likes.where({ orgId }).andWhere('postId', 'in', ids).countBy('postId');
for (const id of ids) await db.posts.update(id, { likeCount: counts.get(id) ?? 0 });
```

A `ReadonlyMap` keyed by the column's own values and typed from the row, so `counts.get(postId)` is
a `number | undefined` — and the `undefined` is load-bearing.

| Property | Behavior |
|---|---|
| Counts | the whole predicate, exactly as `count()` does: the chain's filters, its tenancy and its soft-delete visibility are in the statement. `limit()` and `after()` bound a page, never a count |
| A value nothing matched | absent, never `0`. That is what `group by` returns, and it is what tells "none" apart from "never asked" — the default is the caller's `?? 0` |
| NULL | one group, keyed `null`, in both drivers: a property a row never carried is read as `null`, so it lands where Postgres puts its NULL rows. `0`, `''` and `false` stay the values they are |
| Order | biggest group first, ties by the value — numbers and bigints numerically, everything else by its text — and `null` last. Applied after the rows are in, not in the statement: a hash aggregate returns groups in whatever order it built them, so an `order by` there would let the two drivers disagree about a result they agree on |
| Groupable columns | `uuid`, `text`, `char`, `boolean`, `integer`, `bigint`. A timestamp, a `jsonb` or a `money` column is `X_INVARIANT_VIOLATED`, whose `fix` names a column of that entity that *is* groupable — a `Map` compares a non-primitive key by identity, so such a map could only ever answer `undefined` |
| More than 1000 groups | `X_INVARIANT_VIOLATED`, never a truncated map: the statement asks for one group past the bound, exactly as a page reads one row past its limit, and the `fix` spells the `andWhere('<column>', 'in', <values>)` that bounds it. A map that lost its tail reads like a complete one, and recounting from it writes the wrong number to every row it missed |
| Statement | `select "post_id" as group_value, count(*) as group_count … group by "post_id"` — both names are fixed aliases, so an entity may still declare a column called `count`, and the grouped value is re-parsed by the column that declared it |
| Tenancy | the plan's, as everywhere else: an unscoped chain on a tenant-scoped entity is `X_TENANCY_UNSCOPED`, never a count across tenants |

`countBy` is a terminal on the chain that already exists, over exactly the rows `count()` counts.
Grouping by several columns, or measuring more than a count per group, is
[`aggregateBy`](#several-measures-per-group-one-statement).

### A filtered count and several measures, one statement

`countBy(column, { where })` counts only the rows that satisfy `where` in each group, and
`aggregate({ name: measure })` answers several measures at once, each with its own filter —
`count(*) filter (where …)`, `As of 2026-11`:

```ts
import { database, entity, money, text, uuid } from '@ultimat3/entity';

const posts = entity('posts', {
  columns: { id: uuid().primaryKey(), orgId: uuid().tenant(), authorId: uuid(), status: text() },
});
const orders = entity('orders', {
  columns: { id: uuid().primaryKey(), orgId: uuid().tenant(), status: text(), total: money() },
});
const db = database({ posts, orders });

// Every author the chain matched, with 0 for one who has published nothing.
export const publishedPerAuthor = (orgId: string) =>
  db.posts.where({ orgId }).countBy('authorId', { where: [['status', 'eq', 'published']] });

// { all: number, paid: number, revenue: MoneyValue | null } in one statement.
export const orderTile = (orgId: string) =>
  db.orders.where({ orgId }).aggregate({
    all: { fn: 'count' },
    paid: { fn: 'count', where: [['status', 'eq', 'paid']] },
    revenue: { fn: 'sum', column: 'total', where: [['status', 'eq', 'paid']] },
  });
```

| Property | Behavior |
|---|---|
| `where` | `andWhere`'s three arguments as a tuple, per filter; narrows that measure only, inside the rows the chain matched (filters, tenancy, soft delete) |
| `countBy` with `where` | a group the chain matched but no row satisfies is present with `0` — what tells it from `andWhere(…).countBy(col)`, where it is absent |
| Measures | `fn` is `'count'` (no `column`: `count(*)`; with one, its non-null values), `'countDistinct'` (that column's different values, NULL being none; the kinds `countBy` takes; `As of 2026-12`), `'sum'`, `'avg'`, `'min'`, `'max'`. At most `MAX_MEASURES` (32) |
| Answers | a `count` or a `countDistinct` a number, `0` over no rows; the rest exactly what `sum()`/`avg()`/`min()`/`max()` answer — decimal text, money a `MoneyValue`, `null` over no rows. Never a float |
| Refused | before any row is read, `X_AGGREGATE_UNSUPPORTED`: an unknown function, an undeclared column or filter column, a kind with no aggregate, `avg` over money, no measures or more than 32. Two currencies under one money `sum`, or two scales of one: `X_AGGREGATE_MIXED_CURRENCY`. An amount stating its currency's own scale (`{ minor: 500, currency: 'USD', scale: 2 }`) is the same as one stating none (`As of 2026-12`) |
| Drivers | one statement on Postgres and memory. A `defineDriver` store composes both from the capabilities it already declares (`aggregate:countBy`, `aggregate:<fn>`): several store calls, the same answer. A hand-written `Repo` without `aggregates` answers `aggregate()` with `X_AGGREGATE_UNSUPPORTED` |

### Several measures per group, one statement

`aggregateBy(columns, measures, { bucket })` is `aggregate` once per group: `group by` any number of
columns, and a span of time beside them, `As of 2026-12`.

```ts
import { database, entity, enumerated, money, timestamp, uuid } from '@ultimat3/entity';

const payments = entity('payments', {
  columns: {
    id: uuid().primaryKey(),
    orgId: uuid().tenant(),
    buyerId: uuid(),
    method: enumerated(['card', 'bank']).nullable(),
    status: enumerated(['open', 'paid']),
    amount: money(),
    createdAt: timestamp().defaultNow(),
  },
});
const db = database({ payments });

// [{ method: 'card', status: 'paid', n: 12, buyers: 9, last: Date }, …]
export const byMethod = (orgId: string) =>
  db.payments.where({ orgId }).aggregateBy(['method', 'status'], {
    n: { fn: 'count' },
    buyers: { fn: 'countDistinct', column: 'buyerId' },
    last: { fn: 'max', column: 'createdAt' },
  });

// [{ bucket: Date, 'amount.currency': 'EUR', gross: MoneyValue | null }, …]: a day and a currency each
export const grossPerDay = (orgId: string, from: Date, timeZone: string) =>
  db.payments
    .where({ orgId, status: 'paid' })
    .andWhere('createdAt', 'gte', from)
    .aggregateBy(
      ['amount.currency'],
      { gross: { fn: 'sum', column: 'amount' } },
      { bucket: { on: 'createdAt', unit: 'day', timeZone } },
    );
```

| Property | Behavior |
|---|---|
| Rows | one plain object per group that holds rows: the columns, then the measures, each typed. A combination no row has is absent. A column the type cannot be sure was asked for, `[key]` with a `key` of two names or an array built elsewhere, is optional on the row |
| Columns | `uuid`, `text`, `char`, `enumerated`, `boolean`, `integer`, `bigint`, `date`, and a money column's `'<amount>.currency'`, which turns a sum over several currencies into one answer per currency. An instant is `{ bucket }`; a `decimal`, a `json()` or a whole amount is `X_AGGREGATE_UNSUPPORTED` |
| Measures | [`aggregate`'s](#a-filtered-count-and-several-measures-one-statement), filters included. A measure may not have the name of a column it is grouped by |
| `bucket` | [`series`'](#a-count-per-day-is-a-series) `on`, `unit` and `timeZone`, answered as `row.bucket`. A row with no instant is in no bucket. With one, `columns` may be `[]` |
| Order | by bucket, then by the columns in the order given, `null` last; numbers as numbers |
| More than 1000 groups | `X_INVARIANT_VIOLATED`, never truncated |
| Drivers | Postgres and memory. A `defineDriver` store or a hand-written `Repo` without it answers `X_AGGREGATE_UNSUPPORTED` |

## A count per day is a series

A chart is a count per bucket of time, in a person's zone. One statement, under every guard the
chain applies, `As of 2026-11`:

```ts
import { database, entity, timestamp, uuid } from '@ultimat3/entity';

const likes = entity('likes', {
  columns: { id: uuid().primaryKey(), orgId: uuid().tenant(), createdAt: timestamp() },
});
const db = database({ likes });

// [{ bucket: Date, value: number }, …] ascending; `{ sum: 'amount' }` sums instead.
export const likesPerDay = (orgId: string, from: Date, timeZone: string) =>
  db.likes
    .where({ orgId })
    .andWhere('createdAt', 'gte', from)
    .series({ on: 'createdAt', unit: 'day', timeZone, value: 'count' });
```

| Property | Behavior |
|---|---|
| Zone | required by the type, an IANA name (`X_ENTITY_SERIES_INVALID` for `'+09:00'` or an unknown one). The statement is `date_trunc(unit, col, zone)` with the zone bound — never the session's. 23:30 UTC is the next day in Tokyo; a spring-forward day has 23 hourly buckets |
| Units | `minute`, `hour`, `day`, `week` (from Monday, as `date_trunc`), `month`. Closed |
| `minute`/`hour` | keep the instant's own offset: the repeated hour of a fall-back day is two buckets, and `Asia/Kolkata`'s hour starts at :30 UTC |
| `day`/`week`/`month` | local midnight, resolved afresh: a midnight that never happens reads at the offset before the jump, one that happens twice at the offset after it — measured on Postgres 18 and matched by the memory driver (`time-bucket.ts`) |
| `value` | `'count'` (a `number`) or `{ sum: column }` — decimal text, or a `MoneyValue`, exactly as `sum()`; one currency across the whole series |
| A bucket with no rows | absent — the range is the caller's to fill |
| A row with no instant | in no bucket |
| More than 1000 buckets | `X_ENTITY_SERIES_INVALID`, never truncated: bound the range or widen the unit |
| A hand-written `Repo` | `series` is optional on it; the chain answers `X_ENTITY_SERIES_UNSUPPORTED` |

A recomputed report table is `rollup()` over this read ([Jobs and workflows](Jobs-And-Workflows#rollups-and-materialized-views)).

## Writing many rows is one statement

The sections above make a read loop stop being N statements. A loop of `insert()` calls is
the same defect on the write side, and `insertAll`/`upsertAll` are its answer, `As of 2026-08`. Each
call is all or nothing, `As of 2026-11-02`:

```ts
import { database, entity, text, uuid } from '@ultimat3/entity';

const likes = entity('likes', {
  tenant: 'orgId',
  columns: { id: uuid().primaryKey(), orgId: uuid(), postId: uuid(), memberId: uuid() },
  indexes: [{ on: ['orgId', 'postId', 'memberId'], unique: true }],
});
const tags = entity('tags', {
  tenant: 'orgId',
  columns: { id: uuid().primaryKey(), orgId: uuid(), name: text() },
});
const counters = entity('counters', {
  tenant: 'orgId',
  columns: { id: uuid().primaryKey(), orgId: uuid(), day: text() },
  indexes: [{ on: ['orgId', 'day'], unique: true }],
});
const db = database({ counters, likes, tags });
declare const orgId: string;
declare const names: readonly string[];
declare const likeRows: readonly { orgId: string; postId: string; memberId: string }[];
declare const counterRows: readonly { orgId: string; day: string }[];

await db.tags.insertAll(names.map((name) => ({ orgId, name })));   // one statement, n rows

await db.likes.upsertAll(likeRows, {                              // insert, or leave what is there
  onConflict: ['orgId', 'postId', 'memberId'],
  onMatch: 'nothing',
});

await db.counters.upsertAll(counterRows, { onConflict: ['orgId', 'day'] });   // insert, or overwrite
```

Rows are `Insertable` and go through `$parse` exactly as one row does, so declared defaults are
filled here rather than by the caller; `upsertAll` also stamps `onUpdateNow()` columns through the
same `touch()` `update(id, patch)` uses, because an upsert that lands on a stored row *is* an
update. Both resolve with **the rows this call wrote**, in order — under `onMatch: 'nothing'` a row
already stored is skipped and absent, which is how a caller counts what it actually inserted.

| Property | Behavior |
|---|---|
| One builder | every insert in the framework compiles through the same function, so `insertAll([row])` is the text `insert(row)` always produced. There is no second insert path to drift |
| What a collision writes | every column the batch's rows **named** (defaults `$parse` fills reach a new row only, so an unnamed `createdAt` or `label` keeps its stored value; `onUpdateNow()` columns move), minus the conflict target (how the row was found), minus the primary key (where it lives) and minus the soft-delete stamp (whether the row is there at all). Moving either of the first two moves a row nobody asked to move, and every foreign key pointing at that id misses it |
| A soft-deleted row it lands on | stays deleted, and takes the batch's other columns. A stamped row still occupies its conflict target — that unique index is not partial — so writing `deletedAt` from the incoming row would bring back a row the app deleted, which is the resurrection `update()` and `updateAll()` refuse by carrying `deleted_at is null`. `insertAll` is unaffected: a row that collides with nothing writes the stamp it carries |
| Conflict target | properties of a **declared** unique constraint — the primary key, a `unique()` column, an `indexes: [{ on, unique: true }]` entry, or an `invariant(name, c.unique([…]))`. Anything else is `X_INVARIANT_VIOLATED` here rather than `42P10` from the server |
| Tenancy | on a tenant-scoped entity, `onMatch: 'update'` requires the tenant column *inside* the conflict target, else `X_TENANCY_UNSCOPED`: an upsert builds no read plan, so a target that omits it matches another tenant's row and rewrites it. `'nothing'` is allowed — it writes nothing to a row it does not own |
| A batch repeating itself | two rows with one conflict target under `'update'` is refused: Postgres answers that statement `ON CONFLICT DO UPDATE command cannot affect row a second time`, so it cannot pass in memory either |
| Uneven batches | under `'update'` every row names the same columns — `excluded.<column>` for a row that omitted one is that column's *default*, not the stored value. `insertAll` and `'nothing'` accept an uneven batch and render `default` in the missing cell. A property present with `undefined` is absent here as in every write: refused beside a row writing a value, and left out of the set list when no row writes one |
| Nulls | a null in the conflict target collides with nothing, in both drivers — a Postgres unique index is `NULLS DISTINCT` |
| Size | past 65535 bind parameters the batch is several statements inside one transaction (a savepoint inside an open `withTransaction`), never one the server refuses. A failure in any chunk leaves no row of the batch, in both drivers; one chunk stays one autocommit statement, no `BEGIN`. Partial progress is yours to ask for: split the batch and call once per part |

### A count instead of the rows

`{ returning: false }` on `insertAll` or `upsertAll` resolves with how many rows were written: no
`returning *`, nothing decoded. The same chunks, judging and atomicity as the returning form.
`As of 2026-11`:

```ts
import { database, entity, integer, text, uuid } from '@ultimat3/entity';

const events = entity('events', {
  columns: { id: uuid().primaryKey(), orgId: uuid().tenant(), name: text({ max: 80 }) },
});
const counters = entity('counters', {
  columns: {
    id: uuid().primaryKey(),
    orgId: uuid().tenant(),
    day: text({ max: 10 }),
    total: integer(),
  },
  indexes: [{ on: ['orgId', 'day'], unique: true }],
});
const db = database({ events, counters });

export const record = async (orgId: string, names: readonly string[]): Promise<number> =>
  db.events.insertAll(
    names.map((name) => ({ orgId, name })),
    { returning: false },
  );

export const tally = async (orgId: string, days: readonly string[]): Promise<number> =>
  db.counters.upsertAll(
    days.map((day) => ({ orgId, day, total: 1 })),
    { onConflict: ['orgId', 'day'], returning: false },
  );
```

While an external search index or an `entity.row` subscriber needs the rows, the count form runs as
its returning counterpart and still resolves with the count.

### A bulk load is `copyAll`

`db.<table>.copyAll(rows)` sends one `COPY … FROM STDIN`: all or nothing, resolves with the count.
Rows are parsed, sealed, tenant-checked and judged exactly as `insertAll` judges them. `As of 2026-11`:

| Property | Behavior |
|---|---|
| Columns | every row names the same columns, else `X_INVARIANT_VIOLATED`: COPY has one column list and no per-row `default` cell. Refused on every driver |
| Collisions | none handled: a duplicate refuses the whole load. `upsertAll` is the call that tolerates one |
| Where it is COPY | `postgresDriver()`, on a client with `copyIn` (`canCopyIn`, `@ultimat3/db`). Inside `withTransaction` it is that transaction's; under the replica router, the primary's |
| Where it is `insertAll` | memory, a `defineDriver` store, row-security settings installed (a copy would skip the tenant `BEGIN`), a client with no `copyIn` — insert statements, no `returning`. While a search index or an `entity.row` subscriber listens: `insert … returning *` |
| Measured | as of 2026-11, 100k rows × 4 columns through the typed handle, Postgres 17 on loopback, Bun 1.4.4, median of 5 at load 13–15: `copyAll` 1,073 ms, `insertAll({ returning: false })` 2,778 ms, `insertAll` 2,880 ms |

### A filtered write is a chain terminal

`.updateAll(patch)` and `.deleteAll()` end any read chain: one statement over exactly the rows the
same chain's `.all()` would read, every operator included. `As of 2026-11`:

```ts
import { database, entity, enumerated, timestamp, uuid } from '@ultimat3/entity';

const likes = entity('likes', {
  columns: { id: uuid().primaryKey(), orgId: uuid().tenant(), postId: uuid(), userId: uuid() },
});
const posts = entity('posts', {
  columns: {
    id: uuid().primaryKey(),
    orgId: uuid().tenant(),
    authorId: uuid(),
    status: enumerated(['draft', 'live']),
    publishedAt: timestamp().nullable(),
  },
});
const db = database({ likes, posts });

// One statement each; resolves with how many rows it reached.
export const unlike = (postId: string, userIds: readonly string[]): Promise<number> =>
  db.likes.where({ postId }).andWhere('userId', 'in', userIds).deleteAll();

export const parkUnpublished = (authorId: string): Promise<number> =>
  db.posts.where({ authorId }).andWhere('publishedAt', 'is-null').updateAll({ status: 'draft' });
```

| Property | Behavior |
|---|---|
| One way | a chain's `updateAll(patch)` / `deleteAll()` is the typed handle's one filtered write — `updateWhere`/`deleteWhere` went in 32.0.0. One plan (`write-where.ts`): tenancy, soft-delete reach, invariant judging, `onUpdateNow()`, sealing, the search mirror and the `entity.bulk` report |
| Unbounded | no predicate is `X_WRITE_UNFILTERED`. So is a chain predicate whose value is `undefined` — dropped, it would widen the write to everything the rest of the chain matches; `.andWhere('<col>', 'is-null')` is SQL NULL. |
| No page | `limit()`, `after()` and `search()` on a write chain are `X_INVARIANT_VIOLATED`: a write reaches every match, and a search index answers a bounded sample of ids. `orderBy`, `select` and `preload` are ignored |
| Sealed columns | on a chain, a lookup column matched as a read matches it; a null test passes; any other predicate on a sealed column is refused. In `updateWhereReturning`'s filter every sealed column is refused, lookup included |
| Judged rows | a rule only the app can judge (`sql: null`) is judged on a filtered write's rows only when the patch sets a column it reads (by physical name; a declared version lock counts as set, a rule naming no column always). Otherwise the stored row keeps the verdict it was given when written, and the write takes its unjudged path: `updateAll` answers a count, `updateWhereReturning` the rows it wrote. On Postgres, `As of 2026-11`: such a write sends `update …` alone (a non-keyed `updateWhereReturning` still counts first and bounds its rows in a transaction, and a write under a search mirror counts to bound the rows it hands over); one that sets a judged column sends `select count(*)` (skipped when the filter names the whole primary key with `eq`), then `update … returning *` in its own transaction (a savepoint inside an open one), so a refused row rolls back. A soft delete is the same: its stamp is judged only by a rule reading `deletedAt`. Memory and `defineDriver` stores judge the same rules (`entityDriverConformance`). `update(id, patch)` and `updateMany` still judge every rule |
| The rows back | `updateWhereReturning(filter, patch)` is an equality-filtered `updateAll` resolving `readonly Row[]`: on Postgres one `update … returning *` decides, with no explicit lock, and `[]` is nothing matched. It takes the equality filter, not a chain, and `updateAll`'s guards: a sealed column in that filter is `X_ENTITY_SEALED_PREDICATE`, a lookup column included (the row above is a chain's). On Postgres a `count(*)` goes first unless the filter names the whole primary key; a count past `MAX_ASSERTED_ROWS` is refused (`X_INVARIANT_VIOLATED`). A transaction rolls back if concurrent changes increase the result past that bound. A `defineDriver` store with `updateChecked` can return rows for unversioned entities. A count-only store refuses before writing. On a hand-written `Repo` it is optional: absent, the call is refused with nothing written |

### A counter is `increment(n)`

```ts
import { database, entity, increment, integer, text, uuid } from '@ultimat3/entity';

const MAX_FAILURES = 5;
const endpoints = entity('endpoints', {
  columns: {
    id: uuid().primaryKey(),
    orgId: uuid().tenant(),
    state: text({ max: 10 }).default('active'),
    consecutiveFailures: integer().default(0),
  },
});
const db = database({ endpoints });

// One statement each: "c" = "c" + $1 on Postgres, so concurrent failures all land.
export const failed = async (id: string): Promise<number> => {
  await db.endpoints.where({ id }).updateAll({ consecutiveFailures: increment(1) });
  return db.endpoints
    .where({ id, state: 'active' })
    .andWhere('consecutiveFailures', 'gte', MAX_FAILURES)
    .updateAll({ state: 'disabled' }); // the rule is a plain filter on the same row
};
export const delivered = (id: string): Promise<number> =>
  db.endpoints.where({ id }).updateAll({ consecutiveFailures: 0 }); // the reset is a value
```

| Property | Behavior |
|---|---|
| Where it applies | a chain's `updateAll`, `update(id, patch)`, `updateWhereReturning`. A filter, `insert`, `upsertAll` and `updateMany` take none: a type error, and at runtime `X_INVARIANT_VIOLATED` |
| Which column | a NOT NULL `integer()` that is not a key or the tenant. Two checks: the TYPE screens the row value — `RowUpdate<Row>` takes `increment()` on any column whose value is exactly `number` (a nullable one is excluded because `NULL + n` stays NULL); the RUNTIME screens the column — `$parsePatch` reads its metadata. So an integer primary key, the tenant column and a non-`integer()` column with a numeric value (`json(t.number)`, a `jsonb`) all type-check and are refused at runtime: `X_INVARIANT_VIOLATED`, before any statement |
| The step | a whole number in the int4 range, negative counts down (`X_INVARIANT_VIOLATED` otherwise). A look-alike `{ by: 1 }` from a request body is a value, never an increment |
| Atomic | Postgres: one `update … set "c" = "c" + $n`, so N concurrent increments land as N. Memory: resolved in the same synchronous merge. `defineDriver`: one store write per row, conditioned on the counter as read; a miss re-reads, bounded, then `X_DB_SERIALIZATION_FAILURE` |
| Guards | every `updateAll` guard holds: tenancy, soft delete, the CHECK and app-only invariants judged on the incremented row, the version column still bumps. Past int4 is `X_DB_STATEMENT_FAILED` (`22003`) on every driver, nothing written |
| The rows back | `updateWhereReturning` and `update(id)` answer the rows as stored, increment applied |

### A different value per row is `updateMany`

`db.<table>.updateMany([{ id, patch }])` writes each row its own patch: one tenant-scoped
`update … from (select …)` per bind-count chunk, resolving with how many rows were written.
A chunk is ⌊(65,535 − the scope's binds) / (columns + 1)⌋ rows, so 1,000 one-column patches are one statement (`pg-update-many-sql.test.ts`). `As of 2026-11`:

```ts
import { database, entity, integer, uuid } from '@ultimat3/entity';

const posts = entity('posts', {
  columns: { id: uuid().primaryKey(), orgId: uuid().tenant(), rank: integer() },
});
const db = database({ posts });

// Each row its own rank, one statement: resolves with how many rows were written.
export const rerank = (ranked: readonly { id: string; rank: number }[]): Promise<number> =>
  db.posts.updateMany(ranked.map(({ id, rank }) => ({ id, patch: { rank } })));
```

| Property | Behavior |
|---|---|
| Shape | every patch names the same columns, each id appears once, a single-column primary key: else `X_INVARIANT_VIOLATED`. An empty patch is `X_PATCH_EMPTY` |
| Missing rows | an absent, soft-deleted or other tenant's id is neither written nor counted, never `X_NOT_FOUND` — `updateAll`'s semantics |
| Atomicity | on Postgres one chunk is one autocommit statement; several chunks, or a JS-only invariant, run in one transaction. Memory and a `defineDriver` store judge the batch whole (tenant, invariants, uniques) before a row lands; a `defineDriver` store gets one `update` per row, and a store refusal part way writes the moved rows back |
| Typing | the source rows are typed from the table (`select … where false union all select $…`): `values (…)` binds as text and Postgres refuses `uuid = text` |
| Reports | `entity.bulk`, as `updateAll` |
| A hand-written `Repo` | `updateMany`, `copyAll`, `insertAllCount` and `upsertAllCount` are optional on it. Absent, the typed handle sends one `Repo.updateWhere` per row, and `insertAll(…)` / `upsertAll(…)` counted |

The composite unique index the tenancy rule requires is emitted correctly since 2.0.0 — declare it
on the entity and generate. Through 1.2.0 `indexes: [{ on: ['orgId','createdAt'] }]` emitted one
mangled name (`("org_id_created_at")`) and the SQL would not apply, so an app pinned there writes
that `create unique index` by hand.

## Seeding

A seed is the fixture graph, written once and **replayed anywhere**: run it twice and the second
run writes nothing and raises nothing. `x db seed [<name>]` applies it; `defineSeed` declares it,
in `packages/<pkg>/seeds/<name>.ts` or `packages/<pkg>/src/seed.ts` — the two places `x db seed`
looks.

```ts
import { defineSeed, entity, integer, text, uuid } from '@ultimat3/entity';

const plans = entity('plans', {
  columns: { id: uuid().primaryKey(), code: text(), currency: text(), monthly: integer() },
});
const orgs = entity('orgs', { columns: { id: uuid().primaryKey(), slug: text(), name: text() } });
const reports = entity('reports', { columns: { id: uuid().primaryKey(), slug: text() } });
declare const monthly: number;
declare const generated: readonly { id: string; slug: string }[];

export const dev = defineSeed('dev', async ({ insert, upsert, exists, id }) => {
  // The table owns the id, so the NATURAL key is the only key: insert, or update what is there.
  await upsert(plans, { by: ['code', 'currency'] }, { code: 'team', currency: 'EUR', monthly });

  // The SEED owns the id, so a replay finds its own rows: `id('org:acme')` is a uuid v5 of the
  // label — the same value on every machine, in CI and in the container.
  await insert(orgs, [{ id: id('org:acme'), slug: 'acme', name: 'Acme Editorial' }]);

  // Bulk volume data has no natural key worth upserting ten thousand rows against. The unit of
  // idempotency is the FILE, and the guard is a sentinel.
  if (await exists(reports)) return;
  await insert(reports, generated);
});
```

| Verb | Use it when | What a replay does |
|---|---|---|
| `insert(entity, rows)` | the seed chose the ids (`id('label')`) | one `on conflict … do nothing` statement per call — a stored row is left exactly as it is, and counted `skipped` |
| `upsert(entity, { by }, values)` | the table owns the id and a natural key identifies the row | reads first so an unchanged row answers `'skipped'` with no statement, then one `on conflict … do update` — never a read-decide-write race between two containers booting at once |
| `exists(entity, where?)` / `count(entity, where?)` | volume data, where the file is the unit | the sentinel returns early and nothing is written |
| `deleteWhere(entity, where)` | a scoped wipe before a regenerate | **refused on a soft-deleting entity** — see the trap below |

Rows go through `entity.$parse` and the invariants either way, so a seed is a test of the schema as
well as data for one.

| Rule | Detail |
|---|---|
| Tier | `reference` ships to production through this same command; `dev` is fixture data and is the default. `x db seed` runs `reference` alone under `ULTIMATE_ENV=production` — naming `--tier dev` (or `ULTIMATE_SEED_TIER=dev`) is both the selection and the consent → [CLI reference](CLI-Reference-Data#x-db) |
| Transaction | one per seed, never one around the run: a seed that throws must not roll back the seeds that already landed. Two seeds at once on one database take turns, `As of 2026-12`: each holds one lock from its first write to its commit, so neither waits for a row of the other while the other waits for it. An `upsert` of a row that is already as asked takes no lock. In a transaction of your own, seed first, then write: one that wrote before it seeds can wait for a seed that waits for its row, and Postgres ends one of the two after `deadlock_timeout`, `X_DB_SERIALIZATION_FAILURE`, with nothing written twice; `withTransaction(fn, { retry: 3 })` runs it again. On the memory driver whole runs take turns, dry ones included, since nothing there keeps one from reading another's half; a seed that runs another goes on in its own turn. In a Postgres transaction the first row of a key with a `null` needs READ COMMITTED; at a stricter level it is `X_INVARIANT_VIOLATED` |
| A `null` in `by` | in a NOT NULL `json()` column it is the JSON `null`, a value like any other. Elsewhere it is SQL NULL: the row for every region (`region: null`) is found and updated like any other, by its primary key: `on conflict` never matches a `null`. Where two live rows hold the key, the one with the lowest id is kept up to date, and `entity.seed.two_rows` names both in the log, with the call that removes the other; 34.0.0 refuses such a seed. A soft-deleted row is no second one, and where it has the lowest id the seed leaves every row of that key as it is, without a warning. Two containers that insert the FIRST such row at once leave one; only a hand-written driver without `lockKey` can still leave two |
| `createdAt` | an `upsert` that lands on a stored row does **not** overwrite it. A replay must not move when a row first arrived; `preserve: [...]` names other columns to spare |
| Tenancy | `upsert` on a tenant-scoped entity needs the tenant column inside `by`, else `X_TENANCY_UNSCOPED` — the same rule `upsertAll` carries. `insert` has no such requirement: `do nothing` writes nothing to a row it does not own |
| Generated key | `insert` refuses a row that leaves a `uuid().primaryKey()` unnamed. `$parse` would fill it with a fresh uuid, the conflict target would match nothing, and run five would leave five copies — the one duplication nothing else can see |
| `now` | one instant per run, so every row a bulk pass stamps carries the same timestamp |
| `metrics` | `{ inserted, updated, skipped }`, returned by `run()` and reported per seed by `x db seed --json` |

**The soft-delete trap, and why `deleteWhere` refuses.** Deleting a seeded row on a soft-deleting
entity *stamps* it rather than removing it. The stamped row still occupies its unique key — that
index is not partial — and `upsertPlan` spares the soft-delete column on purpose, so no replay can
clear the stamp: the rows are invisible to every read and no re-seed brings them back. A wipe-then-
replay that looked idempotent left a demo's feed permanently empty. Inside a seed the call is
therefore `X_INVARIANT_VIOLATED` naming `x db reset`, which is the only wipe such an entity has.

**A generated seed follows ownership, not just the tenant column.** `x db seed --generate` and the
exercise pass write `@ultimat3/testing`'s `seedGraph`: a table with no tenant column whose
references reach a tenant-owned one — and no `shared` reason — gets its rows per tenant, each under
its own tenant's parent, so the tenant proof has a row of each org to attack through. A `shared`
entity is seeded once and is not walked through ([A whole graph](Testing#a-whole-graph-seedgraph)).

## Column types

The blessed set is a decision the framework made for a table it was going to create. The wide set
is the shape a table already has, `As of 2026-08`.

| Builder | Postgres | Row type |
|---|---|---|
| `uuid()`, `uuid<PostId>()` | `uuid` | `string`, branded if declared. `.primaryKey()` generates a v7 when omitted |
| `text({ max })` · `integer()` · `boolean()` · `url()` | `text` · `integer` · `boolean` · `text` + CHECK | `string` / `number` / `boolean` |
| `enumerated(v)` · `tz(zones)` · `locale(tags)` | `text` + CHECK | the union of the declared values |
| `timestamp()` | `timestamptz` | `Date` — an instant, stored UTC |
| `money()` | `<n>_minor bigint` + `<n>_currency char(3)` + `<n>_scale integer null` | `MoneyValue` |
| `json(schema)` | `jsonb` | whatever the schema infers. The schema is **required** — a `json()` returning `unknown` is an `any` hole, and the value arrives from the database as often as from a caller. `null` in a NOT NULL `json()` column is the JSON value — the schema judges it (`t.nullable(…)` admits it) and it is stored as `'null'::jsonb`; in a `.nullable()` column `null` is SQL NULL, the clear `is-null` matches |
| `decimal({ precision, scale })` | `numeric(p, s)` | `string`, the exact digits. A value with more decimal places than the column stores is refused, not rounded |
| `date()` | `date` | `PlainDate` — a calendar date, no time, no zone |
| `bigint()` | `bigint` | `string`. A JS `bigint` is what `JSON.stringify` throws on and a `number` loses digits past 2^53, which is where a legacy `int8` key lives |
| `bytes()` | `bytea` | `Uint8Array`, normalised across both drivers |
| `arrayOf(column)` | `<element>[]` | `readonly T[]`, each member parsed by the element column. Elements: `uuid`, `text` (and `url`, `enumerated`, `tz`, `locale`), `integer`, `boolean`, `timestamp`, `decimal`, `date`, `bigint`, each optionally `.nullable()`. The row is the same on both drivers: a driver that returns an array as its text literal (`Bun.SQL` does for `uuid[]`) is read by the column's declaration |

**Text Postgres stores as written.** `text()` and `url()` refuse a string carrying U+0000
(`X_INVARIANT_VIOLATED`, `column.format`; SQLSTATE 22021 otherwise). Half a surrogate pair,
`title.slice(0, 80)` through an emoji, is stored as U+FFFD by both drivers, and a filter looks it up
so. Each is logged once per column (`entity.text.half_character`); 34.0.0 refuses the value and finds
no row by the filter. Cut by character:
`[...title].slice(0, 80).join('')`. `t.string` refuses both at the wire first, as a 400.

Chain: `.primaryKey()` · `.nullable()` · `.unique()` · `.default(v)` · `.defaultNow()` ·
`.onUpdateNow()` · `.references(() => other.id, { onDelete })` · `.tenant()` · `.column(name)` ·
`.searchable(weight?)` on `text()` · `.personalData(kind)` ·
`.sealed()` on `text()` — [Sealed columns](#sealed-columns) · `.collate('C')` on `text()` — [below](#code-point-collation).

### Code-point collation

`text().collate('C')` declares `collate "C"`, `As of 31.11.0`: the column orders and compares by
code point — the order the memory driver and a live window's matcher already keep. Without it
Postgres orders by the database's collation (`en_US.utf8`: `apple` before `Banana`), which is why a
live query ordered by such a column logs `query.live.order_collation`
([Queries](Queries-And-Live-Queries#live-true-requires-deterministic-bounded-sql)).

```ts
import { entity, text, uuid } from '@ultimat3/entity';

export const tags = entity('tags', {
  columns: {
    id: uuid().primaryKey(),
    name: text({ max: 40 }).collate('C'), // a live list may .orderBy('name')
  },
});
```

| Rule | Where |
|---|---|
| `'C'` is the only collation a column may declare; another is `X_INVARIANT_VIOLATED` at `entity()` | `packages/entity/src/sealed-column.ts` (`declaredCollation`) |
| only `text()` has `.collate()`; `enumerated()`, `url()`, `tz()`, `locale()` store text and do not | `TextColumn` in `packages/entity/src/types.ts` |
| `x db gen` writes `collate "C"` after the type on `create table` and `add column`; declaring or dropping it on an existing column is one in-place `alter column … type text collate "C"` (or `"default"`), its reverse in `down`; a retype restates it, since Postgres resets a collation on a type change | `packages/db/src/generate-collation.test.ts` |
| the snapshot records `collation` only when declared, so no existing snapshot moves | same |
| drift does not read a live column's collation, as it reads no column type: a hand-set collation is not reported | `packages/db/README.md`, "A declared collation" |

Declaring it changes the visible order of every read of that column, not only the live one. On an
existing table the `alter` is Postgres' `alter column … type`: an `ACCESS EXCLUSIVE` lock while every
index on the column is rebuilt. `X_MIGRATION_LOCK_HEAVY` does not flag it — a large table wants a
quiet window.

**A date is not an instant.** `effective_on` is the date a rate applies, not a moment; stored as a
`timestamptz` it is a different date on either side of midnight for half the planet. `PlainDate`
(`@ultimat3/time`) is a branded `YYYY-MM-DD` string — it sorts chronologically because it sorts
lexicographically, round-trips through JSON as itself, and is the literal Postgres accepts. The
framework's "never a date without an IANA zone" rule is about instants: a calendar date needs no
zone because it names no instant.

## Sealed columns

A credential column is `text().sealed()`. The row reads `string`; the database holds ciphertext.

```ts
import { database, entity, text, uuid } from '@ultimat3/entity';

export const connections = entity('connections', {
  columns: {
    id: uuid().primaryKey(),
    orgId: uuid().tenant(),
    password: text({ max: 200 }).sealed(),               // opaque
    email: text().sealed({ lookup: true }).unique(),     // equality only
  },
});

const db = database({ connections });
declare const email: string;

const row = await db.connections.where({ email }).one();  // found by the stored string
row?.password;                                            // the plaintext, on the server
```

| Fact | |
|---|---|
| Builder | `text()` only; `.sealed()` reads the same before or after `.nullable()`, `.unique()`, `.column()` |
| Stored | `x1.<keyId>.<iv>.<ciphertext+tag>` in a plain `text` column — no new SQL type, and `x db gen` writes no migration for sealing a `text()` with no `max`. A `max` is checked against the plaintext and its CHECK is dropped |
| Key | the master key `x secrets` manages; purpose `entity:<table>.<column>`, derived |
| Drivers | memory and Postgres both seal |
| Manifest | `x.manifest.json` lists the column as `"sealed": "opaque"` or `"lookup"` |

**A sealed property is server-only.** On every row a repository answers it is an own, readable,
writable property that is **not enumerable**: `row.password` is the plaintext, and nothing that
walks the row sees it. `As of 2026-10`.

| Reads it | Does not |
|---|---|
| `row.password`, `const { password } = row`, `'password' in row` | `JSON.stringify(row)`, `{ ...row }`, `Object.keys` / `entries` / `assign`, `structuredClone(row)` |
| `update(id, row)` — the row passed back whole | the logger, an error's `meta`, an island's props, a cache tier, a job's stored input and step output |
| `console.log(row)` / `Bun.inspect(row)` — Bun prints own properties, enumerable or not | — log through `logger`, never `console`, on a path that holds one |

| Leaves the server through | Sealed column |
|---|---|
| `entity.$schema` as an `output` — HTTP, the typed client, MCP, a job result | absent, in the schema and the value |
| an `output` that is not the entity's schema (`t.record(…)`, a hand-written Standard Schema) | absent — the row enumerates none |
| a `query`'s rows — HTTP list, `Page`, `single: true`, the record envelope's `data`, the MCP read, a `cache:` entry | absent — a query has no output parse, so this is the row's own doing |
| a live query's snapshot | absent |
| a live query's change, on the socket and on the bus | absent — the row decoded off the write-ahead log drops the stored string |
| `entity.$view([...])` | `X_ENTITY_SEALED_IN_VIEW` |
| a record, the record envelope, a `persist: true` browser store | absent |
| an island's props, a log line, an error's `meta` | absent |
| a job's input and a `step.run()` output holding the row | absent from the stored JSON — pass the id and re-read |
| `{ token: row.token }` — the secret named by hand | **leaves.** Naming it is the one read there is; a serialised copy is the author's statement |

| It costs | What happens | Write instead |
|---|---|---|
| a spread patch | `update(id, { ...row, label })` leaves the stored secret alone — an absent property is not a write | nothing |
| a spread insert or upsert, required column | `X_INVARIANT_VIOLATED` — `is required, sealed, and missing from the row to insert`, with the rewrite as its `fix:` | `insert({ ...row, password: row.password })` |
| a spread insert, **nullable** column | stored NULL, silently — an absent nullable column is a legal insert | `insert({ ...row, token: row.token })` |
| equality in a test | `expect(row).toEqual({ …, password })` fails with an empty diff; `toEqual(otherRow)` cannot see a wrong secret | `expect(row).toEqualRow({ …, password })` |
| a row out of a shared `cache:` tier or a replayed `step.run()` | came back through JSON, so the property is gone | read the secret from the repository, by id |

`insert(row)` and `update(id, row)` with the row passed whole write what it holds; `select({
password: true })` and `preload()` keep the property, still server-only.

**Testing a sealed row.** `toEqual` walks enumerable properties. Write one of:

```ts
import { expect } from '@ultimat3/testing';

declare const id: string;
declare const row: { readonly id: string; readonly label: string; readonly password: string };

expect(row).toEqualRow({ id, label: 'primary', password: 'hunter2' }); // every own property
expect(row.password).toBe('hunter2');
expect(row).toMatchObject({ password: 'hunter2' });
```

`toEqualRow` ([Testing](Testing#matchers)) names what differs — a sealed property by name, never
by value. A test needs no key: the testing preload installs a throwaway one.

A live read may not filter or order on a sealed column — no change row carries one
(`X_MATCHER_UNSUPPORTED` at subscribe).

| The database may | `.sealed()` | `.sealed({ lookup: true })` |
|---|---|---|
| test for NULL (`is-null`, `is-not-null`) | yes — `null` is stored as NULL, never sealed | yes |
| match by `eq` / `in` | no — a compile error, and `X_ENTITY_SEALED_PREDICATE` | yes |
| order, range, `like`, group, aggregate | no | no |
| hold `.unique()` or an index | no | yes |
| run an invariant over it | no | only `unique` |

`lookup` reveals equality: equal values store equal strings. Never for a low-entropy value.

**Rotation.** `x secrets rotate` keeps the old key in the ring. Until the rows are rewritten a
lookup column matches through `in (…)` over every key, `.unique()` holds per key, and `x doctor`
reports `X_SEAL_RESEAL_PENDING`. Re-seal with a `backfill()` (`update(id, { col: row.col })`), then
`x secrets rotate --drop <keyId>`.

### Sealing a column that already holds data

There is no reading of an unsealed value: a stored string that is not sealed is `X_SEAL_INVALID`.
A column with existing plaintext is migrated — expand, backfill, contract.

| # | Step | Command or edit |
|---|---|---|
| 1 | expand: a NEW nullable sealed column beside the old one | `passwordSealed: text().nullable().sealed()` · `x db gen "add sealed password"` · `x db migrate` |
| 2 | write both: every writer sets `passwordSealed` as well as `password` | deploy |
| 3 | backfill the rows written before step 2 | the declaration below · `x db backfill seal-connection-passwords --write` |
| 4 | switch readers to `passwordSealed`; stop writing `password` | deploy |
| 5 | contract: drop the plaintext, take the name back | delete `password`; `password: text().sealed().column('password_sealed')` · `x db gen "drop plaintext password"` · `x db migrate` |

```ts
// apps/web/app/connection/backfills/seal-connection-passwords.ts — a backfill IS a job: register
// the module in defineApi({ jobs }) beside the slice's other jobs
import { database, entity, text, uuid } from '@ultimat3/entity';
import { backfill } from '@ultimat3/jobs';

const connections = entity('connections', {
  columns: {
    id: uuid().primaryKey(),
    password: text().nullable(),
    passwordSealed: text().nullable().sealed(),
  },
});
const db = database({ connections });

export const sealConnectionPasswords = backfill({
  name: 'seal-connection-passwords',
  tenant: 'none',                       // every tenant; the pass opens the cross-tenant scope
  requires: '20261001120000_add_sealed_password',
  // Only the rows still to seal: a NULL test is the one predicate an opaque column answers.
  // The second filter is for a NULLABLE old column — a row whose `password` is NULL has nothing to
  // seal and would never leave the set. Delete that line when `password` is NOT NULL.
  source: () =>
    db.connections.andWhere('passwordSealed', 'is-null').andWhere('password', 'is-not-null'),
  count: () =>
    db.connections.andWhere('passwordSealed', 'is-null').andWhere('password', 'is-not-null').count(),
  handle: async ({ rows, signal }) => {
    for (const row of rows) {
      signal.throwIfAborted();
      // Reads the old column, writes the sealed one. Idempotent: a replayed page seals again.
      await db.connections.update(row.id, { passwordSealed: row.password });
    }
  },
});
```

| Why | |
|---|---|
| a new column, not `.sealed()` on the old one | reads of the old rows would be `X_SEAL_INVALID` from the first request to the last row of the backfill |
| step 5 needs no re-seal | the purpose follows the PHYSICAL column (`password_sealed`), and `.column()` pins it |
| `count` | the same predicate, counted: the pass has converged when it answers 0, and `X_BACKFILL_STALLED` says so if it has not. `source` and `count` must filter alike — the `password` `is-not-null` line goes in both or neither |
| a `lookup` column | same recipe; add `.unique()` in step 5, once every row holds a sealed value |

## Adopting an existing database

Three overrides, `As of 2026-08`, and together they are what makes a schema Ultimate did not
generate declarable at all. An entity that uses none of them emits exactly what it always did.

```ts
import { date, entity, money, text, uuid } from '@ultimat3/entity';

export const accounts = entity('account', {
  table: 'legacy_accounts',
  columns: {
    id: uuid().primaryKey().column('account_id'),
    githubLogin: text({ max: 40 }).column('gh_login'),
    balance: money({ columns: { minor: 'amount_cents', currency: 'currency', scale: null } }),
    openedOn: date().column('opened_on'),
  },
});
```

| Override | What follows it | What does not |
|---|---|---|
| `entity(name, { table })` | every statement, index name and foreign key | the entity NAME stays the key: the registry, the cache tag `entity:account`, `x entities show`, every relation and every policy. A renamed entity keeps its rows the same way, with `table: '<old name>'` |
| `.column(name)` | the DDL, the binding, the decoder, predicates, sort keys, cursors | nothing — name it LAST in a chain, since the link returns the general column; `uuid()` and `timestamp()` keep their own methods across it |
| `money({ columns })` | the three physical columns, per part, merged over the defaults | `scale: null` says the table has no scale column: every amount is then at the currency's own minor unit, which is what an absent scale already meant |

A physical name is validated where it is written — lower-case letters, digits and underscores, at
most the 63 bytes Postgres truncates at — because it is spliced into every statement as an
identifier.

**What is not adoptable yet**, `As of 2026-08`. Each of these is a real table shape that this
vocabulary cannot express, said precisely rather than approximated:

| Shape | Why, and what to do instead |
|---|---|
| a `numeric` money column with no currency column beside it | `money()` is an amount **and** a currency by construction, and a single implied currency is the bug it exists to prevent. Declare it `decimal()` and keep the currency where the app already keeps it, or add the column |
| a Postgres `enum` TYPE | `enumerated()` emits a CHECK, never `CREATE TYPE`, so a column of a real `pg_enum` type has no declaration. `text()` reads and writes it correctly today; what is missing is the DDL and the closed set |
| a composite type, a range, `hstore` | no builder, and no way to spell one |
| `x db gen` over an adopted table | the generator would emit `create table` for a table that exists. Baselining an existing schema is its own command and is not built |

## Invariants

| Rule | Behavior |
|---|---|
| Named | `invariant('published_post_has_title', …)` — the name is in the error and names the CHECK |
| Enforced on write | via the repo and, where expressible, a Postgres CHECK generated into the migration |
| Violation | throws `X_INVARIANT_VIOLATED` naming the entity and the first failing invariant, with every failing rule's message |
| Not authz | an invariant is about data shape. Permission belongs in [Policies and authz](Policies-And-Authz) |
| Duplicate entity | two entities on one table name is `X_ENTITY_DUPLICATE` — rename or merge |

## Full-text search — the `searchIndex` port

Rule: `.search(term)` on a chain asks the INSTALLED `SearchIndex` — one search path. `As of 2026-11-10`. The port is `index` / `remove` / `query` / `list`: `list({ entity, tenant?, after, limit })` pages the live documents an index holds (never a tombstone); `tenant` left out is every tenant's — the sweep's maintenance read, under the tenancy rule `query` follows (`crossTenant` for the built-in index). `searchIndexConformance` checks it: each id once across pages, removed ids absent, another tenant's absent. Canonical wording: `packages/entity/README.md`, "Search index".

| Index | How `.search(term)` answers |
|---|---|
| the built-in Postgres one (default) | inside the statement, its `matches` predicate over the `.searchable()` columns — the same SQL as before the port; costs a write nothing |
| an external one (`searchIndex` in `apps/<app>/runtime.ts`: Meilisearch, Typesense, the app's adapter) | ids first, then the chain reads those rows — tenancy, soft delete, order and cursor still apply, so a hit can never widen what the chain sees. Asked one tenant at a time: the chain's `eq` on the tenant column, else the actor's org. Inside `crossTenant()` an `andWhere('<tenant>', 'in', [...])` asks it once per listed tenant, and a chain naming no tenant is `X_INVARIANT_VIOLATED` — before `As of 2026-11-19` it silently answered the actor's org alone |

| Fact | Detail |
|---|---|
| the version | every `SearchDocument` carries `version`, the row's `onUpdateNow()` instant in epoch ms — STRICTLY increasing per row: a write (a soft delete included) stores it no earlier than the stored one + 1 ms (Postgres `greatest($now, updated_at + interval '1 millisecond')`; the memory driver and a `defineDriver` store through `advanceVersion` / `DriverRepo.update`'s `advance`), so two writes inside one millisecond are two versions and the column may run a millisecond ahead of the clock per same-ms write. A searchable entity declares `updatedAt: timestamp().defaultNow().onUpdateNow()`; without one `searchDocumentOf` and `reindex()` refuse (`X_INVARIANT_VIOLATED`) |
| keep only newer | an adapter applies a document only when its version is newer than the document or tombstone it holds for that id; `remove(scope, ids, version)` leaves a tombstone (a delete's: past the row's last version and no earlier than its instant); an equal version is a replay. EXCEPT a `committed` document — the write path's, `index(docs, { committed: true })` — which replaces a tombstone whatever its version, so a key deleted and written again is live at once; `reindex()`'s reads are not `committed`, so a stale read never brings a deleted row back. `searchIndexConformance` (`@ultimat3/testing/conformance`) checks each case |
| the write path | with an external index installed, every committed write of a searchable entity reaches it: insert, upsert, `copyAll`, update, transition, `updateAll` and `updateMany` index the rows written; `delete` and `deleteAll` (soft or hard) remove them — whatever the primary key (`id`, another column, composite; an instant in a key is spelled ISO 8601 UTC). Taken when the write runs, merged per key per transaction, sent at commit on one chain per index (`search-mirror-batch.ts`), so a rolled-back write indexes nothing. The driver hands a delete's or filtered write's rows over (`returning *` on Postgres) only for a searchable entity under an external index; under the built-in index every write is the statement it always was |
| a failed index write | never fails the business write: one `entity.search-index.write-failed` log line. A call unanswered for 30 s is one too, and the writes behind it go on; a stopping process waits for the ones still queued, within its drain deadline, and past it writes one line per index with the rows never answered (`As of 2026-12`). Repair with `reindex()` ([Jobs](Jobs-And-Workflows#rebuilding-a-search-index--reindex)), whose sweep also removes what the table lost |
| not mirrored | a delete or filtered write past `MAX_ASSERTED_ROWS` rows: Postgres counts first and sends no `returning *` past it (memory and `defineDriver` stores the same) — logged the same way; `reindex()` repairs it |

## Embeddings

Not an entity field: there is no `embed:` option. Vectors live in their own pgvector table in the same Postgres, written by `indexDocument()` and read by `retrieve()`, from `@ultimat3/ai`: [Vectors and hybrid search](MCP-And-AI#vectors-and-hybrid-search).

## Lifecycle: retention, history, counters

Three declarations on the entity, each compiled to a trigger or a purge target, each replacing a hand-written one. As of 2026-11.

| Declaration | Compiles to | Refused when |
|---|---|---|
| `retain: { after: '90d', on: 'createdAt' }` | a `PurgeTarget` per entity — batched, cross-tenant `delete … where created_at < now - after` | no window (`X_ENTITY_RETAIN_INVALID`), `on` not an indexed `timestamp()` (`X_ENTITY_RETAIN_UNINDEXED`), beside `appendOnly`, or on a table the catalog holds partitioned (drift, `X_ENTITY_RETAIN_INVALID`: detach partitions in a `task`) |
| `history: true` · `history: { retain: { after: '365d' }, ignore: ['likeCount', 'updatedAt'] }` | `<table>_history (id, <tenant>, row_id, op, at, actor_id, request_id, before, after)` — a registered entity (`posts.$history`), written by the `ultimate_history` trigger, guarded by `ultimate_history_guard` | a composite primary key, `appendOnly` (`X_INVARIANT_VIOLATED`) |
| `references(() => posts.id, { countedIn: () => posts.likeCount })` | a trigger on the child moving `posts.like_count` by one in the write's own transaction | the column is no `integer()`, or the key points at no single primary key (`X_ENTITY_COUNTS_INVALID`) |
| `countedIn: { to: () => posts.upCount, where: (): Expr => whereColumns(likes).kind.eq('up') }` | the same trigger, counting only the child rows the predicate holds over — compiled once into its condition, its `update of` list and the recount | the predicate has no SQL (a function in `matches`/`satisfies`), or names no column of the child (`X_ENTITY_COUNTS_INVALID`) |

```ts
import { entity, integer, timestamp, uuid } from '@ultimat3/entity';

export const posts = entity('posts', {
  columns: { id: uuid().primaryKey(), orgId: uuid().tenant(), likeCount: integer().default(0) },
  history: { retain: { after: '365d' } },
});
export const likes = entity('likes', {
  columns: {
    id: uuid().primaryKey(),
    postId: uuid().references(() => posts.id, { countedIn: () => posts.likeCount }),
    createdAt: timestamp().defaultNow(),
  },
  indexes: [{ on: ['createdAt'] }],
  retain: { after: '90d', on: 'createdAt' },
});
```

- **Retention is a promise `x verify` checks.** A `retain` no `purge()` covers is `X_ENTITY_RETAIN_UNSWEPT` in the `manifest` step. `purge({ entities: 'declared' })` covers every one, history tables included, and needs no line per entity.
- **History is recorded by trigger**, so `updateAll`, a cascade and raw SQL are recorded too. An update that changes nothing records nothing; a change to a counted column, or to columns `history: { ignore }` names, alone records nothing — on both drivers (`history-ignore.test.ts`). `ignore` takes the entity's own columns, typed; another name is `X_INVARIANT_VIOLATED`. Declaring it changes the trigger's arguments, so `x db gen` writes the migration that reinstalls it. `.sealed()` columns stay ciphertext in the images. `actor_id`/`request_id` are what the WRITE'S transaction set (`x.actor`, `x.request`): the repository sets them before its first write to a history entity inside a transaction; an autocommit write records `null`, never a guess. Update of a history row is refused always; delete only under `x.purge` naming that table, which the retention sweep and a subject erase set (`X_ENTITY_APPEND_ONLY`, SQLSTATE `23001`). Reading it is an ordinary, tenant-scoped, cursor-paged read: `database({ posts, postsHistory: posts.$history })`.
- **One row's history is `history(db.postsHistory, id)`**: every version, oldest first, each numbered `version` from 1 — ordered by chaining each `before` onto the previous `after` across every version, `at` only breaking ties: `at` is the transaction's START, so a transaction that began first and committed last carries the earlier `at` and the later image. `history(table, id, { limit: n })` reads the `n` versions with the latest `at` (ties at the edge kept), numbered as the whole history numbers them — chosen by transaction start, so a transaction that began before that window and committed inside it can fall outside. The read is the history table's, so another tenant's row reads back `[]`; the policy is the query or action that calls it. `version` counts what is retained: after a `retain` sweep, 1 is the oldest kept. As of 31.3.
- **A counter locks its parent row.** A hot parent serializes its writers; where that matters, `countBy` plus a cache is the alternative. A soft-deleted child is not counted. A new counter's migration recounts once, so an existing table starts true; `x db recount posts.likeCount` reports drift and `--write` repairs it, in key-range batches.
- **A counter's `where` is the invariant language over the CHILD**, built from `whereColumns(<child>)` — a thunk, like `to`, so it is typed by the child's own columns. Annotate it `(): Expr =>` (`import type { Expr } from '@ultimat3/entity'`): the child names itself inside its own declaration, and without the return type TypeScript reports the cycle (TS7022). A NULL operand is not counted, as a SQL `where` decides it; memory decides it the same way (`counter-where.test.ts`). Changing the predicate reinstalls the trigger and recounts in the same migration. The bare `countedIn: () => col` form is unchanged. As of 31.23.
- **A counter's write is reported as the parent's change.** The WAL replicator sees the trigger's write; the in-process `entity.row` event (what `x dev` on PGlite and the memory driver feed live queries from) reports it too: after a child write, while `entity.row` has a subscriber, the parents whose count moved are read back in the write's transaction and each is an `update` at COMMIT, `before` the row with the count moved back. A filtered write (a chain's `deleteAll`/`updateAll`) pinned to one parent by its key reports that row with `before: null`; one spanning parents is `entity.bulk` for the parent table. With no subscriber, nothing is read. So a live count needs no recount in the mutator (`counter-observed.test.ts`). As of 2026-11.
- **An erase reaches history.** A parent `subjectErase()` deletes or anonymizes writes the person into a before image, so its `<table>_history` needs a line in `defineSubject({ tables })`: `'delete'` removes every image of those rows in the parent's own transaction — under `x.purge` on Postgres, under `purgingHistory(table, work)` in memory, the one delete each lets through — `{ retain: '<why>' }` keeps them, `anonymize` is refused. An undeclared one is `X_SUBJECT_TABLE_UNDECLARED`, an `anonymize` `X_SUBJECT_TREATMENT_INVALID`; images written before an upgrade are reached only by the next erase of that subject ([Jobs and workflows](Jobs-And-Workflows#one-persons-data--subjectexport-and-subjecterase)). As of 2026-11.
- **Memory answers as Postgres does**: the memory driver records history and moves counters in its repository (`counter.test.ts`, `history.test.ts` are the parity tables).
- Drift names a missing or disabled lifecycle trigger: `X_LIFECYCLE_TRIGGER_MISSING`, its fix the statements that re-create it.

## One person's data reaches through the foreign keys

`defineSubject(members, { tables })` (`@ultimat3/jobs`) reads the keys every `references()` already
declares: each entity with a key into the subject — or into a table its erase deletes — needs a
treatment, `'delete'`, `{ anonymize: { col: value } }` or `{ retain: '<why>' }`. **A table added
with a key to the subject and no line there is red on `x verify`** (`X_SUBJECT_TABLE_UNDECLARED`,
naming the path). A table holding the person's key with no `references()` is invisible to the
walk until `columns: { <table>: '<column>' }` lists it. `'delete'` on an `appendOnly` or
soft-delete entity is refused: one keeps every row, the other every value. Long form:
[Jobs and Workflows](Jobs-And-Workflows#one-persons-data--subjectexport-and-subjecterase).

## Views

`entity(name, { view: { sql, materialized? }, columns })` declares a relation Postgres derives. The
chain reads it like a table — tenancy, the codec, `$view` — and every write is
`X_ENTITY_VIEW_READ_ONLY`, in both drivers, before a statement exists. `As of 2026-11`:

```ts
import { bigint, entity, uuid } from '@ultimat3/entity';

export const postTotals = entity('post_totals', {
  view: {
    sql: 'select org_id, post_id, count(*) as total from likes group by org_id, post_id',
    materialized: true,
  },
  columns: { orgId: uuid().tenant(), postId: uuid().unique(), total: bigint() },
  primaryKey: ['postId'],
});
```

| Rule | |
|---|---|
| `columns` | the view's output columns, by physical name; `primaryKey` is the read identity, no constraint |
| `x db gen` | emits `create [materialized] view` after every table; a materialized view's indexes with it |
| A change | a view is rebuilt, dropped before the table statements and created after them, when its own query, index or `materialized` changed, when the migration drops, retypes or renames a column of a table it reads or drops that table, and when it reads a view that is rebuilt. All of them when you declare them in another order. The others stay as they are. A rebuilt one keeps what was granted on it by hand, in `down` too; a grant on a column the new one does not have stops the migration and is named, and so does one that a role other than the view's owner handed on (`with grant option`): that role revokes it, and hands it on again after. Declare a view after a view it reads |
| Refused at declaration | a blank query, a second statement, `appendOnly`, a `.sealed()` column, an index on a plain view |
| Refresh | `refreshView()` — a job ([Jobs and workflows](Jobs-And-Workflows#rollups-and-materialized-views)) |
| Drift, source | the snapshot records each view's statements; `x verify`'s `drift` step compares them to the entities, so a view declared and never generated, changed since, or recorded and no longer declared is `X_DB_SCHEMA_UNMIGRATED` / `X_DB_SCHEMA_UNDECLARED` naming `view "<name>"` — one code per direction, as for a table |
| Drift, columns | only a database knows what a query outputs, so the same step's scratch replay reads each created view's columns and holds `columns` to them: one named and not output (every read a `42703`), or output and named by none, is `X_ENTITY_VIEW_DRIFT` |
| Schema dump | `07_views/<name>.sql`, a materialized view's indexes in the same file; load equals replay, as for a table |
| Seeds | `x db seed --generate` and `x exercise` seed tables only — a view's rows are derived |
| Admin, MCP | listed read-only: `list`, `detail`, `search`, and no create/edit/delete route, button or admin MCP tool. An `operations` override naming a write is `X_ADMIN_VIEW_WRITE` ([Admin dashboard](Admin-Dashboard)) |
| Manifest | the entity's fact carries `view: { materialized }`; a table becoming a view is a **breaking** change, a view becoming a table additive |

**A view carries its own tenant column.** The guard scopes a table that has one; a view over a
tenant's table that leaves `org_id` out, or answers it under another name, is read whole by every
tenant. `x exercise` warns `X_ENTITY_TENANT_UNDECLARED` for one, `As of 2026-12`, reading the tables
its SQL names; the next major refuses it. Select `org_id` and declare `orgId: uuid().tenant()`, or
say why every tenant may read it: `shared: '<why>'`.

## Read-only tables

`entity(name, { readOnly: '<why>', columns })` declares a table the app reads and never writes —
legacy history a trigger closed to INSERTs, a table another system owns. The reason is required. As
of 2026-11:

| Rule | |
|---|---|
| Writes | `insert`, `insertAll`, `upsertAll`, `copyAll`, `update`, `delete`, `updateWhereReturning`, `updateMany`, a chain's `updateAll`/`deleteAll`, `lock`: `X_ENTITY_READ_ONLY`, in both drivers, before a statement exists, the reason in the cause |
| Refused at declaration | a blank reason, `view` (already read-only), `appendOnly` (it admits the inserts this refuses): `X_INVARIANT_VIOLATED` |
| Seeds | `x db seed --generate` and `x exercise` seed no row of it. A nullable reference into it is seeded null; a NOT NULL one is `X_SEED_GRAPH_UNSATISFIED` naming the table, its reason, and the fix: `readOnly` on the referencing table too, or `.nullable()` then `x db gen` |
| Subjects | `defineSubject`'s `'delete'` or `anonymize` on it is `X_SUBJECT_TREATMENT_INVALID`; `retain` is the one treatment that holds |
| Admin, MCP | listed read-only, as a view; an `operations` override naming a write is `X_ADMIN_READ_ONLY_WRITE` |
| Projection, manifest | `$describe().readOnly` and the manifest's entity fact carry the reason, absent when undeclared; becoming readOnly is **breaking**, ceasing to be additive |
| DDL | none: `x db gen` emits nothing for it. The trigger, grant or ownership that closes the table is yours |

## Migration workflow

| Step | Command | Behavior |
|---|---|---|
| Generate | `x db gen "add publish_at"` | diffs entities vs migrations, writes a named, ordered migration + its `down` |
| Apply (dev) | `x db migrate` | runs pending migrations against the dev DB; live queries resubscribe |
| Check | `x db migrate --json` | the live schema against the ledger it just wrote; exits non-zero on a difference |
| Inspect | `x dev`, then the `/_x` **DB** panel | what each table holds, whether the schema matches the migrations, and a read-only SQL box; the whole schema as SQL is `packages/db/schema/` |
| Pre-deploy | `ROLE=migrate` container | run-once hook, same image; waits on the session-pinned migration lock while another version's migration is in flight, then applies. The wait is bounded at 60s (`As of 2026-08`) — past that it exits non-zero with `X_MIGRATE_CONCURRENT` instead of hanging the rollout |
| Test template | automatic | migrate + seed once into `ultimate_test_template`, then clone per worker |

Prod ordering is fixed: `ROLE=migrate` completes, then `web` / `sync` / `worker` / `scheduler` roll. A migration generated without `--rolling-unsafe` is forward-compatible with the previous release, so a rolling restart never serves a request against a schema it cannot read: a column drop takes two releases through `retired: ['<c>']` (refused otherwise, `X_MIGRATION_ROLLING_UNSAFE`), a rename is `.column('<old name>')` and no migration ([Renaming a column](Migrations-And-Backfills#renaming-a-column)), and a key or CHECK on a live table is added without stopping writes → [Migrations And Backfills](Migrations-And-Backfills). See [Deployment](Deployment).

## Custom drivers

A store that is not Postgres — Mongo, Cassandra, a key-value store — is a `Driver` built with
`defineDriver({ name, capabilities, repo })` from `@ultimat3/entity/adapter`. `As of 2026-11-09`.

| The kit owns | The store owns |
|---|---|
| tenant scoping, soft delete, the page bound, the total order and the cursor — the store is handed a plan already scoped, never `FindManyArgs` | answering `plan.where` / `plan.orderBy` (`selectRows(entity, rows, read)` does it in process) |
| narrowing, `assertRowTenant` and EVERY invariant, judged before a write reaches the store (a filtered write skips an app-only rule reading no column its patch sets) | its schema, its unique indexes (a duplicate key: `entityUniqueViolation(entity, constraint)`), its references |
| refusing a returned row outside the plan (`X_DRIVER_ROW_OUT_OF_SCOPE`) | atomicity: declare `'transactions'` and a `transactor`, or every `{ tx }` and a seed dry run is refused |

An undeclared capability (`upsert`, `matches`, `aggregate:<kind>`, `transactions`) is
`X_DRIVER_UNSUPPORTED` with `meta.capability`; a declared one with no method behind it is
`X_DRIVER_CAPABILITY_MISSING` when the table opens. `lock` and `series` undeclared answer the
shipped `X_LOCK_UNSUPPORTED` / `X_ENTITY_SERIES_UNSUPPORTED`. A child entity whose column declares
`countedIn` is refused when `database()` builds its repository (`X_DRIVER_UNSUPPORTED`,
`meta.capability: 'countedIn'`, `driver-counters.ts`): a custom store has no trigger and no
repository hook, so the parent's count would never move. `As of 2026-11`.

A searchable entity's version is strictly increasing per row, and a custom store advances it in
its OWN write, atomically: `update(filter, patch, advance?)` writes `advance.property` per matched
row as the later of the patch's instant and that row's stored one + `advance.stepMs` (an in-code
merge: `advanceVersion(entity, row, { ...row, ...patch }, (p) => p === advance.property)`), and a
store declaring `'upsert'` passes its merged row through `advanceVersion(entity, stored, merged, (p)
=> plan.set.includes(p))`. Both from `@ultimat3/entity/adapter`; `entityDriverConformance` refuses a
store that skips either. `As of 2026-11-10`.

**Migrations, drift and `x db` describe Postgres only.** A custom store owns its schema: `x verify`'s
`drift` step skips an app whose only store is a `defineDriver` one and which has no migration, and
prints why. An app mixing Postgres and a custom store keeps its migrations and its drift check for
the Postgres tables.

## Drift is a `x verify` failure

```
X_DB_DRIFT: schema differs from migrations
  cause: table "posts" has column "publish_at" not present in any migration
  fix:   x db gen "add publish_at"
```

| Direction | Meaning | Caught by |
|---|---|---|
| Entity has what migrations lack | you edited an entity and did not generate — run the `fix` | `x verify` |
| DB has what migrations lack | someone changed the database by hand; generate a migration or revert the change | `x db migrate` |
| Migrations have what the entity lacks | a stale migration or a deleted column; reconcile before shipping. Deleting the **last** entity is this direction, not "nothing is declared so nothing drifts": `x db gen "<name>"` refuses with `X_MIGRATION_IRREVERSIBLE`, and the same command plus `--allow-destructive` writes the drop | `x verify` |
| Neither declares anything | not drift. Zero entities against zero migrations is agreement, which is what keeps a scaffold with no `entity()` green until its first one | — |

One code, two detectors, because one check cannot be both. `x verify`'s `drift` step reads the
entity source and the `.hash` a migration recorded — no database of yours, which is what lets the
gate run in CI (it boots a scratch embedded one for the schema dump, below). `x db migrate` diffs the live catalog against the `x_migrations` ledger on the connection it
just migrated over — the only place a hand-edited column is visible at all. A pending migration is
not drift, and neither is a table in the framework's `x_` namespace.

**The schema dump.** `packages/db/schema/` is the schema as committed SQL — one file per table, the
framework's `x_` tables under `framework/` — written by `x db gen` and `x db migrate`, never by hand.
From the first migration on it is owed: `x verify`'s `drift` step replays the migrations on a
scratch database, compares bytes, and loads the dump back. A missing, stale or hand-edited dump is
`X_SCHEMA_DUMP_DRIFT`, `fix: x db gen`. The `.snapshot.json` sidecar is a different thing: the
generator's diff base in the entity's vocabulary. Layout, the engine rule and limits:
[Migrations and backfills → The schema dump](Migrations-And-Backfills#the-schema-dump). `As of 2026-10`.

### What the catalog diff compares

The executable list is `DriftKind` in
[`packages/db/src/drift-findings.ts`](https://github.com/developerz-ai/ultimate/blob/main/packages/db/src/drift-findings.ts).
**For indexes, CHECKs and foreign keys only the declared side is judged**: a live index or foreign
key no snapshot names is not drift, because Postgres creates an index for every primary key and
every unique constraint and an index a DBA added is a planner decision. **The primary key is the
exception — both sides are compared**: a key the database holds and the snapshot does not, or the
reverse, is `changed-primary-key`.

| Kind | Raised when |
|---|---|
| `unexpected-column` · `missing-column` · `changed-column` | a modelled table's columns disagree with the snapshot. A column of the **declared** primary key reads as `NOT NULL` whether or not anything declared it; a column only the database keys does not, `As of 2026-10-02`. `changed-column`'s `fix:` is one command, `psql "$DATABASE_URL" -c 'alter table … alter column … set not null;'` (or `drop not null`), run against the drifted database, then `x db migrate` to re-check |
| `changed-primary-key` | new `As of 2026-10-02`. The two key column lists differ — a different column, a different **order**, or a key on one side only. Its `fix:` is one command — `psql "$DATABASE_URL" -c '<the drop constraint / add constraint … primary key (…) pair>'`, naming the constraint the database holds — run against the drifted database, then `x db migrate` to re-check. Until this kind existed a re-keyed table read `ok: true` |
| `unexpected-table` · `missing-table` · `unknown-schema` | a modelled table is absent, or a table outside `x_` is present that no migration declares |
| `missing-index` | the snapshot names an index the catalog does not hold |
| `missing-check` | the snapshot names a CHECK constraint the catalog does not hold. Compared **by name only** — `pg_get_constraintdef` answers Postgres' own rewriting (`status in ('draft','published')` comes back as `CHECK ((status = ANY (ARRAY['draft'::text, 'published'::text])))`), so the predicate's text can never be compared, exactly as an index's `where` cannot. Only the **declared** side is judged, so a `NOT NULL`, an `enumerated()` column's old anonymous constraint and an extension's own are all silent. Its `fix:` is the `add constraint … check (…)` statement as one `psql "$DATABASE_URL" -c '…'` command |
| `changed-index` | the index is there and one of **four** facts about it differs: its column list, its uniqueness, its **direction**, or whether it is **partial**. The last two are new `As of 2026-08-19` — a `desc` index rebuilt ascending served a feed's newest page off the wrong end, and a partial index recreated as a total one silently widened the constraint, and both read `ok: true`. `asc` is normalised to `null` first, because Postgres stores an ascending index as not-descending. The predicate's **text** is deliberately never compared → [Known gaps](Known-Gaps) |
| `missing-foreign-key` | no key points those columns at that table. Matched on **where the key points**, never on its name: a hand-written `constraint fk_posts_org` is the same constraint as a generated `posts_org_id_fkey` |
| `changed-foreign-key` | new `As of 2026-08-19`. The key points where it was declared to point and one side's `on delete` rule is not the other's. Reported apart from `missing-foreign-key` because it is a different repair — the constraint is there, and what changed is what happens to the child rows. Its `fix:` is the **pair** as one `psql "$DATABASE_URL" -c '…'` command, not `x db migrate`: a rule cannot be altered in place, `add constraint` alone is `42710` on a name already taken, and no `x db gen` diff emits either statement. Both sides go through one normalisation, so the catalog's `c` and a snapshot's `cascade` agree, and Postgres' `a` (`no action`) on every undeclared key reads as no rule |
| `not-valid-constraint` | the catalog holds a declared constraint `NOT VALID`: a deferred `validate` never finished, so rows older than it were never checked |
| `missing-append-only-trigger` | an `appendOnly` table lost the trigger that refuses raw `UPDATE` and `DELETE`. Its own code, `X_APPEND_ONLY_TRIGGER_MISSING` |
| `missing-lifecycle-trigger` | a history or counter trigger a migration installed is missing or disabled. Its own code, `X_LIFECYCLE_TRIGGER_MISSING` |
| `retain-partitioned` | the entity declares `retain` and the catalog holds the table partitioned: detach old partitions in a `task` instead |
| `missing-row-security` · `unexpected-row-security` | a tenant table's policy and `database.rowSecurity` disagree ([Policies and authz](Policies-And-Authz)). Their own code, `X_DB_ROW_SECURITY_DRIFT` |
| `unexpected-object` | the live database holds a trigger, function, view, type or sequence that replaying the migrations does not create ([The schema dump](Migrations-And-Backfills#the-schema-dump)) |
| `changed-table-storage` | a framework table's persistence or fillfactor is not what it declares ([Deployment](Deployment)) |

As of 2026-11-07 the `missing-column`, `missing-table`, `missing-index`, `changed-index` and `missing-foreign-key` findings carry one `psql "$DATABASE_URL" -c '…'` repair built from the snapshot (a `psql` session when no name can be written), never `x db migrate`: the migration declaring it is already in the ledger, so re-running the migrator applies nothing. Run the repair, then `x db migrate` re-checks.

There is no separate migration tool and no "regenerate types" step. `drift` is one of `x verify`'s 21 steps — the list, in order, is in [Testing](Testing).

## Reversible or marked

Two questions, two answers. **Reversible** is asked at generation: can the `down` put the rows
back? **Destructive** is asked at the gate: does applying the `up` destroy data, and does the file
say so? A retype is reversible in DDL and still rewrites every row, which is why one flag cannot
answer both.

| Rule | Detail |
|---|---|
| Every migration has a `down` | `x db gen` writes both halves of one file, split by a lone `-- down` line |
| A generated column drop | takes two releases. Not retired first: `X_MIGRATION_ROLLING_UNSAFE`, whose fix prints the path. Retired: `X_MIGRATION_IRREVERSIBLE` — its `down` cannot restore the rows — until `x db gen "<name>" --allow-destructive` |
| A renamed column | `As of 2026-12`: never guessed. `x db gen "rename title to headline" --rolling-unsafe` writes one `rename column`, and its `down` brings the old name back with every value. Without that name `x db gen` asks: [Renaming a column](Migrations-And-Backfills#renaming-a-column) |
| A renamed entity, or another `table:` | one table gone and one new, refused with `X_MIGRATION_IRREVERSIBLE`. `table: '<old name>'` on the entity keeps every row, and is what the `fix:` opens with. `--allow-destructive` drops the old table with its rows, unless the migration's name asks to rename it, finished or not: that is refused under the flag too: [Renaming an entity or its table](Migrations-And-Backfills#renaming-an-entity-or-its-table) |
| A changed primary key | `As of 2026-10-02`: `alter table … drop constraint if exists "<table>_pkey"` ahead of the table's column statements and `add constraint "<table>_pkey" primary key (…)` after them, reversed in `down`. Until then it wrote **no statement** and `x db gen` re-recorded the hash sidecar as if nothing had changed. A key another table's foreign key is written against refuses with `X_MIGRATION_IRREVERSIBLE` naming those constraints: drop the keys in one migration, change the key in the next,  restore them in a third. A key over a column the same migration adds with no default refuses the same way — every existing row would hold `NULL` there: add the column, backfill it, then key it. A nullable column leaving the key gets `drop not null`, in `up` and in `down`, because Postgres keeps a key column `NOT NULL` after the key is gone |
| A destructive `up` | must carry `-- destructive: true` as a line in the file. `x db gen` writes it for you; an unmarked one fails `x verify`'s `drift` step with `X_MIGRATION_DESTRUCTIVE` |
| What counts as destructive | `drop table`, `drop column`, `truncate`, `alter column … type` — a closed list. `drop constraint`, `drop default`, `drop not null` and `drop index` do not: the database rebuilds those. A truncate is a statement that **starts with** `TRUNCATE`. `create trigger … before truncate` and `grant`/`revoke … truncate` only name the operation to guard or permit it, and are not truncates (`As of 2026-09-24`, #522) |
| Only `up` is judged | reversing a `create table` is a `drop table`, so a rail that read `down` would mark every migration ever generated |
| Mark it before it is applied | the marker is SQL the checksum covers, so adding it to an applied migration is an edit — `X_MIGRATION_CONFLICT`, correctly. Only `-- ungeneratable: <n>` may come later: right under `-- down`, outside the checksum |
| Rollout | expand → migrate → contract across two releases is what the generator enforces for a column: `retired`, deploy, drop |

```sql
-- 20260814120000_drop_legacy
-- GENERATED by `x db gen` from the app's entities — do not edit.
-- Editing an applied migration changes its checksum: X_MIGRATION_CONFLICT on the next apply.
-- destructive: true

alter table "posts" drop column "legacy";

-- down
alter table "posts" add column "legacy" text; -- data is not restored
```

```text
X_MIGRATION_DESTRUCTIVE: this migration destroys data and does not say so
  cause: packages/db/migrations/20260814120000_drop_legacy.sql drops a column and does not
         declare it: alter table "posts" drop column "legacy"
  fix:   add the line "-- destructive: true" to packages/db/migrations/20260814120000_drop_legacy.sql,
         or regenerate it: x db gen "<name>" --allow-destructive
```

## Branch DBs for agents

The command is `x db branch`, and it takes a verb from a closed set — `list`, `create <name>`, `delete <name>`. A whole branch environment — a build and an MCP socket per branch — is **not planned**, `As of 2026-11-16` ([Known gaps](Known-Gaps#open-by-decision)): run one more container of the app's image with `DATABASE_URL` naming the branch database.

```bash
x db branch create feat-new-billing --json
```

```json
{"ok":true,"command":"db","data":{"branch":"feat-new-billing",
 "database":"myapp_branch_feat_new_billing",
 "preview":"http://feat-new-billing.localhost:3000","mode":"external"}}
```

| Property | Detail | `As of 2026-08` |
|---|---|---|
| Mechanism | `CREATE DATABASE "<source>_branch_<slug>" TEMPLATE "<source>"` — Postgres file-copies, cheap, isolated, disposable. `<slug>` is the name with every character outside `[A-Za-z0-9_]` replaced by `_` (`branchDatabaseName`), because a hyphen is not legal in an unquoted identifier — hence `myapp_branch_feat_new_billing` above. On the embedded database it is `branchPglite()`, a data-directory copy named `pgdata-<name>`, which keeps the name as typed | **shipped** |
| Writes | the MCP `db.migrate` tool applies **only** in a branch DB, never the shared dev DB (`X_MCP_NOT_BRANCH_DB`) | **shipped** |
| Preview URL | reported in `data.preview`, subdomain-routed off `PORT` | **the URL is computed**; nothing routes that subdomain for you |
| Listing | `x db branch list` — name, location, created-at, size, over either database. **Managed branches only**: external, a database carrying `createBranch()`'s marker comment (`listBranches()` is that read); embedded, a `pgdata-<name>` directory under the state dir (`listPgliteBranches()`, in the CLI). A branch cloned by the pre-1.2.x `psql` path carries no marker and is invisible → [Known gaps](Known-Gaps). `created-at` and `size` read `unknown` where nothing recorded one — always the size on the embedded side, since measuring it is a full directory walk | **shipped** |
| Teardown | `x db branch delete <name>`. It may only delete what `list` shows, and that guard lives in the **CLI** (`runDelete`): the shared database this session is connected to carries no marker, so it is not in the set, and there is no `--force` to get it wrong with. `@ultimat3/db`'s `dropBranch()` is the statement underneath, not the same operation — it takes the **database** name (`<source>_branch_<slug>`), reads no marker, and will drop any database but the current one. Its `force: true` means "terminate other sessions first", which the CLI always passes; it is not an override of the guard | **shipped** |
| Reaping | `reapBranches({ maxAgeMs })` drops **branches of this database only**, `As of 2026-08-19`. The marker is `ultimate:branch:<base>:<iso>` and `BranchInfo` carries `base`; a branch whose base is not `current_database()` is skipped, and so is a pre-3.x marker that records no base at all. A `createdAt` that is not finite, or that does not round-trip through `toISOString()`, is also skipped — a truncated comment used to read as an infinitely old branch and be dropped on the next sweep whatever `maxAgeMs` said | **shipped** |
| Build + scoped MCP socket | a preview container started with its own `BUILD_ID` gets its own service-worker cache namespaces (`cacheNamespace(buildId, …)`, `packages/pwa/src/service-worker.ts`); `x mcp serve --transport http --port <n>` with `DATABASE_URL` naming the branch is that branch's MCP host | **not planned** as one command; both halves are an env var on what ships |

The same clone mechanism powers test parallelism: each worker gets its own `ultimate_test_template_w<N>` cloned from the migrated template `ultimate_test_template`, typically 100–400ms. Never mock the database — clone it.

## Errors

| Code | Cause | Fix |
|---|---|---|
| `X_DB_DRIFT` | schema differs from migrations | `x db gen "<name>"` |
| `X_ENTITY_DUPLICATE` | two entities on the same table | rename one, or merge them |
| `X_INVARIANT_VIOLATED` | a write broke a named invariant | fix the caller, or change the invariant and generate a migration |
| `X_TENANCY_UNSCOPED` | a query without a tenant predicate | go through the repo |
| `X_PRELOAD_UNKNOWN_RELATION` | `preload('<name>')` named a relation no `references()` produces | pick one of the relation names the error lists, or add the `.references()` call that creates it |
| `X_ENTITY_SEALED_PREDICATE` | a `.sealed()` column named in a filter, an order, a group, an index or an invariant | find the row by another column, or declare `text().sealed({ lookup: true })` for equality |
| `X_ENTITY_SEALED_IN_VIEW` | a `.sealed()` column listed in `$view([...])` | remove it from the list |

Full list with `--json` shapes: [Error codes](Error-Codes). Source: [`docs/idea/02-primitives.md`](https://github.com/developerz-ai/ultimate/blob/main/docs/idea/02-primitives.md), [`docs/idea/10-testing.md`](https://github.com/developerz-ai/ultimate/blob/main/docs/idea/10-testing.md).
