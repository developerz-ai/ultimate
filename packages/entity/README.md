# @ultimat3/entity 🗄️

An entity is **columns + the invariants that hold for every row**. The row type is derived from
the columns: `type Post = typeof posts.$row`. Declare the shape once — repos, migrations, the
admin screen, cache tags and the manifest are all projections of that one call.

`bun add @ultimat3/entity` · guide: [Entities And Migrations](https://github.com/developerz-ai/ultimate/wiki/Entities-And-Migrations)

```ts
import { entity, enumerated, integer, invariant, text, timestamp, url, uuid } from '@ultimat3/entity';

const POST_STATUSES = ['draft', 'published'] as const;

const orgs = entity('orgs', { columns: { id: uuid().primaryKey() } });

export const posts = entity('posts', {
  tenant: 'orgId',
  columns: {
    id: uuid().primaryKey(),
    orgId: uuid().references(() => orgs.id, { onDelete: 'cascade' }),
    slug: text({ max: 80 }),
    title: text({ max: 120 }),
    coverUrl: url().nullable(),
    status: enumerated(POST_STATUSES).default('draft'),
    likeCount: integer().default(0),
    createdAt: timestamp().defaultNow(),
    updatedAt: timestamp().defaultNow().onUpdateNow(),
  },
  invariants: (c) => [
    invariant('post_title_present', c.title.trimmed().minLength(1)),
    invariant('post_slug_unique_per_org', c.unique(['orgId', 'slug'])),
    invariant('post_like_count_non_negative', c.likeCount.atLeast(0)),
  ],
  indexes: [{ on: ['orgId', 'createdAt'], order: 'desc', where: (c) => c.status.eq('published') }],
});

export type Post = typeof posts.$row;

export const PostView = posts.$view(['id', 'title', 'coverUrl', 'status']);
export type PostView = typeof PostView.$row;
```

## `$view` is what leaves the server

`posts.$view([...])` returns a Standard Schema over a subset of the row, so an action names it
directly — `output: PostView` — and the projected type flows on to the client and the component.

| Rule | Detail |
|---|---|
| Keys are checked twice | unknown key ⇒ `tsc` error, and `X_INVARIANT_VIOLATED` at declaration for a JS caller |
| Values are the columns' | each key is parsed by the column that declared it; no second copy of the rule |
| Nothing is invented | a view projects a row that exists — an absent required key is missing data, not a default |
| It is an input too | `input: posts.$view(['title'])` publishes `maxLength` and refuses past it with one issue PER KEY — `path: ['title']`, a `rule` from the column's fact (`string.max` `{ max }`, `enum` `{ values }`, `required`, else `type` `{ type }`) and the column's own sentence (`expected at most 200 characters, got 300`) — so a form binds it to the field. There is no `$input.pick()`: this is it. A generated input (`x exercise`, `.contract()`) draws what each column's `$parse` takes: a calendar day for `date()`, digits that fit for `decimal()`, an http address for `url()`, the declared schema for `json(schema)` (`As of 2026-12`) |
| `$name` | `posts.view.id_title_coverUrl_status` — stable, and legal as an OpenAPI `components.schemas` key |
| It projects | a view carries the schema IR (`node`) the same way every `t.*` schema does, so `output: PostView` reaches OpenAPI, the MCP tool's `outputSchema` and the typed client — `As of 2026-09-05`; before that it validated fine and was refused at registration with `X_SCHEMA_UNSUPPORTED`, so every app re-declared its outputs as `t.object`. Column kinds publish the ROW value's shape: `bigint()`/`decimal()` are strings, `date()` is a `YYYY-MM-DD` string, `money()` is `{ minor, currency, scale? }`, `enumerated()` is an `enum`, a nullable column is `anyOf: [<type>, null]` and still required |

There is no free `view(posts, [...])` function: a projection is reached through the entity, and
every framework member is `$`-prefixed so a column may still be called `name`, `view` or `tenant`.

A view the columns cannot express — a joined `authorName`, a computed `excerpt` — is a hand-written
`t.object({...})`. `t` is re-exported here, the same object `@ultimat3/schema` exports, so that file
still imports one package: `import { entity, t } from '@ultimat3/entity'`.

## A whole row is a record

`posts.$schema` is the whole row as a `t` schema, and its node is branded
(`Symbol.for('ultimate.entity')`, non-enumerable) with the entity's **record projection**. An
action or query whose output names it — bare or wrapped — returns rows the client store adopts,
with no `records:` option anywhere: the envelope is derived from the output schema.

```ts
import {
  entity,
  hasEntityRows,
  recordProjection,
  recordTypeForTable,
  rowsOf,
  t,
  text,
  uuid,
} from '@ultimat3/entity';

const posts = entity('posts', { columns: { id: uuid().primaryKey(), title: text() } });
const Feed = t.object({ items: t.array(posts.$schema), featured: posts.$schema.nullable() });
declare const answer: unknown; // what a handler returned

hasEntityRows(Feed);         // true — static, memoised per node
rowsOf(Feed, answer);        // { posts: { [recordKey]: row } } — null-prototype, same objects
recordProjection(posts);     // { type: 'posts', table: 'posts', key, schema, persist: false }
recordTypeForTable('posts'); // 'posts' — what a changefeed row belongs to
```

| Rule | Detail |
|---|---|
| Survives every wrapper | `t.array`, `t.object`, `t.record`, `t.union` keep the child node by reference; `.nullable()`, `.optional()`, `.default()`, `.describe()`, `.refine()` re-brand the copy they make |
| A partial row is never a record | a `$view`, and any `t.object(...).pick/omit/extend`, carries no brand — it would overwrite a full record |
| Wire shape | type → record key → row: the KEY travels, because a browser cannot compute one without importing the app's `entity()` declarations |
| Union arms | a branded arm claims a value only when every column is an own key of it |
| Record key | the primary key, in DECLARED order; a single key is the value itself (so it equals `$tagFor(id)`'s id), a composite one percent-encodes each part and joins on `:` |
| Missing key | `X_RECORD_KEY_MISSING` — never keyed as `undefined`, because two keyless rows would be one record |
| `persist` | `entity(name, { persist: true })` — default `false`; a browser keeps the records on disk (IndexedDB, per principal) only when declared. Realtime's persister reads `recordProjection(e).persist`, never the declaration |
| `type` / `table` | the entity name (the store's key) and the physical relation (what a changefeed names); two entities over one table are `X_INVARIANT_VIOLATED` from `recordTypeForTable` |

**In browser code import these from `@ultimat3/entity/record`**, never the barrel: the package
declares no `sideEffects`, so the barrel retains ~1 MB of SQL rendering and `@ultimat3/db` a page
never runs, while the subpath retains the projection, the key and the registry and nothing else —
`record-bundle.test.ts` measures both.

## Blessed columns

| Builder | Emits | Why it is the only way |
|---|---|---|
| `uuid()`, `uuid<PostId>()` | `uuid`; `.primaryKey()` defaults to v7 | time-ordered keys keep the pk index append-friendly; the optional brand is declared once and survives to every signature |
| `timestamp()` | `timestamptz` | UTC storage is not a per-table decision; there is no naive variant |
| `money()` | `<name>_minor bigint` + `<name>_currency char(3)` + `<name>_scale integer null` | never a float, never one implied currency. The row value is `@ultimat3/schema`'s `MoneyValue` — the same declaration `@ultimat3/money`'s `Money` is — so a decoded row goes straight to `add()`/`formatMoney()`. A writer may hand a `bigint` — `Insertable` says so on a table, `RowWrite<Row>` at a repository, and every whole-row write narrows it at its own entry, before an invariant or a statement sees it; a minor unit past ±2^53 is refused there and on read, never rounded. `scale` is the decimal exponent `minor` counts in when it is not the currency's own (`{ minor: 2, currency: 'USD', scale: 6 }` is $0.000002); NULL in the column means "the currency's own minor unit" and round-trips as an ABSENT key, never as `0` |
| `enumerated(v)` | `text` + CHECK | a variant is a one-line migration, not `ALTER TYPE` |
| `tz(zones)`, `locale(tags)` | `text` + CHECK, `Intl`-validated at declaration | an offset is not a time zone |
| `text({ max })`, `integer()`, `boolean()`, `url()` | `text`/`integer`/`boolean` + CHECK | format is enforced by the database too. Text with a NUL is refused: Postgres cannot store one. Half a surrogate pair (an emoji cut by `slice()`) is stored as U+FFFD, as Postgres does, and logged once per column (`entity.text.half_character`). `url()` judges the STORED text against its CHECK (`^https?://`), so leading whitespace, a tab inside the scheme and `https:/a.b` are refused here rather than by a raw `23514` |

Chain: `.primaryKey()` · `.nullable()` · `.unique()` · `.default(v)` · `.defaultNow()` ·
`.onUpdateNow()` · `.references(() => other.id, { onDelete, crossTenant })` · `.tenant()` · `.column(name)` ·
`.sealed()` (`text()` only).
Physical names are derived from the property key (`orgId` → `org_id`); a name is written once, or
never — `.column()` is the exception, and it exists for tables this framework did not create.

## A sealed column

A credential column is declared `.sealed()`. The row type stays `string`; the database never sees
the plaintext.

```ts
import { database, entity, text, uuid } from '@ultimat3/entity';

export const connections = entity('connections', {
  columns: {
    id: uuid().primaryKey(),
    label: text({ max: 80 }),
    password: text({ max: 200 }).sealed(), // opaque: read and written, never compared
    token: text().nullable().sealed(),
    email: text().sealed({ lookup: true }).unique(), // deterministic: equality only
  },
});

const db = database({ connections });

export async function passwordFor(email: string): Promise<string | null> {
  const row = await db.connections.where({ email }).one();
  return row?.password ?? null; // the plaintext — on the server, and nowhere else
}
```

| Fact | |
|---|---|
| Builder | `text()` only — `text().sealed()`, in any order with `.nullable()`, `.unique()`, `.column()`. A sealed number or date does not compile |
| Stored | `x1.<keyId>.<iv>.<ciphertext+tag>` from `@ultimat3/core`'s `seal()`, in a plain `text` column. No new SQL type; a `text({ max })` bound is checked against the plaintext before sealing and emits no CHECK |
| Key | the master key `x secrets` manages. No key is `X_SEAL_KEY_MISSING` — the plaintext is never stored instead |
| Purpose | derived: `entity:<table>.<column>`, physical names. Never stated, so two columns cannot share one; a value copied between sealed columns does not open. Renaming the table or the column is a re-seal — pin the name with `.column()` |
| Both drivers | `memoryDriver()` seals too; `memoryRepo(entity, seed)` refuses a seed for a sealed entity (`insertAll` instead) |
| The seam | `sealedRepo(entity, repo)` — both driver factories return through it, so `database()`'s handle and a hand-held `postgresRepo(entity)` agree. A driver written outside this package returns through it too |
| Cost | the key ring is resolved ONCE per repository call, however many values it seals or opens — a 500-row page is one resolution, not a thousand |
| Retry | `X_ENTITY_SEALED_PREDICATE` and `X_ENTITY_SEALED_IN_VIEW` are registered `terminal` (`ENTITY_ERROR_RETRY`): a job stops on its first attempt |

**What leaves the server: nothing.**

| Path | Sealed column |
|---|---|
| `entity.$schema` (an action's or query's `output`) | absent from the node and from the parsed value; the type is `WireRow` — the row without it |
| `entity.$view([...])` | `X_ENTITY_SEALED_IN_VIEW` |
| a record (`rowsOf`, `recordProjection`, the `persist: true` browser store) | dropped from every collected row; `projection.sealed` lists them |
| an `entity.row` event | dropped from `before` and `after` |
| `decodeRow` on a write-ahead-log row | the stored string, never the plaintext (`@ultimat3/realtime` drops the property before a change leaves) |
| a repository row serialised whole — a `query`'s rows, a loose `output`, a log line, an error's `meta`, an island prop, a job payload, a cache tier | absent: the property is **server-only** (below) |
| `{ token: row.token }` — the secret named by hand | leaves. Naming it is the one read there is |
| `$parse`, `$row`, the repository | the whole row, plaintext included — server code only |

**A sealed property is server-only**, `As of 2026-10`: own, readable and writable, **not
enumerable**. `row.password` is the plaintext; nothing that walks the row sees it.

| | |
|---|---|
| Reads it | `row.password`, `const { password } = row`, `update(id, row)` and `insert(row)` with the row passed whole |
| Does not | `JSON.stringify(row)`, `{ ...row }`, `Object.keys` / `entries` / `assign`, `structuredClone(row)` |
| Prints it | `console.log(row)` / `Bun.inspect(row)` — log through `logger` |
| A spread patch | `update(id, { ...row, label })` leaves the stored secret alone |
| A spread insert, required column | `X_INVARIANT_VIOLATED` naming the column and the rewrite: `insert({ ...row, password: row.password })` |
| A spread insert, **nullable** column | stores NULL — silent; an absent nullable column is a legal insert. Name it: `{ ...row, token: row.token }` |
| `select({ password: true })`, `preload()` | the row keeps it, still server-only |

**Testing a sealed row.** `toEqual` walks enumerable properties, so it cannot see the secret:
`expect(row).toEqual({ …, password })` fails with an empty diff, and `expect(a).toEqual(b)` passes
over a wrong one. Write one of:

| Assertion | Compares |
|---|---|
| `expect(row).toEqualRow({ id, label: 'primary', password: 'hunter2' })` | every own property (`@ultimat3/testing`) |
| `expect(row.password).toBe('hunter2')` | the one property, by name |
| `expect(row).toMatchObject({ password: 'hunter2' })` | the named subset |

`toEqualRow` compares every own property and names what differs — a server-only one by name,
never by value. No key is needed in a test: `@ultimat3/testing/preload` installs a throwaway one
when the app supplied none.

**What the database may compare: nothing, or equality.**

| Use | `.sealed()` | `.sealed({ lookup: true })` |
|---|---|---|
| `where` / `andWhere` `eq`, `in` | compile error; `X_ENTITY_SEALED_PREDICATE` at runtime | allowed — rewritten to the stored string |
| `andWhere(column, 'is-null')` / `'is-not-null'` | allowed — `null` is stored as NULL, never sealed, so presence is not a secret | allowed |
| any other operator, `orderBy`, `countBy`, an aggregate, a cursor | refused | refused |
| `.where(…).updateAll()` / `.deleteAll()` **chain predicate** | as a read: `eq`/`in` refused, a null test allowed | as a read: `eq`/`in` matched, a null test allowed |
| `updateWhereReturning(filter, …)` **equality filter** | refused | refused, lookup included — chain it, or find the row and write by id |
| `.unique()`, a unique index, an upsert conflict target | refused | allowed |
| a plain index | refused | allowed, unordered |
| an invariant other than `unique` | refused | refused — a CHECK would read ciphertext |
| `.default()`, `.primaryKey()`, `.tenant()`, `.references()`, `.searchable()` | refused on the chain | refused on the chain |

`lookup` **reveals equality**: two rows holding one value store one string. Never for a low-entropy
value — a boolean, a status, a PIN.

**During a key rotation** a lookup value has one stored form per declared key, so equality reads
through `in (…)` over `sealAll()` and `.unique()` holds per key. `x doctor` reports
`X_SEAL_RESEAL_PENDING` until every row is rewritten (`update(id, { column: row.column })` seals
under the current key) and the retired key is dropped (`x secrets rotate --drop <keyId>`).

**A column that already holds plaintext is migrated, never tolerated.** A stored value that is not
a sealed value is `X_SEAL_INVALID`, always. Expand, backfill, contract:

| # | Step | Edit |
|---|---|---|
| 1 | expand | add `passwordSealed: text().nullable().sealed()` beside `password`; `x db gen "add sealed password"`; `x db migrate` |
| 2 | backfill | a `backfill()` over `db.connections.andWhere('passwordSealed', 'is-null')` — only the rows still to seal — whose `handle` runs `update(row.id, { passwordSealed: row.password })` per row. Idempotent, so a replayed page is harmless |
| 3 | switch | readers and writers use `passwordSealed` |
| 4 | contract | delete `password`; declare `password: text().sealed().column('password_sealed')` — the purpose follows the physical name, so nothing is re-sealed; `x db gen "drop plaintext password"` |

The full recipe with the `backfill()` declaration: [Entities and migrations](../../wiki/Entities-And-Migrations.md#sealing-a-column-that-already-holds-data).

## Wide columns

The vocabulary an EXISTING schema needs. The blessed set above is a decision the framework made
for a table it was going to create; these are the shapes a table already has, `As of 2026-08`.

| Builder | Emits | Row type, and why |
|---|---|---|
| `json(schema)` | `jsonb` | the schema is **required**: a `json()` returning `unknown` is the `any` hole this framework forbids, and a column is the worst place for one — the value arrives from the database as often as from a caller. The object is bound as an object, never as JSON text |
| `decimal({ precision, scale })` | `numeric(p, s)` | a `string`, the exact digits. Money is the one decimal with an opinion (integer minor units + a currency); this is every other one, and a value with more decimal places than the column stores is refused rather than rounded. A whole part of `0` counts no digit, so `numeric(2, 2)` holds `0.50` |
| `date()` | `date` | `@ultimat3/time`'s `PlainDate` — a calendar date, no time, no zone. `effective_on` is the date a rate applies, and as a `timestamptz` it is a different date on either side of midnight for half the planet |
| `bigint()` | `bigint` | a decimal `string`. A JS `bigint` is what `JSON.stringify` throws on and a `number` loses digits past 2^53 — which is exactly where a legacy `int8` key lives. Both driver spellings (a string from Bun's `sql`, a `bigint` from PGlite) arrive as one. Bounded at `int8` (−2^63 … 2^63−1): one past either end is refused where Postgres answers `22003` |
| `bytes()` | `bytea` | a plain `Uint8Array`, normalised: Bun's `sql` returns a `Buffer` and PGlite a `Uint8Array`, and the two do not serialise alike |
| `arrayOf(column)` | `<element>[]` | `readonly T[]`, each member parsed by the element column it was given. Money and nested arrays are refused — an element is one scalar column. Read by the declaration, not by the driver: `Bun.SQL` hands `uuid[]` back as its text literal (`'{…}'`) and PGlite as an `Array`, and both decode to the same row |

## Adopting an existing table

Three overrides, and together they are what makes a schema Ultimate did not generate declarable
at all. Nothing here changes what an entity without them emits.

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

| Override | What follows it |
|---|---|
| `entity(name, { table })` | every statement, index name and foreign key. The entity NAME stays the framework's key — the registry, the cache tag (`entity:account`), `x entities show` and every relation are keyed by it, so another `table:` never moves a cache tag or a policy. An entity you rename keeps its rows with `table: '<old name>'`; without it `x db gen` sees one table gone and one new, and refuses. `--allow-destructive` drops the old one with its rows, unless the migration's name asks to rename it |
| `.column(name)` | the DDL, the binding, the decoder, the predicate, the sort key, the cursor. Name it LAST in a chain — the link returns the general column, and only `uuid()` and `timestamp()` keep their own methods across it |
| `money({ columns })` | per part, merged over `<name>_minor` / `<name>_currency` / `<name>_scale`, so a table that renamed one does not restate the other two. `scale: null` says the table has no scale column: every amount is then at the currency's own minor unit, which is what an absent scale already means |

A physical name is checked where it is written — lower-case letters, digits and underscores, at
most the 63 bytes Postgres truncates at — because it is spliced into every statement as an
identifier.

**What is not adoptable yet**, `As of 2026-08`: a `numeric` money column with no currency column
beside it (`money()` is two columns by construction — declare it `decimal()` and keep the currency
in the app), a Postgres `enum` TYPE (`enumerated()` emits a CHECK, not a `CREATE TYPE`), and a
composite type.

## Branded ids

```ts
import { database, entity, uuid } from '@ultimat3/entity';

type PostId = string & { readonly __brand: 'PostId' };
type UserId = string & { readonly __brand: 'UserId' };

const users = entity('users', { columns: { id: uuid().primaryKey() } });
declare const postId: PostId;

export const posts = entity('posts', {
  columns: { id: uuid<PostId>().primaryKey(), authorId: uuid<UserId>().references(() => users.id) },
});

const db = database({ posts });
const post = await db.posts.where({ id: postId }).one();   // PostId — a UserId here is a compile error
```

The brand is declared once, on the column, and carried by the whole chain: `RowOf`, `Insertable`,
`Repo.findById/update/delete` and `Table.update/delete`, whose id parameters are `IdOf<Row>` —
the type the entity's own `id` column declared. `IdOf` collapses to `string` for a row that
declared no brand and for a composite key, so an unbranded entity reads exactly as it always did.
`findById` is the `Repo`'s alone (`postgresRepo(posts).findById(id)`); on the `db` handle the same
read is `db.posts.where({ id }).one()`.
Nothing is checked at runtime: a brand has no witness, `$parse` still validates the uuid, and
`type-pins.ts` is where the claim is enforced.

## Invariants run twice

One declaration, two enforcement points: the app checks it on every write, and the migration
emits it. A bulk import or a `psql` session hits the same rule.

The DDL is `@ultimat3/db`'s — one renderer, reading `$describe()`, so what `x db gen` writes is the
only spelling there is. On a table this migration creates the check is an inline clause; on one that
already exists it is the `alter table` beside it.

```sql
alter table "posts" add constraint "posts_post_like_count_non_negative_check" check (like_count >= 0);
create unique index "posts_post_slug_unique_per_org_key" on "posts" ("org_id", "slug");
```

A rule written as a JS predicate — `c.slug.matches(isValidSlug)`, `c.satisfies(fn, [...])` —
still runs on write, reports `kind: 'assert'` and `sql: null`, and is what `x verify` warns
about: a rule the database does not know is a rule a migration script can violate.

A `RegExp` is not a predicate and does reach the database: `c.slug.matches(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)`
is `kind: 'check'` and emits `slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$'`. The **same string** runs in both
places — nothing is translated — so a construct the two engines read differently is REFUSED where it
is written, with the portable spelling in the `fix` where one exists (`\w` -> `[A-Za-z0-9_]`, `.` ->
`[^\n\r]`) and the app-only predicate where none does (`\b` is a word boundary to `.test()` and a
BACKSPACE to Postgres). `i` becomes `~*`; every other flag is refused. Also refused, because
Postgres rejects the CHECK or answers it differently: an astral character (Bun writes `/😀/` as a
surrogate pair `\uD83D\uDE00`), a repetition bound past 255 (`{256}`), a `-` straight after a range
or `\d` inside a class unless it is last (`[a-z-9]`), and a quantified lookahead (`(?=a)*`).

`isNull()` / `isNotNull()` are the only pair in the vocabulary TOTAL over NULL — `IS NULL` answers
true or false for every input, and the app side reads an ABSENT key and a stored `null` as one value.
`iff(a, b)` is the biconditional over two predicates, rendered `(a) = (b)`, which is what Postgres
spells one as:

```ts
import { entity, enumerated, iff, invariant, timestamp, uuid } from '@ultimat3/entity';

export const publishable = entity('publishable', {
  columns: {
    id: uuid().primaryKey(),
    status: enumerated(['draft', 'published']).default('draft'),
    publishedAt: timestamp().nullable(),
  },
  invariants: (c) => [
    invariant('post_publish_coherent', iff(c.status.eq('published'), c.publishedAt.isNotNull())),
    // check ((status = 'published') = (published_at is not null))
  ],
});
```

`eq` and `atLeast` take a column of the same row as well as a value: `c.endsAt.atLeast(c.startsAt)` is
`check (ends_at >= starts_at)`, over two numbers, two instants or two days (`As of 2026-12`). A column of another entity
(`whereColumns(orgs).seats`) is refused by `atLeast` and logged by `eq`
(`entity.invariant.foreign_column`), which compares this table's own column of that name.

A `satisfies(fn, [...])` that could be written this way should be: only one of the two reaches the
database, and `x verify` reports the other as a rule the database does not know.

## One typed handle

```ts
import { database, entity, timestamp, uuid } from '@ultimat3/entity';

const orgs = entity('orgs', { columns: { id: uuid().primaryKey() } });
const posts = entity('posts', {
  tenant: 'orgId',
  columns: { id: uuid().primaryKey(), orgId: uuid(), createdAt: timestamp().defaultNow() },
});
declare const orgId: string;

export const db = database({ orgs, posts });

db.posts.where({ orgId }).orderBy('createdAt').limit(50).page(); // { rows, nextCursor, hasMore }
```

`db.posts` exists because `posts` was declared. Pagination is **cursor-only**: `OFFSET` is wrong
under concurrent writes, because an insert before the offset shifts every later page and the
client silently skips and repeats rows.

The page is `@ultimat3/core`'s `Page` — the one page shape, the same a `query`'s `.page()` answers
(this package's own `Page`, `{ rows, nextCursor }` with no `hasMore`, left in 25.0.0). `nextCursor` is `null`
exactly when `hasMore` is false, so `while (page.hasMore)` stops on the last page.

`nextCursor` is signed by `@ultimat3/core` and scoped to the plan that produced it — this entity,
these filters, this sort order. A tampered cursor, or one taken from another listing, is
`X_CURSOR_INVALID` rather than a silent page one. The page size is deliberately outside the scope:
asking for a bigger next page is the same query.

The primary key is appended as the final sort key **in the last declared key's direction**, so
`orderBy('createdAt', 'desc')` runs `created_at desc, id desc` — one direction throughout, which is
what `indexes: [{ on: ['createdAt', 'id'], order: 'desc' }]` can cover and what lets the seek go out
as the row comparison `(created_at, id) < ($1, $2)`. Write the mixed order yourself
(`.orderBy('createdAt', 'desc').orderBy('id', 'asc')`) and you get it, spelled out as an or-chain.

A **nullable** sort key orders rather than being refused: `asc nulls last`, `desc nulls first` —
written into the statement rather than inherited from the server, and the same spelling
`@ultimat3/query` uses. `posts.orderBy('publishedAt', 'desc')` on a nullable column pages correctly
in both drivers; the cursor carries "this row had none" as a position of its own. The one ordering
still refused is a nullable **primary-key** column, which no tiebreak can make total.

`orderBy` on a `json`, `bytes` or array column is refused where the plan is built, at any row count
(`X_INVARIANT_VIOLATED`). It has no position a cursor can carry: it paged wrongly or threw past page
1. Order by a scalar.

A `timestamp()` sort key is carried at the column's own **microsecond** precision, not at the
millisecond a JS `Date` holds: the read projects the instant as text beside the column and the seek
binds all six digits. Without it a `desc` page over rows sharing one millisecond — which
`defaultNow()` produces routinely — served some of them on no page at all. Cursors do not survive
that change: one minted by an older version is `X_CURSOR_INVALID`.

**A page is bounded whether or not the caller bounded it.** `DEFAULT_PAGE_SIZE` (50) covers the read
nobody sized; `MAX_PAGE_SIZE` (10,000) covers the one they did — `limit(input.pageSize)` on a number
that arrived over the wire is the same production incident with an argument in front of it. A page
size that is not a whole number of rows in `1..MAX_PAGE_SIZE` is `X_INVARIANT_VIOLATED` on the chain
and again inside the plan both drivers build, so `findMany({ limit })` straight at the repository
cannot route around it. `inBatches(size)` is the call that means "every row" — one page per
statement, never a table in memory.

A page is bounded in bytes too: `MAX_PAGE_BYTES` (64 MiB), weighed on the raw rows before decode
(the projected page in memory and on a custom store) — past it `X_ENTITY_PAGE_TOO_LARGE`, naming a
`select(…)` and a `limit(n)` that fits.

`DEFAULT_PAGE_SIZE`, `MAX_PAGE_SIZE`, `MAX_PAGE_BYTES` and `MAX_ASSERTED_ROWS` are exported, beside
`N_PLUS_ONE_THRESHOLD` and for the same reason: an action validating its own `pageSize` input
against a hardcoded `10_000` is a second declaration of one number, and the second one goes stale.

## Iterating every row

`As of 2026-08`. A page is bounded on purpose, so reading a whole table is a loop — and the loop is
the terminal, not something the caller writes around `page()`:

```ts
// One statement per batch, one page of rows in memory at a time.
import { database, entity, text, uuid } from '@ultimat3/entity';
import { type Ctx } from '@ultimat3/core';

declare const checkpoint: string | null;
declare const deadline: Date;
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
const checkpoints = entity('checkpoints', {
  columns: { id: uuid().primaryKey(), cursor: text().nullable() },
});
const db = database({ checkpoints, members, posts });
declare const id: string;
declare const orgId: string;
declare const ctx: Ctx;

for await (const batch of db.posts.where({ orgId }).preload('author').inBatches(500)) {
  await search.index(batch);
}

// Stopping early is cheap: the position survives, so the next run resumes where this one stopped.
await using batches = db.posts.where({ orgId }).after(checkpoint).inBatches(500);
for await (const batch of batches) {
  await search.index(batch);
  if (ctx.clock.now() > deadline) break;
}
await db.checkpoints.update(id, { cursor: batches.cursor });
```

Every batch is the page `page()` would have returned at that position — same filters, same tenancy,
same soft-delete visibility, same `select()`, same `preload()` — so there is no second read path to
learn or to drift.

| | |
|---|---|
| Statements | one per batch, each asking for one row past it, exactly as `page()` does. An empty batch is never yielded |
| Position | keyset, never OFFSET: a row written mid-iteration cannot make the loop skip or repeat one. `after(cursor)` starts it, `.cursor` is where it stopped, `null` once exhausted |
| Closing | `break`, `return` and a throw all stop the next statement; `await using` is the same guarantee for a handle kept in a variable, and `close()` is idempotent. One handle is one iteration — a second `for await` continues it rather than restarting the table |
| Refusals | on the chain, not one batch later: a size that is not a whole number of rows between 1 and `MAX_PAGE_SIZE` (10,000), a `limit()` on the same chain (one number, two meanings), and an ordering no cursor can carry — a nullable sort column, which a result that fits in one batch would otherwise hide until the table grew |
| Tenancy | the plan's, as everywhere else: an unscoped chain is `X_TENANCY_UNSCOPED` on its first batch |

## Aggregates

```ts
import { database, entity, integer, money, timestamp, uuid } from '@ultimat3/entity';

const payments = entity('payments', {
  columns: {
    id: uuid().primaryKey(),
    orgId: uuid(),
    amount: money(),
    installments: integer().default(1),
    paidAt: timestamp(),
  },
});
// No tenant column, because an estimate is the whole TABLE's: a tenant-scoped entity is refused.
const events = entity('events', { columns: { id: uuid().primaryKey(), at: timestamp() } });
const db = database({ payments, events });
declare const orgId: string;
declare const since: Date;

await db.payments.where({ orgId }).andWhere('paidAt', 'gte', since).sum('amount');
// { minor: 128400, currency: 'EUR' }

await db.payments.where({ orgId }).avg('installments'); // '2.500000'
await db.payments.where({ orgId }).max('paidAt');       // Date | null
await db.events.approximateCount();                     // 12_400_000 | null
```

Over exactly the rows `count()` counts — the chain's filters, its tenancy and its soft-delete
visibility, never its page.

| | |
|---|---|
| Never a float | `sum`/`avg` answer decimal **text** whatever the column was (the sum of a million `integer` rows is not an `integer`, and `Number()` past 2^53 loses digits); money answers `MoneyValue` in integer minor units; `min`/`max` answer the row's own type |
| Empty set | `null` in every function, which is what SQL answers — a `0` would claim rows were seen. `count()` is `0`, and that is the distinction |
| `avg` | one fixed scale (6 digits), rounded half away from zero from the exact rational, so both drivers land on one number — at any magnitude: Postgres' own `avg(bigint)` keeps about sixteen significant digits, so the statement does the integer arithmetic itself (`averageSql`, `As of 2026-11`) |
| Refused | `min`/`max` on `text` (ordering is the database's collation there and JS code-unit order here); `avg` over money (every answer would be a silent rounding of a fraction of a minor unit — `sum()` and `count()` instead, dividing where the rounding is a decision); an amount covering more than one currency **or scale** (a scale that is the currency's own is none, `As of 2026-12`); a money amount past ±9007199254740991 minor units, `Number.MAX_SAFE_INTEGER`, beyond which a JS number no longer tells one amount from the next: the refusal has it as text in `meta.minor`, and its `fix:` reads it there as a bigint |
| `approximateCount()` | `reltuples` out of `pg_class`, constant time, because `count(*)` walks every visible row and no index can make it cheaper. The whole **table** — a filtered chain, every tenant-scoped entity and every soft-deleting one (`reltuples` counts the deleted rows) are `X_APPROXIMATE_COUNT_FILTERED`, and `null` means the table has never been analysed |

## The operator vocabulary

`andWhere(column, op, value)` takes one of `OPERATORS` — `eq`, `neq`, `in`, `gt`, `gte`, `lt`,
`lte`, `like`, `is-null`, `is-not-null`, `contains`, `contained-by`, `overlaps`, `has-key`,
`matches` — and the `Operator` type is derived from that one list. An op outside it (`'>'`, `'GT'`)
is `X_ENTITY_OPERATOR_UNKNOWN` on the `andWhere` line, and in both drivers for a hand-built plan —
never an empty result. The `fix` names the operator meant: `>`→`gt`, `>=`→`gte`, `<`→`lt`,
`<=`→`lte`, `=`→`eq`, `!=`/`<>`→`neq`. `isOperator(value)` is the same test, for an op read off
the wire.

An operand is read by the column's kind, once for both drivers (`predicate-operand.ts`):

| Column | Operand | Both drivers |
|---|---|---|
| `timestamp()` | a `Date` or ISO text with `Z`/an offset | compared as that instant |
| `timestamp()` | zoneless ISO text (`'2026-01-01'`, `'2026-01-01T10:00'`) | read as UTC in both drivers, never the server's `TimeZone` |
| `timestamp()` | a number | `X_INVARIANT_VIOLATED` — epoch milliseconds are no instant Postgres parses |
| `timestamp()` | a `Date` outside years 0001–9999, or text in year `0000` | `X_INVARIANT_VIOLATED` — Postgres reads an instant as ISO text with a four-digit year. A write is refused the same way, at its entry; a row the server already holds outside the range still reads (`As of 2026-11`) |
| `date()` | a `Date` | its UTC calendar date (`plainDateUtc`), as `$parse` writes one |
| `date()` | ISO text, padded or not (`'2026-3-29'`), a time after it ignored | that date. Other spellings (`'03/29/2026'`) are the server's `DateStyle` to read |
| `integer()` / `bigint()` | a fraction (`1.5`, `'1.5'`, `'1e1'`) | `X_INVARIANT_VIOLATED` — round it to the bound you mean |
| `integer()` / `bigint()` | a whole number the column has no room for (`/orders/99999999999`) | equals no row, as text that is no uuid does; a range answers by arithmetic: `lt` every non-NULL row, `gt` none. Never `22003` (`As of 2026-12`) |
| `integer()` / `bigint()` / `decimal()` / `boolean()` / `date()` / `text()` | what the kind cannot hold: `'abc'`, `''`, `'2026-02-30'`, a NUL | equals no row under `eq`/`in`, every row under `neq` in a read; a bulk update or delete with that `neq` is `X_WRITE_UNFILTERED`, as it excepts no row (a uuid column's too); `gt`/`gte`/`lt`/`lte` are `X_INVARIANT_VIOLATED` (`As of 2026-12`) |
| `decimal()` · `boolean()` | a spelling Postgres parses: `'1e1'`, `'.5'` · `'true'`, `'off'`, `'0'` | the value it names, on both drivers |
| `money()` | a part, `andWhere('price.currency', 'eq', 'EUR')` or `'price.minor'` | that column, under every operator its kind has; both compile (`As of 2026-12`). A whole amount takes a NULL test only, and `'price.scale'` is no part: it says which units `minor` counts. A part of any other column, a `json()` amount included, is `X_INVARIANT_VIOLATED` on both drivers |
| `json()` | any JSON value, under `eq`/`neq`/`in` | compared as `jsonb` compares it: keys in any order, numbers by amount, a list in its own order, a nested `null` as a value. A bare `null` operand is the test for SQL NULL; the JSON `null` a NOT NULL column can store is `andWhere(column, 'contained-by', null)`, and every row but those `andWhere(column, 'neq', { toJSON: () => null })`. What no `jsonb` holds is `X_INVARIANT_VIOLATED`, at any depth: a bigint, a function, a `Map` or `Set` with no `toJSON()` of its own, `NaN`, an invalid `Date` (one that a getter answers is not asked for again, and is the `null` JSON writes of it), `undefined` in a list or from a getter, a value whose `toJSON()` answers `undefined`, a cycle, `JSON.rawJSON` of a number JS rounds, text with a NUL or half an emoji. JSON text of such a value is refused too, and of a number `numeric` does not hold (`'1e131072'`). A key that is `undefined` is left out, so the filter asks for less than it looks: logged once per column (`entity.json.unset_key`), and 34.0.0 refuses it. An `updateAll` or `deleteAll` by a `contains` or a `neq` goes on without that key, but is `X_WRITE_UNFILTERED` where an object lost every key it had, at any depth and in what a `toJSON()` answered too: `{ account: { id: undefined } }` is `{ account: {} }` then, so `contains` would reach every row whose `account` is an object, and `neq` every row but those whose whole value is `{ account: {} }`: one with another key beside it is reached. `{ account: {} }` as written is meant, and answered. The operand is read once per call, before the first statement: a `toJSON()` that answers another value the next time is not asked. A custom driver finds the plain value in its plan, with two exceptions: a string that a `toJSON()` answered and JSON's `null` stand there as `{ toJSON }`, since by themselves they are read as JSON text and as SQL NULL. `matchesPredicate` reads each of them; a driver that compares by itself asks such an object for its `toJSON()` (`As of 2026-12`) |
| `json()` | the same, under `contains` / `contained-by` | read as the JSON it is sent as, on both drivers, and refused by the same rule: dropped, `{ a: () => 1 }` was `{}`, which every object contains. A string is always that string here, `'5'` never the number, and `null` is JSON's `null` (`As of 2026-12`) |
| `json()` | a string that is JSON text (`JSON.stringify(value)`), under `eq`/`neq`/`in` | the value the text spells, never that very string: it was the only operand Postgres answered, and finds what it found. Logged once per column (`entity.json.text_operand`); 34.0.0 finds the string only. Pass the value itself. Two values cannot stand by themselves: `null` is the test for SQL NULL, and a held string that is JSON text (`'5'`) is read as the number until then. Pass `{ toJSON: () => null }` and `{ toJSON: () => '5' }`, which mean the same before and after; the notice prints what goes in place of the text, for one item of an `in` list the item alone |
| every kind but `text()` / `char()` / `bytes()` | any `like` | `X_INVARIANT_VIOLATED` — a pattern matches text; a number is matched by range, a `uuid`, `boolean`, instant, date, `jsonb` or array by value (`As of 2026-11`) |
| `uuid()` | any spelling Postgres parses — upper case, no hyphens, `{braces}` | the one value it names, in `eq`/`neq`/`in`, `findById` and a batched lookup |
| `uuid()` | text that is no uuid, under `eq`/`neq`/`in` | a value no row equals: `eq`/`in` match nothing, `neq` every row; `findById` is `null`, `update`/`delete` are `X_NOT_FOUND` — never `22P02`. It is not bound, so the statement reads `1 = 0` (`As of 2026-11`) |
| every kind but `json()`, `bytes()` and `arrayOf()` | an `in` list of 32,768 values or more, not counting a `null` and what the kind cannot hold | one parameter on Postgres (`= any($1)`), so a list past the 65,535-bind limit answers (`As of 2026-11`). A shorter one is a parameter a value |
| `json()` | an `in` list of two values or more | one parameter on Postgres, a JSON list (`As of 2026-12`) |
| `bytes()` · `arrayOf()` | an `in` list | a parameter a value; past 65,535 values `X_INVARIANT_VIOLATED` in both drivers |
| `arrayOf()` | a list, under `eq`/`neq`/`in` · a range | element by element, in order (`array_eq` · `array_cmp`), each by the element's kind |
| a kind with no such operator | `contains`, `contained-by`, `overlaps`, `has-key` | `X_INVARIANT_VIOLATED` in both drivers: `contains` reads text, `json()` or an array, `contained-by` `json()` or an array, `overlaps` an array, `has-key` `json()` |

## A predicate tree: `andWhereNode`

`andWhereNode(node)` (`As of 2026-11`) adds one predicate TREE to a chain, AND-ed with the rest —
the one way to say `or`, an `and` inside it, or a relation hop. One statement either way.

| Node (`PredicateTree<Row>`: a `PredicateNode`, or one with a `none` in it) | Compiles to |
|---|---|
| `{ column, op, value? }` | a leaf, exactly `andWhere(column, op, value)` |
| `{ or: [...] }` | `( … or … )`; `[]` is `1 = 0` |
| `{ and: [...] }` | `( … and … )`; `[]` is `true` |
| `{ via: { column, entity, target }, where: [...] }` | `"column" in (select "target" from <entity's table> where …)` |
| `{ none: { column, entity, target }, where: [...] }` | `not exists (select 1 from <entity's table> where "target" = "column" and …)`: the rows with NO related row (`As of 2026-12`) |

```ts
import { database, entity, text, timestamp, uuid } from '@ultimat3/entity';

const posts = entity('posts', {
  columns: {
    id: uuid().primaryKey(),
    authorId: uuid(),
    audience: text({ max: 10 }),
    publishedAt: timestamp().defaultNow(),
    deletedAt: timestamp().nullable(),
  },
});
entity('friendships', {
  columns: { id: uuid().primaryKey(), userId: uuid(), friendId: uuid() },
});
const db = database({ posts });
declare const me: string;

await db.posts
  .where({ deletedAt: null })
  .andWhereNode({
    or: [
      { column: 'authorId', op: 'eq', value: me },
      { column: 'audience', op: 'eq', value: 'public' },
      {
        via: { column: 'authorId', entity: 'friendships', target: 'friendId' },
        where: [{ column: 'userId', op: 'eq', value: me }],
      },
    ],
  })
  .orderBy('publishedAt', 'desc')
  .limit(20)
  .all();
```

- **A hop is planned through its TARGET's tenant guard** (`via-scope.ts`, in `readPlan`): the
  acting actor's tenant and the target's soft delete apply inside the subselect; outside a request
  its `where` must name the tenant (`X_TENANCY_UNSCOPED`). An untenanted target behind a tenanted
  source must declare `shared:` or `global:`. A hop value no `readPlan` scoped is refused by both
  drivers.
- **`none` is not `not in`.** A NULL `target` matches nothing instead of emptying the answer, and a
  row whose own `column` is NULL has no related row, so it is answered. An `undefined` anywhere in its
  `where`, in a list too, is refused in a read as well: it matches no row there, so every row here
  would be answered. So is one between two columns of different kinds, and in memory one into an entity
  no `database()` call gave the driver: neither ever finds a row.
- **A `none` is for a read. An `updateAll()` or `deleteAll()` over one is `X_WRITE_UNFILTERED`**, wherever
  in the tree it stands: a `none` that finds nobody spares nobody, and nothing can prove of a filter that
  it finds somebody. Read the rows, then write by key.
- `entity` is a registered entity NAME; `column`, `target` and every inner column must be declared
  and not sealed; at most `MAX_PREDICATE_DEPTH` (4) levels. Each refusal is
  `X_ENTITY_PREDICATE_NODE_INVALID`, on the chain line.
- Leaf columns are typed by the row at the top and inside every group; a hop's inner level is the
  target's and takes any string. A `ScopedNode` — what `@ultimat3/query` hands a provider on
  `RowWindow.nodes` — is accepted as is.
- Memory resolves a hop to an `in` list from its other tables (`memory-via.ts`); Postgres runs the
  subselect. `entityDriverConformance`'s `TREE_CHECKS` hold both, tenancy included.
- A `defineDriver` store takes a tree only under `predicate:or` / `predicate:via`, else
  `X_DRIVER_UNSUPPORTED` before the store is called; nothing in process can judge a hop row by row.
  A `none` hop has no capability and is always refused there (`meta.capability: 'none'`).

## Filtering inside a json() or arrayOf() column

```ts
import { arrayOf, database, entity, json, text, uuid } from '@ultimat3/entity';
import { t } from '@ultimat3/schema';

const posts = entity('posts', {
  columns: {
    id: uuid().primaryKey(),
    tags: arrayOf(text({ max: 40 })),
    settings: json(t.object({ notify: t.object({ email: t.boolean }) })),
  },
});
const db = database({ posts });

await db.posts.andWhere('tags', 'contains', ['release']).all();
await db.posts.andWhere('tags', 'overlaps', ['release', 'beta']).all();
await db.posts.andWhere('settings', 'contains', { notify: { email: true } }).all();
await db.posts.andWhere('settings', 'has-key', 'notify').all();
```

`contains` is `@>`, `contained-by` is `<@`, `overlaps` is `&&`, `has-key` is the `?` operator,
written schema-qualified as `operator(pg_catalog.?)` — the function form `jsonb_exists(col, $1)` is
the same test and the planner will not match a GIN index to it. Their
meaning is Postgres', to the letter, in both drivers — including that the array-contains-a-primitive
exception applies at the **top level only** and to **primitives only**, and that `&&`'s empty
operand overlaps nothing where `@>`'s is contained by everything. Two more rules both drivers hold:
a NULL **array element** equals nothing, itself included, on either side of `@>`, `<@` and `&&`
(a `jsonb` `null` is a value and still equals itself); and `has-key` takes a **string** key — any
other operand matches no row, never `String(operand)`.

There is no jsonpath expression operator: `contains` already matches nested structure, and a path
language inside the query language would be a second way to ask one question. `&&` on a `jsonb`
column is refused, because Postgres has no such operator.

Declare the index those operators need, or every one of them is a sequential scan:

```ts
import { arrayOf, entity, json, text, uuid } from '@ultimat3/entity';
import { t } from '@ultimat3/schema';

export const posts = entity('posts', {
  columns: {
    id: uuid().primaryKey(),
    tags: arrayOf(text({ max: 40 })),
    settings: json(t.object({ notify: t.object({ email: t.boolean }) })),
  },
  indexes: [{ on: ['tags'], using: 'gin' }, { on: ['settings'], using: 'gin' }],
});
```

| | |
|---|---|
| Methods | `btree` (the default, and what every index without `using` is) and `gin`. Omitting it emits the statement it always emitted, and regenerates nothing |
| Served by a GIN index | array `contains` / `contained-by` / `overlaps`, and jsonb `contains` / `has-key` — measured on the planner, not assumed |
| Not served | jsonb `contained-by`: `<@` is not in Postgres' default `jsonb_ops` operator class, so it is a sequential scan whatever you declare |
| Refused | a unique GIN and an ordered GIN, at `entity()` — Postgres has neither, and the refusal names the edit |
| Naming | the method is part of what separates two indexes on the same columns, so a btree and a GIN on one column are two indexes with two names |

On a big, hot table, build an index with `concurrently: true` — `{ on: ['status'], concurrently:
true }`. `x db gen` emits `create index concurrently if not exists` in a migration of its own,
marked `-- transaction: false`, so writes keep flowing while it builds; an interrupted build is
rebuilt by the next `x db migrate`. It is how the index is built, not what it is: not part of the
name, not recorded, and toggling it generates nothing. Every index REMOVED from `indexes` is dropped
the same way, concurrently or not — `@ultimat3/db`'s README, "Indexes built concurrently".

## Code-point collation

`text().collate('C')` declares `collate "C"`: the column orders and compares by code point, the
order the memory driver and a live window's matcher already keep. `'C'` is the only collation a
column may declare (another is `X_INVARIANT_VIOLATED` where written). A live query ordered by a text
column WITHOUT it is refused at subscribe with `X_LIVE_ORDER_COLLATION`: Postgres orders `apple` before `Banana`, the matcher does not.

```ts
import { entity, text, uuid } from '@ultimat3/entity';

export const tags = entity('tags', {
  columns: {
    id: uuid().primaryKey(),
    name: text({ max: 40 }).collate('C'),   // a live list may .orderBy('name')
  },
});
```

Declaring or dropping it on an existing column is `x db gen`: `alter column … type text collate "C"`,
in place, with its reverse in `down`.

## Full-text search

`.searchable()` on a `text()` column puts it in the entity's **one** generated `tsvector`, with a
GIN index on it. Nothing else to declare, and no second column on the row.

```ts
import { database, entity, text, timestamp, uuid } from '@ultimat3/entity';

declare const orgId: string;
declare const term: string;   // what the user typed, verbatim

const posts = entity('posts', {
  columns: {
    id: uuid().primaryKey(),
    orgId: uuid().tenant(),
    title: text({ max: 120 }).searchable('A'),   // 'A' outranks 'D' under ts_rank
    body: text().nullable().searchable(),        // 'D' by default, Postgres' own
    createdAt: timestamp().defaultNow(),
  },
  // Only when the defaults do not fit: the column is `search_tsv`, the language is 'english'.
  search: { column: 'search_tsv', language: 'english' },
});

const db = database({ posts });

await db.posts.where({ orgId }).search(term).orderBy('createdAt', 'desc').limit(20).page();
```

| Fact | Why |
|---|---|
| the term is a **bound parameter**, parsed by `websearch_to_tsquery` | `&`, `\|`, `!`, `:*` and an unbalanced paren are characters to match, never operators and never a `42601`. `plainto_tsquery` is safe too and silently discards `"a phrase"` and `-negation`; bare `to_tsquery` on user text is the injection |
| the language is spliced from a closed set (`SEARCH_LANGUAGES`) | `regconfig` cannot be a bound parameter inside a generated column, and `to_tsvector(text)` with no configuration is not immutable, so Postgres refuses it there |
| the column is `generated always as (…) stored`, `not null` | the database computes it on every write, including one made from psql |
| tenancy, soft delete, the projection, the order and the cursor are unchanged | `.search()` is one more predicate on the chain you already had |
| `memoryDriver()` **refuses** it — `X_SEARCH_IN_MEMORY` | stemming, stop words and a phrase parser are not a JS token comparison, and an answer memory could give is one Postgres would contradict. Assert a search in a `.live.test.ts` |
| relevance is **not** an order the chain serves | `ts_rank` is a computed value and a cursor carries columns; the order is the one you declared, and it pages |

## Search index (the `searchIndex` port)

`.searchable()` columns are searched through one port, `SearchIndex` (`index` / `remove` / `query`
/ `list`, every call tenant-scoped by `{ entity, tenant }`; `list` leaving `tenant` out is every
tenant's, the sweep's maintenance read).

| Index | What it is |
|---|---|
| `postgresSearchIndex()` | the default: the generated `tsvector`; `index`/`remove` send nothing (the server keeps the vector), `query` is the repository's own `matches` read — tenancy, actor check and soft delete included. Hits in primary-key order (no rank). `list` pages the table itself |
| `memorySearchIndex()` | the reference to copy and the unit-test index: words, case-folded, every word required; no stemming |
| Meilisearch / Typesense | the app's: implement `SearchIndex`, prove it with `behavesLike(searchIndexConformance, …)` from `@ultimat3/testing/conformance`, return it as `searchIndex` from `runtime.ts` |

```ts
import { database, entity, searchIndex, text, timestamp, uuid } from '@ultimat3/entity';

const posts = entity('posts', {
  columns: {
    id: uuid().primaryKey(),
    orgId: uuid().tenant(),
    title: text().searchable('A'),
    updatedAt: timestamp().defaultNow().onUpdateNow(), // the document's version
  },
});
const db = database({ posts });

export const find = async (orgId: string, q: string) => {
  const hits = await searchIndex().query({ entity: 'posts', tenant: orgId, term: q, limit: 20 });
  const page = await db.posts.where({ orgId }).search(q).page(); // the same port, one path
  return { hits, page };
};
```

| Rule | Detail |
|---|---|
| `.search(term)` asks the installed index | built-in: the `matches` predicate in the statement (today's SQL). Any other: ids first — 10,000 (`MAX_PAGE_SIZE`) or more hits are refused with `X_INVARIANT_VIOLATED`, never truncated — then the chain reads those rows with its own tenancy, soft delete, order and cursor. The index is asked per tenant: the chain's `eq` on the tenant column, else the actor's org — and inside `crossTenant()` each tenant of an `andWhere('<tenant>', 'in', [...])`, never the actor's alone; a `crossTenant` search naming neither is refused (`X_INVARIANT_VIOLATED`) |
| a document has a **version** | the row's `onUpdateNow()` instant, epoch ms. A searchable entity indexed by anything declares one — `updatedAt: timestamp().defaultNow().onUpdateNow()` — or `searchDocumentOf` and `reindex()` refuse (`X_INVARIANT_VIOLATED`) |
| the version is STRICTLY increasing per row | a write of a searchable entity — a soft delete included — stores its version no earlier than the stored one + 1 ms: Postgres `greatest($now, updated_at + interval '1 millisecond')` in the `update` and the upsert's `on conflict` set; the memory driver in its merge (`advanceVersion`); a `defineDriver` store in ITS write, atomically per row — `DriverRepo.update`'s `advance` argument, and `advanceVersion(entity, stored, merged, (p) => plan.set.includes(p))` in its own `upsert` (`entityDriverConformance` refuses a store that skips either). So two writes inside one millisecond are two versions, and the index keeps the second. The column may run ahead of the clock by a millisecond per same-ms write. Other entities' `onUpdateNow()` columns are the clock's reading, unchanged |
| keep only newer | an index applies a document only when its version is newer than what it holds for that id: a document, or the tombstone `remove(scope, ids, version)` leaves (a delete's: past the row's last version and no earlier than its instant). Equal = replay. EXCEPT a `committed` document — the write path's, `index(docs, { committed: true })` — which replaces a tombstone whatever its version: a key deleted and written again is live at once, inside one millisecond too. `reindex`'s reads are not `committed`, so a stale read never brings a deleted row back |
| the write path | while an external index is installed (`runtime.ts`'s `searchIndex`, `installSearchIndex`), every COMMITTED write of a searchable entity reaches it: `insert`/`insertAll`/`upsertAll`/`update`/transition/`updateAll` index the rows written, `delete`/`deleteAll` (soft or hard) remove them — whatever the key: `id`, another column, composite. Taken when the write runs, merged per key per transaction (a removal then a document of one key sends both, in that order; a document then a removal, the removal), sent at COMMIT on one chain per index, so the index hears this process's writes in commit order (`search-mirror-batch.ts`, `search-mirror-send.ts`). No bus subscription: a rollback indexes nothing |
| the rows of a delete or filtered write | the driver hands them over (`returning *` on Postgres) ONLY for a searchable entity under an external index — every other write stays a count |
| a failed mirror never fails the write | logged as `entity.search-index.write-failed` (`entity`, `op`, `code`, `cause`, `fix`), a call unanswered for `SEARCH_INDEX_DEADLINE_MS` (30 s) too, so one hung socket never holds the writes behind it; each is work in flight a drain waits for, and a stop that could not writes one line per index with the rows not answered; `reindex()` (`@ultimat3/jobs`) is the repair, its sweep removing what the table lost |
| not mirrored, logged the same way | a delete or filtered write past `MAX_ASSERTED_ROWS` rows: Postgres counts first and sends no `returning *` past it (memory and `defineDriver` stores the same) |
| the built-in index costs nothing | under `postgresSearchIndex()` a write sends the statement it always did: no `returning`, no read |

`searchDocumentOf(entity, row)` is the one document builder (only `.searchable()` columns leave).
`searchVersionColumn` and `searchVersionOf` are on the `.` barrel; `installSearchIndex` is on
`@ultimat3/entity/adapter`.

## A state machine over a column

`.transitions()` on an `enumerated()` column. The states are yours; the machine is the framework's.

```ts
import { database, entity, enumerated, timestamp, uuid } from '@ultimat3/entity';

declare const id: string;

const ORDER_STATES = ['pending', 'paid', 'shipped', 'delivered', 'cancelled'] as const;

const orders = entity('orders', {
  columns: {
    id: uuid().primaryKey(),
    orgId: uuid().tenant(),
    status: enumerated(ORDER_STATES)
      .transitions({
        pending: ['paid', 'cancelled'],
        paid: ['shipped', 'cancelled'],
        shipped: ['delivered'],
        delivered: [],     // terminal — nothing leaves it, and an empty list is how you say so
        cancelled: [],
      })
      .default('pending'),
    updatedAt: timestamp().defaultNow().onUpdateNow(),
  },
});

const db = database({ orders });

// One statement. `from` is the state you believe the row is in, and it rides in the predicate.
const shipped = await db.orders.transition('status', id, { from: 'paid', to: 'shipped' });

// Decided about the row? Say what the decision read, and the move is conditional on it too.
const read = await db.orders.where({ id }).one();
await db.orders.transition('status', id, {
  from: 'shipped',
  to: 'delivered',
  observed: { row: read, read: ['orgId'] },
});
```

| Fact | Why |
|---|---|
| the table is a **mapped type** over your `enumerated()` set | a missing state, an unknown key and an unknown target are compile errors — the framework never names a state |
| **one statement**, with `from` in its predicate | the state observed and the state written are one decision, under the row's lock. Two callers who both read `pending` cannot both move it: the second matches no row |
| a move the table does not hold is `X_STATE_TRANSITION_ILLEGAL`, before any statement | the table is a property of the declaration, so an illegal move never reaches the database |
| a row that moved first is `X_STATE_CONFLICT`, naming the state it is really in | read back **after** the refusal — a diagnosis, never the decision |
| another org's row is `X_NOT_FOUND`, never a conflict | a conflict would confirm the row exists and name its state |
| a terminal state is one with an empty list | derived. *Which* state is terminal is yours |
| `onUpdateNow()` moves, because a transition is an update | the audit of *when* it moved, with no second mechanism beside it |
| the CHECK comes from `enumerated()` | the machine emits no DDL of its own — one declaration of what a legal value is |
| `memoryDriver()` answers it exactly as Postgres does | a compare-and-set over a map is the same question; unlike a `tsvector` match, there is nothing to fake |
| an `undefined` or `null` id is `X_NOT_FOUND`, and moves no row | an absent id names no row — it is refused before the statement, where it used to drop out of the filter and move every row in the `from` state |
| `observed: { row, read }` pins what a **decision** read, in the same statement | a move decided about the row (`row.authorId === actor.id`) is conditional on that row still holding it: each `read` property that is a plain column of THIS row (a row carrying another key is another record; a keyless projection is this one) joins `id` and `from` in the predicate. A reassignment committed first matches no row; one in flight holds the row's lock, and Postgres re-checks the predicate after it commits. Either way `X_STATE_CONFLICT`, naming the column and never its value. `@ultimat3/action`'s `transition()` fills it from what its policy read (#702) |
| a `timestamptz`, `jsonb`, array, `bytea`, money or sealed column is **not** pinned | none has an `=` that is one cheap comparison meaning one thing in both drivers — a `defaultNow()` column holds microseconds in Postgres and a decoded `Date` milliseconds, so a pin on it would refuse every move there and none in memory (`transition-observed.test.ts`) |

What is deliberately **not** here: who may make a move, what happens on arrival, an approval chain,
a reason code. Those differ per app — wrap `transition()` in your own function and put them there.

## A series of time buckets, and views

`As of 2026-11`. `series({ on, unit, timeZone, value })` is the grouped count per bucket of time —
`minute`/`hour`/`day`/`week`/`month`, in the IANA zone named (required), truncated as Postgres'
`date_trunc(unit, col, zone)` truncates, by the same rules in the memory driver (`time-bucket.ts`).
`value` is `'count'` or `{ sum: column }`; ascending; past 1000 buckets `X_ENTITY_SERIES_INVALID`.
Optional on `Repo` (`X_ENTITY_SERIES_UNSUPPORTED` for a hand-written one).

`entity(name, { view: { sql, materialized? }, columns })` is a read-only relation: `$viewQuery`,
`$describe().view`, every write `X_ENTITY_VIEW_READ_ONLY` (`view-repo.ts`, applied through
`appendOnlyRepo`). Full reference: [Entities and migrations](https://github.com/developerz-ai/ultimate/wiki/Entities-And-Migrations#a-count-per-day-is-a-series).

## Counting by a column

`As of 2026-08`. `count()` answers one number, so a screen or a backfill that needs one per row
asks N times. `countBy(column)` is that whole loop as one statement, keyed by the value:

```ts
// One statement for every post in `ids`, not one `select count(*)` each.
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

`ReadonlyMap<Row[K], number>`, keyed by the column named — the chain knows the row, so
`counts.get(postId)` is a `number | undefined` and the `undefined` is load-bearing.

| | |
|---|---|
| Counts | the whole predicate, exactly as `count()` does: the chain's filters, its tenancy and its soft-delete visibility. `limit()` and `after()` bound the page, never the count |
| A value nothing matched | absent, never `0` — that is what `group by` returns, and it is what tells "none" apart from "never asked". The default is the caller's `?? 0` |
| NULL | one group, keyed `null`, in both drivers. `0`, `''` and `false` stay the values they are |
| Order | biggest group first, ties by the value (numbers and bigints numerically, everything else by its text), `null` last — applied after the rows are in, since a hash aggregate and a `Map` filled row by row have no order to inherit |
| Groupable columns | `uuid`, `text`, `char`, `boolean`, `integer`, `bigint`. A timestamp, a `jsonb` or `money` is `X_INVARIANT_VIOLATED` naming one of this entity's columns that is: a `Map` compares a non-primitive key by identity, so such a map could only ever answer `undefined` |
| More than 1000 groups | `X_INVARIANT_VIOLATED`, never a truncated map — the statement asks for one group past the bound, exactly as a page reads one row past its limit. The `fix` spells the `andWhere('<column>', 'in', <values>)` that bounds it |
| Statement | `select "post_id" as group_value, count(*) as group_count … group by "post_id"`. Both names are fixed aliases, so an entity may still declare a column called `count`, and the grouped value is re-parsed by the column that declared it |

## Newest per group, several measures, many locks, a version

```ts
import { database, entity, integer, money, text, timestamp, uuid } from '@ultimat3/entity';

const messages = entity('messages', {
  columns: { id: uuid().primaryKey(), conversationId: uuid(), body: text(), createdAt: timestamp() },
});
const posts = entity('posts', {
  columns: { id: uuid().primaryKey(), orgId: uuid(), authorId: uuid(), status: text() },
});
const payments = entity('payments', {
  columns: {
    id: uuid().primaryKey(),
    orgId: uuid(),
    amount: money(),
    status: text(),
    paidAt: timestamp().nullable(),
  },
});
const accounts = entity('accounts', { columns: { id: uuid().primaryKey(), balance: integer() } });
const db = database({ messages, posts, payments, accounts });
declare const ids: string[];
declare const orgId: string;
declare const from: string;
declare const to: string;

// One DISTINCT ON statement: the newest message of each conversation (memory mirrors it)
await db.messages.andWhere('conversationId', 'in', ids).latestBy('conversationId', { order: 'createdAt' });

// count(*) filter (where …): a group the filter empties answers 0, never absent
await db.posts.where({ orgId }).countBy('authorId', { where: [['status', 'eq', 'published']] });
// Several measures, one statement
await db.payments.where({ orgId }).aggregate({
  total: { fn: 'count' },
  paid: { fn: 'sum', column: 'amount', where: [['status', 'eq', 'paid']] },
});

// Several measures PER GROUP, one statement: any number of columns, a money column's currency, and a
// span of time beside them (`row.bucket`)
await db.payments.where({ orgId }).aggregateBy(['status', 'amount.currency'], {
  n: { fn: 'count' },
  gross: { fn: 'sum', column: 'amount' },
}, { bucket: { on: 'paidAt', unit: 'day', timeZone: 'Europe/Berlin' } });
await db.posts.where({ orgId }).aggregate({ authors: { fn: 'countDistinct', column: 'authorId' } });

// Every key held for fn, in ONE transaction, taken in sorted order: no deadlock between callers
await db.accounts.lockKeys(['acct:' + from, 'acct:' + to], async (tx) => { /* … */ });
```

| | |
|---|---|
| `latestBy(group, { order, direction? })` | one row per group, ties to the primary key, groups ordered `null` last; past `MAX_LATEST_GROUPS` refused, never truncated; `orderBy()`/`limit()`/`after()` on the same chain refused. `Repo.latestBy?` is optional: without it (a hand-written repository, a custom store) paged `findMany` reads are folded — correct, never one statement. `preload(rel, { perParent: n })` reads n per parent in one `LATERAL` |
| `countBy(col, { where })` · `aggregate({ name: { fn, column?, where? } })` | one statement on Postgres and memory; at most `MAX_MEASURES`; `sum`/`avg` decimal text, money a `MoneyValue`, never a float. A `defineDriver` store composes them from the capabilities it declares (`aggregate:countBy`, `aggregate:<fn>`): several store calls, the same answer |
| `aggregateBy(columns, measures, { bucket? })` | `aggregate`'s measures once per group (`As of 2026-12`): `countBy`'s kinds plus `date()` and `'<amount>.currency'`; `bucket` is `series`' `{ on, unit, timeZone }`, and with one the columns may be `[]`. Ordered by bucket, then the columns in the order given, `null` last; past 1000 groups refused; a measure named as a group column is refused. `Repo.aggregateBy?` is optional: without it (a hand-written repository, a custom store) `X_AGGREGATE_UNSUPPORTED` |
| `{ fn: 'countDistinct', column }` | a measure of both calls: a column's different values, NULL being none, for the kinds `countBy` takes. `MeasureInput` and not `MeasureFn`, which stays what a repository was written for: one without `aggregateBy` (a hand-written one, a `defineDriver` store) is never handed it, and the chain counts the groups of its `countBy`, at most 1000 |
| `andWhere(col, 'contains', term)` on `text()`/`char()` | case-insensitive substring (`ilike`, the term bound and escaped). Served by a trigram index only — declare `indexes: [{ on: ['<col>'], using: 'gin', operatorClass: 'gin_trgm_ops' }]` (`trigramDeclaration(col)`); the plan sweep reports one without it. On a `.collate('C')` column a term with a letter past ASCII is matched as `(col collate "default") ilike`, since `C` folds ASCII alone; the index that serves it adds `expression: '<col> collate "default"'` |
| `indexes:` key parts | four optional fields beside `on`, each absent by default so no existing index name or schema hash moves (`declared-index-keys.ts`, refused at `entity()` with `X_INVARIANT_VIOLATED`): `expression: 'lower(email)'` — the ONE key is that SQL over physical columns, `on` names the columns it reads (a concurrent `refreshView` refuses it as its unique key); `orders: ['desc', null]` — a direction per key, btree only, never beside `order`; `include: ['title']` — INCLUDE payload, btree only; `operatorClass: 'gin_trgm_ops'` — needs `using: 'gin'`. A foreign-key index another index already leads with is not emitted (since 32.0.0: an existing app's next `x db gen` drops it, `drop index concurrently`) and is listed on `RegistryEntry.coveredIndexes` (`CoveredIndex`: the index and the one that covers it; `coveredImplicitIndexes`, `tenant-index.ts`) |
| `lockKeys(keys, fn)` | `lockKey`'s tenancy and hashing per key, deduped, sorted, at most `MAX_LOCK_KEYS` (64), one transaction; `X_LOCK_UNSUPPORTED` for a repository without it |
| `holdKey(key)` · `holdKeys(keys)` | `lockKey`'s / `lockKeys`' lock taken in the caller's open transaction, held to its root's end (or a rollback to a savepoint it was taken in): no callback, no savepoint, one statement. `{ shared: true }` (`As of 33.7`) holds it beside other shared holders, and whoever wants it alone waits for all of them. Outside a transaction `X_LOCK_HOLD_OUTSIDE_TX`; `X_LOCK_UNSUPPORTED` for a repository without them |
| `entity({ version: 'lockVersion' })` | an optimistic lock on an `integer().default(0)` column: `update(id, { …patch, lockVersion: row.lockVersion })` conditions on it and increments it — moved since the read is `X_ENTITY_STALE` (409), omitted is `X_ENTITY_VERSION_INVALID`. `updateMany` checks every row (one stale row refuses the batch). `updateAll`/`updateWhereReturning`/`transition`/soft delete increment it and may not set it (compare-and-set goes in the filter: `where({ id, lockVersion: 3 })`). `upsertAll` with `onMatch: 'update'` is refused, `'nothing'` allowed. A mutator carries the version as input |
| `.all()` | one page; when a next page existed and the chain named no `limit()`, it refuses with `X_ENTITY_ALL_TRUNCATED` in every environment (since 32.0.0), naming the call site when the stack supplies one (a promise returned un-awaited can leave no caller frame) and both ways out: `inBatches(n)` or `.limit(n)` |
| a `countedIn` child write | reports each parent whose count moved as an `entity.row` `update` (read back in the write's transaction, only while subscribed; `before` = the count moved back; a filter-pinned bulk write reports `before: null`, an unpinned one `entity.bulk` for the parent) — `counter-observed.ts` |
| a subject's history erase | a history table is append-only in both drivers; `purgingHistory(name, work)` lets a filtered delete of THAT table through — the in-process twin of `x.purge`, which the GDPR erase opens (memory parity) |

## Writing by filter

`.updateAll(patch)`/`.deleteAll()` at the end of a chain are the bulk forms of `update`/`delete`,
and the one filtered write (32.0.0 removed `updateWhere`/`deleteWhere`) — the same fix `insertAll`
is for a per-row insert loop, applied to the two write shapes a composite-key entity cannot address
one row at a time: a `for … of` deleting or patching one row per iteration is one statement here,
not `n`.

```ts
import { database, entity, integer, text, timestamp, uuid } from '@ultimat3/entity';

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
    title: text(),
    status: text().default('draft'),
    rank: integer().default(0),
    publishedAt: timestamp().nullable(),
  },
});
const likes = entity('likes', {
  tenant: 'orgId',
  columns: { orgId: uuid(), postId: uuid(), userId: uuid() },
  primaryKey: ['postId', 'userId'],
});
const participants = entity('participants', {
  columns: {
    id: uuid().primaryKey(),
    conversationId: uuid(),
    userId: uuid(),
    lastReadAt: timestamp().nullable(),
  },
});
const db = database({ likes, participants, posts });
declare const id: string;
declare const ids: readonly string[];
declare const title: string;
declare const postId: string;
declare const userId: string;
declare const authorId: string;
declare const conversationId: string;
declare const lastReadAt: Date;
declare const rows: readonly { readonly id: string; readonly rank: number }[];

db.posts.delete(id);                                        // by a single primary key
db.posts.update(id, { title });                             // ditto; named columns validate as insert does

db.likes.where({ postId, userId }).deleteAll();             // -> 1  · the only way to unlike
db.likes.where({ postId }).deleteAll();                     // -> n  · every like on that post
db.participants.where({ conversationId, userId }).updateAll({ lastReadAt });   // -> 1 · mark read
// The rows it wrote, decided by the one `update … returning *`: no explicit lock
const claimed = await db.posts.updateWhereReturning({ id, status: 'open' }, { status: 'claimed' });   // -> Row[]; [] when it was no longer open

db.likes.where({}).deleteAll();                             // X_WRITE_UNFILTERED, never every row
db.participants.where({ conversationId }).updateAll({});    // X_PATCH_EMPTY, never a silent no-op

// Any operator the chain has: the same write, the same guards and reports
db.likes.where({ postId }).andWhere('userId', 'in', ids).deleteAll();      // -> n
db.posts.where({ authorId }).andWhere('publishedAt', 'is-null').updateAll({ status: 'draft' });
db.posts.where({ authorId }).limit(10).deleteAll();         // X_INVARIANT_VIOLATED: a write has no page

// A different patch per row, one statement per bind-count chunk; the same columns in every patch
db.posts.updateMany(rows.map(({ id, rank }) => ({ id, patch: { rank } })));   // -> rows written
```

`updateAll(patch)`/`deleteAll()` end any chain and reach the repository's `updateWhere`/`deleteWhere`
(the `Repo` contract, not the typed handle) with the chain's predicates
(`FilteredWriteOptions.where`): one plan builder (`write-where.ts`), so tenancy,
soft delete, invariant judging, `onUpdateNow()`, sealing (a lookup column matched as a read matches
it), the search mirror and the `entity.bulk` report cannot differ. No predicate is
`X_WRITE_UNFILTERED`, and so is a chain predicate valued `undefined` (refused, never dropped); `limit()`, `after()` and `search()` are refused. `updateMany` is `Repo`-optional:
a hand-written repository without it gets one `Repo.updateWhere` per row from the typed handle.

`updateWhereReturning(filter, patch, options?)` is an equality-filtered `updateAll` answering
`readonly Row[]`, the rows as stored. On Postgres one `update … where … returning *` is the decision: "update if it is still open" and
"which rows did this call move" need no explicit lock. A filter that matches nothing (already moved,
soft-deleted, another tenant's) answers `[]`, never `X_NOT_FOUND`. It takes the equality filter, not a
chain, and shares `updateAll`'s plan and judging: `X_WRITE_UNFILTERED`, `X_PATCH_EMPTY`, tenancy, soft
delete, invariants, the `onUpdateNow()` stamp, the version column, sealing, append-only and view refusals,
the search mirror and the `entity.bulk` report are the same.

| `updateWhereReturning` | |
|---|---|
| Bound | a pre-write count past `MAX_ASSERTED_ROWS` is `X_INVARIANT_VIOLATED`. Postgres also bounds returned rows inside a transaction, rolling back if the count drifts. Sweep with `.where(filter).inBatches(1000)`, or use `.where(filter).updateAll(patch)`, which answers a count |
| Statements on Postgres | one when the filter names the whole primary key and no rule only the app can judge is declared. Otherwise a `count(*)` goes first, without an explicit lock |
| `defineDriver` store | with `updateChecked` on an unversioned entity: the won compare-and-set names exactly the rows written, read back by key (a raced row is re-judged, one that left the filter is not answered). Otherwise refuses before writing: the store reports only a count, not the rows it wrote — use `.where(filter).updateAll(patch)`, or implement `updateChecked` ("Custom drivers") |
| `Repo` without it | optional on the contract: the call is `X_INVARIANT_VIOLATED` with nothing written |

`increment(n)` is the atomic counter patch: `where({ id }).updateAll({ failures: increment(1) })` is
`"failures" = "failures" + $1` on Postgres, the step resolved against the row it lands on in memory,
and a per-row write conditioned on the counter as read on a `defineDriver` store. The reset is a plain
value (`{ failures: 0 }`).

| `increment(n)` | |
|---|---|
| Taken by | `updateAll`, `update(id, patch)`, `updateWhereReturning` (`RowUpdate<Row>`). Never a filter, `insert`, `upsertAll` or `updateMany`: a type error (`patch-increment-type-pins.ts`), and `X_INVARIANT_VIOLATED` at runtime |
| Column | a NOT NULL `integer()`, not a key or the tenant — `X_INVARIANT_VIOLATED` from `$parsePatch` otherwise. Nullable is excluded: `NULL + n` is NULL |
| Step | a whole number in int4, negative counts down. Only a value `increment()` minted is one: `{ by: 1 }` is a value |
| Guards | tenancy, soft delete, invariants on the moved row, the version column bump; past int4 `X_DB_STATEMENT_FAILED` (`22003`) on every driver |
| Proof | `entityDriverConformance`'s `INCREMENT_CHECKS` on every driver an app writes; `patch-increment-fixture.ts` on memory, Postgres (24 concurrent increments land as 24; row security framing) and a `defineDriver` store (a write raced between read and write re-reads) |

| Bulk insert | Resolves | Statement |
|---|---|---|
| `insertAll(rows)` · `upsertAll(rows, args)` | the rows as stored | `insert … returning *` |
| `insertAll(rows, { returning: false })` · `upsertAll(rows, { …, returning: false })` | a count | no `returning`, nothing decoded |
| `copyAll(rows)` | a count | Postgres `COPY … FROM STDIN`, at most 50,000 rows per COPY (`MAX_ROWS_PER_COPY`) — a larger load is several COPYs in one transaction, all or nothing; every row names the same columns; elsewhere `insertAll`. With row security installed it is `insertAll`, since Postgres refuses COPY on a row-secured table. While an external search index or an `entity.row` subscriber listens it is a multi-row `INSERT … returning *` (same judging, same refusals), so the rows can be mirrored and reported |

All three judge rows identically (seal, tenant, invariants, defaults). The count forms still hand an
installed search index and an `entity.row` subscriber the rows: while either listens they run as
their returning counterpart.

`delete(id)` and `update(id, patch)` both need a single-column primary key. A composite one —
`likes`, `blocks`, `participants`, any join table — has no single id, so the filtered pair is the
only write path there: without them such an entity is **create-only**, and a row could be written
and never unwritten.

| | |
|---|---|
| Returns | the **number of rows affected**, so "nothing matched" is distinguishable from "it worked" |
| Empty filter | `X_WRITE_UNFILTERED`. An `undefined` value is dropped before the count, so a forgotten variable is the error and not the whole table |
| Empty patch | `X_PATCH_EMPTY`. Counting rows for a statement that set nothing is the same silent no-op, one argument along |
| Patch values | named columns pass their schemas, the same issues `insert` raises (`X_INVARIANT_VIOLATED`), before any statement, on both drivers. Absent stays absent, `null` clears a nullable column |
| Tenancy | the plan a read builds, through `scopedPlan` — the actor's org predicate is in the statement, and the empty-filter guard runs before it, because one tenant's every row is still every row. The patch is judged too, through `assertRowTenant`: a filter bounds which rows are written, never what they become |
| Soft delete | the entity's `deletedAt` column is the same switch `delete(id)` uses. Stamped rows are not matched again by either call, so the original deletion time survives and a deleted row is never patched back into shape |
| `onUpdateNow()` | stamped by `touch()`, the same helper `update(id, patch)` uses — one place, so the two can never disagree about `updatedAt` |
| Rows read back | **only when something can still refuse them.** A `check` or a `unique` invariant is a constraint Postgres enforced on the statement, so the answer is a count and the statement carries no `returning *`. Only a JS-only rule (`kind: 'assert'`, `sql: null`) has to be judged on the result — and then the match is counted first and refused past `MAX_ASSERTED_ROWS` (50,000), naming `inBatches(1000)`, because a refusal issued after `returning *` is already holding what it is refusing. On Postgres the statement and that judgement share one transaction (a SAVEPOINT inside an open one), for `update(id, patch)` too, so a refused write is rolled back rather than left committed |

## Append-only entities

`retired: ['legacy']` is the first half of a column drop under a rolling deploy: delete the column from `columns` and name its physical spelling here. It leaves the row type, the projection and every insert, so the new release never reads it, while `x db gen` writes only a marker, so the old release keeps working. Remove it from the list in the next release and `x db gen "drop legacy" --allow-destructive` drops it. A name still in `columns` is `X_INVARIANT_VIOLATED`. → `wiki/Migrations-And-Backfills.md`.

`appendOnly: true` declares a table whose rows are written once and never changed or removed — a
ledger, an audit trail, an event log. Held twice, like an invariant: the repository refuses, and
`x db gen` emits a trigger that refuses the same statement in raw SQL.

```ts
import { database, entity, integer, newId, text, timestamp, uuid } from '@ultimat3/entity';

export const entries = entity('ledger_entries', {
  columns: {
    id: uuid().primaryKey(),
    account: text({ max: 40 }),
    amountMinor: integer(),
    reverses: uuid().nullable(), // a correction is a NEW row naming the one it reverses
    createdAt: timestamp().defaultNow(),
  },
  appendOnly: true,
});

const db = database({ entries });
const first = await db.entries.insert({ id: newId(), account: 'cash', amountMinor: 100 });
// Skips a row already stored, never overwrites it — the one upsert an append-only table takes.
await db.entries.upsertAll([first], { onConflict: ['id'], onMatch: 'nothing' });
// Rejects with X_ENTITY_APPEND_ONLY, as do delete, .updateAll() and .deleteAll().
await db.entries.update(first.id, { amountMinor: 0 }).catch((refused: unknown) => refused);
```

| | |
|---|---|
| Refused | `update`, `delete`, `.updateAll()`, `.deleteAll()`, `updateWhereReturning`, and `upsertAll` unless `onMatch: 'nothing'` (the default is `'update'`). Rejected before any statement exists, in both drivers, so memory and Postgres answer the same code. `entries.$appendOnly` says which entities carry it |
| Refused at declaration | a `deletedAt` column (a soft delete is an UPDATE), an `onUpdateNow()` column (nothing would ever stamp it), a `.transitions()` column (a transition is an UPDATE) — `X_INVARIANT_VIOLATED` naming the column |
| The database | `x db gen` writes `create trigger "ultimate_append_only" before update or delete … for each row` calling one shared `ultimate_refuse_append_only()`; raw SQL, an `on conflict do update` and a second app on the same schema get `X_ENTITY_APPEND_ONLY: UPDATE on public.<table> is refused`, SQLSTATE `23001`. PGlite runs the same trigger. `truncate` is not refused — it is no row write, a migration already marks it destructive, and the test harness empties tables with it; revoke `TRUNCATE` from the web role if that matters |
| Drift | a trigger missing or disabled in the live database is `X_APPEND_ONLY_TRIGGER_MISSING` from `x db migrate`'s post-migrate check, with the two statements that restore it as the fix |
| Turning it on or off | a migration: `x db gen` adds the trigger or drops it, and `down` reverses it. Dropping the table drops the trigger |
| Backfills and seeds | refused too — no bypass. A `backfill()` that must rewrite existing rows is a two-migration change: drop `appendOnly`, backfill, put it back. A seed's `ctx.insert` is `onMatch: 'nothing'` and works; so is `ctx.upsert` of a row not yet stored — it appends with `onMatch: 'nothing'` (a replay is `'skipped'`, two boots racing settle on one row). Only an `upsert` that would CHANGE a stored row is refused (`X_ENTITY_APPEND_ONLY`) |
| Tenancy | unchanged — the refusal comes first and judges no tenant; an insert is scoped exactly as on any entity |
| The seam | `appendOnlyRepo(entity, repo)`, wrapped outside `sealedRepo` by both drivers — so `database()`, a seed's `driver.repo()` and a hand-held `postgresRepo(entity)` agree. A driver written outside this package returns through `appendOnlyRepo(entity, sealedRepo(entity, repo))` |

## Retention, history and counters

Three declarations, each a trigger or a purge target `x db gen` and `purge()` compile — full rules in `wiki/Entities-And-Migrations.md#lifecycle-retention-history-counters`.

| Declaration | Does |
|---|---|
| `retain: { after: '90d', on: 'createdAt' }` | `purge({ entities: 'declared' })` (`@ultimat3/jobs`) deletes older rows in batches, across tenants. The window is required; `on` is an indexed `timestamp()` (`X_ENTITY_RETAIN_UNINDEXED`); never beside `appendOnly` (`X_ENTITY_RETAIN_INVALID`). `$retain` is the checked declaration. `x verify` refuses one no purge covers (`X_ENTITY_RETAIN_UNSWEPT`) |
| `history: true` · `{ retain: { after }, ignore: ['likeCount', 'updatedAt'] }` | `<table>_history`, a registered entity (`$history`; it carries `$historyOf`), written by trigger with a before and after image of every change — `updateAll`, cascades and raw SQL included. A change to `ignore`d columns alone (typed: the entity's own columns) records nothing, as a counter's does; a name that is no column is `X_INVARIANT_VIOLATED`. Its repository refuses every rewrite (`X_ENTITY_APPEND_ONLY`), the table too, except a retention sweep's delete |
| `references(() => posts.id, { countedIn: () => posts.likeCount })` | the child's trigger keeps the parent's `integer()` equal to its row count, in the write's transaction; a soft-deleted child is not counted. Declared on the key because the child already names its parent: a thunk on the parent naming the child would make each declaration the other's type. `X_ENTITY_COUNTS_INVALID` when the target is no integer or the key points at no single primary key |
| `countedIn: { to: () => posts.upCount, where: (): Expr => whereColumns(likes).kind.eq('up') }` | the same counter, counting only the child rows the predicate holds over (a NULL operand is not counted, as a SQL `where`). The predicate is the invariant language over the CHILD, built from `whereColumns(<child>)` — typed by the child's columns; the `(): Expr` return type is required, since the child names itself in its own declaration (TS7022 without it) — and compiled once into the trigger's condition, its `update of` list and the recount's truth. A predicate with no SQL (a function) is `X_ENTITY_COUNTS_INVALID`. `countsRow(counter, row)` is the same verdict for a row in hand. The memory driver applies the same verdict |

Memory parity: the memory driver records history and moves counters in its repository (`memory-lifecycle.ts`); `history.test.ts` and `counter.test.ts` are the parity tables.

Reading one row's history is `history(table, id)` — the history table's own read, so tenant-scoped like any other, oldest first, each row numbered `version` from 1:

```ts
import { database, entity, history, invariantViolated, text, uuid } from '@ultimat3/entity';

const posts = entity('posts', {
  columns: { id: uuid().primaryKey(), orgId: uuid().tenant(), title: text() },
  history: true,
});
const postsHistory = posts.$history;
if (postsHistory === null) throw invariantViolated('posts', 'history', 'declare history: true');
const db = database({ posts, postsHistory });

export const versionsOf = (postId: string) => history(db.postsHistory, postId);
// [{ version: 1, op: 'insert', at, actorId, requestId, before, after, … }, …]
```

| Rule | Why |
|---|---|
| Ordered by chaining each `before` onto the previous `after`, across every version; `at` only breaks ties | `at` is the transaction's START (`now()`): a transaction that began first and committed last carries the earlier `at` and the later image. Delete-then-reinsert and A→B→A chain too; an image revisited across transactions admits more than one walk, and the earliest-`at` edge goes first. No single walk (a purged middle): by `at` (`history-order.ts`) |
| `history(table, id, { limit: n })` | the newest `n` versions, oldest first, numbered as the whole history numbers them (one `count` beside the read). Read newest-first and stopped there, every tie at the edge included; chosen by `at`, so a transaction that began before the window and committed inside it can sit outside it. `limit` is a page size: 1 to `MAX_PAGE_SIZE`, else `X_INVARIANT_VIOLATED` |
| `version` is a position in what is RETAINED | a `retain` sweep removes the oldest; version 1 is the oldest kept, not a stored number |
| Another tenant reads `[]` | it is the history entity's read (`$tenantColumn` copied from the parent); who may read it at all is the calling query's or action's policy |
| A counted column is left out of the chain | its change alone records nothing, so the next `before` differs from the previous `after` there |

`history-read.test.ts` (memory and PGlite), `history-read.live.test.ts` (a server), `history-order.test.ts`.

## Partitioned tables — `partitionBy`

A range by one `timestamp()`/`date()` column, one partition per `interval`, bounds in UTC. `As of 2026-11-09`.

```ts
import { entity, text, timestamp, uuid } from '@ultimat3/entity';

export const events = entity('events', {
  columns: { id: uuid(), at: timestamp().defaultNow(), orgId: uuid().tenant(), kind: text() },
  primaryKey: ['id', 'at'],                       // must hold the partition column
  partitionBy: { column: 'at', interval: 'month', ahead: 3, retain: { after: '400d' } },
});
```

| Question | Answer |
|---|---|
| Refused at declaration (`X_ENTITY_PARTITION_INVALID`) | key or a unique index/invariant without the column (Postgres' rule), a column that is no `timestamp()`/`date()`, an interval outside `day`·`week`·`month`·`year`, `ahead` not 0–1000, a bad `retain.after`, row `retain` beside it, a `view`, a table name over 53 bytes |
| `x db gen` | `create table … partition by range ("at")`, then `select ultimate_maintain_partitions(…)` — the current partition and `ahead` more, judged at APPLY time, so a migration replayed a year later still has this month's |
| Partition names | `<table>_pYYYYMMDD`, the lower bound. `week` is ISO (Monday) |
| Maintenance | `partitions()` from `@ultimat3/jobs`: a job plus a daily UTC `.schedule` task. Per table `maintainPartitions` (`@ultimat3/db`) creates `ahead` under a 5 s `lock_timeout` (a blocked step is `X_DB_LOCK_TIMEOUT`, retried — never a queue of inserts behind it), then retires each partition `retain.after` passed: marked, `detach … concurrently`, dropped; a run that died midway is resumed. Only `_pYYYYMMDD` children are retired; on a table under a policy every child is closed to a statement that names it, whatever its name, but for two: one that somebody gave a policy of its own shows what that lets through, and one that another role owns stays open and fails the run with `X_DB_ROW_SECURITY_DRIFT`, whose `fix:` hands it over. Under `database.rowSecurity` the same job works as a role that owns nothing: the migration's function creates every missing partition in one transaction, then detaches and drops one expired partition per transaction under a short lock on the table, by the server's clock |
| A row past every partition | refused by Postgres (`23514`). No default partition, by decision: it forbids `detach … concurrently`, and creating a month it caught rows for scans and moves them under ACCESS EXCLUSIVE. Size `ahead` so `ahead × interval` outlasts the longest scheduler outage you would tolerate (default 3); a failing `partitions()` run dead-letters loudly long before |
| Repository, tenancy, cursors | unchanged — partitions are storage. The memory driver has none to simulate |
| Turning it on for an existing plain table | refused at migrate time by the function (`X_MIGRATION_PARTITION_CHANGE`): Postgres cannot partition in place. Taking it off a partitioned table is refused by `x db gen` (same code) |
| Changing `interval` later | refused by `x db gen` (`X_MIGRATION_PARTITION_CHANGE`): the existing partitions would overlap the new width |
| Moving rows in (a new entity replacing a plain or re-widened one) | enqueue `partitions()` once with `{ from: '<oldest row, ISO>' }` — it creates every partition back to that row's and sweeps nothing — then `backfill()` the copy. Rows older than `retain.after` are dropped by the next scheduled run |
| A reference INTO it | a composite key by hand; a same-tenant key needs `crossTenant: '<why>'` — `wiki/Migrations-And-Backfills.md#partitioned-tables` |

## Personal data (GDPR)

`.personalData(kind)` marks a column as holding personal data. `kind` is one of `identifier` (ties
rows to a person: a handle, a national id), `contact` (reaches one: email, phone, address) or
`free-text` (may hold either: a bio, a message).

```ts
import { entity, text, uuid } from '@ultimat3/entity';

export const members = entity('members', {
  columns: {
    id: uuid().primaryKey(),
    email: text().unique().personalData('contact'),
    bio: text({ max: 400 }).nullable().personalData('free-text'),
  },
});
```

- Changes no DDL and no `$describe()` hash: marking an existing column is not a migration.
- Every chain link after the marker keeps it.
- `personalDataOf(entity)` lists the marked columns (`property`, physical `column`, `kind`,
  `columnKind`, `nullable`); `personalDataEntities()` walks the registry, each entity with its
  `tenantColumn`. `@ultimat3/jobs`' `accountExport`/`accountErase` read these.
- Not wired into log redaction: `redactKeys()` (core) is by key name, and a `free-text` `name` column
  would redact every `name` log field. An app wanting it calls
  `redactKeys(personalDataEntities().flatMap((e) => e.columns.map((c) => c.property)))`.

## Writing many rows

Each call is all or nothing, `As of 2026-11-02`.

```ts
import { database, entity, integer, text, uuid } from '@ultimat3/entity';

const tags = entity('tags', {
  tenant: 'orgId',
  columns: { id: uuid().primaryKey(), orgId: uuid(), name: text() },
});
const likes = entity('likes', {
  tenant: 'orgId',
  columns: { id: uuid().primaryKey(), orgId: uuid(), postId: uuid(), memberId: uuid() },
  indexes: [{ on: ['orgId', 'postId', 'memberId'], unique: true }],   // what onConflict names
});
const counters = entity('counters', {
  tenant: 'orgId',
  columns: { id: uuid().primaryKey(), orgId: uuid(), day: text(), total: integer() },
  indexes: [{ on: ['orgId', 'day'], unique: true }],
});
const db = database({ counters, likes, tags });
declare const orgId: string;
declare const names: readonly string[];
declare const likeRows: Parameters<typeof db.likes.upsertAll>[0];
declare const counterRows: Parameters<typeof db.counters.upsertAll>[0];

await db.tags.insertAll(names.map((name) => ({ orgId, name })));   // one statement, n rows

await db.likes.upsertAll(likeRows, {                              // insert, or leave what is there
  onConflict: ['orgId', 'postId', 'memberId'],
  onMatch: 'nothing',
});

await db.counters.upsertAll(counterRows, { onConflict: ['orgId', 'day'] });   // insert, or overwrite
```

`insertAll` is `insert` in bulk and nothing else: rows are `Insertable`, each one goes through
`$parse`, so declared defaults are filled here rather than by the caller. `upsertAll` adds the one
thing a per-row loop cannot do without a read first — resolve a collision — and stamps
`onUpdateNow()` columns through the same `touch()` `update(id, patch)` uses, because an upsert that
lands on a stored row *is* an update.

Both resolve with **the rows this call wrote**, in order. Under `onMatch: 'nothing'` a row already
stored is skipped and absent from the result, exactly as `returning *` reports it — which is how a
caller counts what it actually inserted.

| | |
|---|---|
| One builder | `insertStatement` compiles every insert in the framework, so `insertAll([row])` is the text `insert(row)` always produced. There is no second insert path to drift |
| What a collision overwrites | every column the batch's rows **named** (defaults `$parse` fills reach a new row only, so an unnamed `createdAt` or `label` keeps its stored value; `onUpdateNow()` columns move; a hand-held repository reads the rows it was given, or `UpsertArgs.overwrites`), minus the conflict target (how the row was found), minus the primary key (where it lives) and minus the soft-delete stamp (whether the row is there at all). Moving either of the first two moves a row nobody asked to move, and every foreign key pointing at that id misses it |
| A soft-deleted row it lands on | stays deleted, and takes the batch's other columns. The stamped row still occupies its conflict target — that index is not partial — so `excluded."deleted_at"` would resurrect it; `$parse` fills `deletedAt: null` into every row before the plan is built, so the stamp is dropped from the set list rather than refused. `insertAll` still writes the stamp a new row carries |
| Conflict target | properties of a **declared** unique constraint — the primary key, a `unique()` column, an `indexes: [{ on, unique: true }]` entry, or an `invariant(name, c.unique([…]))`. Anything else is `X_INVARIANT_VIOLATED` here rather than `42P10` from the server |
| Tenancy | on a tenant-scoped entity `onMatch: 'update'` requires the tenant column *in the conflict target*, else `X_TENANCY_UNSCOPED`: a target that omits it matches another tenant's row and rewrites it. `'nothing'` is allowed — it writes nothing to a row it does not own |
| A batch that repeats itself | two rows with one conflict target under `'update'` is refused. Postgres answers that statement `ON CONFLICT DO UPDATE command cannot affect row a second time`, so it cannot pass in memory either |
| Uneven batches | under `'update'` every row must name the same columns: `excluded.<column>` for a row that omitted one is that column's *default*, not "leave it alone". Under `'nothing'` and under `insertAll`, an omitted column is `default` in its cell, which is what the same row means on its own. A property present with `undefined` is absent here as in every write: refused beside a row writing a value, and left out of the set list when no row writes one |
| Nulls | a null in the conflict target collides with nothing, in both drivers — a Postgres unique index is `NULLS DISTINCT` |
| Size | past 65535 bind parameters the batch is several statements inside one transaction (a savepoint inside an open `withTransaction`), never one the server refuses. A failure in any chunk leaves no row of the batch, in both drivers; one chunk stays one autocommit statement, no `BEGIN`. Partial progress is yours to ask for: split the batch and call once per part |
| Filtered writes | `.updateAll(patch)` / `.deleteAll()` on a chain are the bulk forms of `update` and `delete` — one statement for a loop that would otherwise call either per row |

## Relations are the foreign keys, read twice

```ts
import { relationMap, relationNamed, relationsFor } from '@ultimat3/entity';

relationMap()['posts'];
// { org:     { kind: 'belongsTo', to: 'orgs',    localKey: 'orgId',    remoteKey: 'id' },
//   author:  { kind: 'belongsTo', to: 'members', localKey: 'authorId', remoteKey: 'id' },
//   likes:   { kind: 'hasMany',   to: 'likes',   localKey: 'id',       remoteKey: 'postId' } }

relationsFor('posts');              // one entity's relations, by name
relationNamed('posts', 'author');   // one relation, or X_PRELOAD_UNKNOWN_RELATION listing the rest
```

`.references(() => members.id)` already says a post has an author and a member has posts. There
is no second declaration syntax for associations and there will not be one: the map reads the keys
that exist. `belongsTo` comes from an entity's own foreign keys, `hasMany` from the inbound ones —
so the two sides can never disagree, and neither can drift from the constraint the migration emits.

| Rule | Detail |
|---|---|
| Names | `authorId` ⇒ `author`; a `hasMany` is named for the entity the rows come from |
| Collisions | two keys wanting one name ⇒ **both** take the long form (`author` / `authorId`, `postsByAuthor` / `postsByReviewer`), so a name never depends on declaration order |
| Ambiguity | two keys that differ only by an `Id` suffix ⇒ `X_INVARIANT_VIOLATED` naming both columns, never one relation silently swallowing the other |
| Unknown name | `X_PRELOAD_UNKNOWN_RELATION`, whose `fix` is a `relationNamed()` call on one that exists plus the rest by name — they are derived, so there is no schema file listing them to go and read |
| Keys | `local*` is always on `from`, `remote*` on `to`, whichever side the edge is read from |
| Money | no relation: one property, three physical columns, so none of them is the key |

**Where they come from.** `RegistryEntry.references()` — every `entity()` call leaves one behind, so
a consumer walks the whole domain without importing a schema module. A method rather than a field:
a `references()` thunk may point at an entity that two modules of an import cycle have not finished
evaluating. `relationMap()` derives the whole registry and memoises against its generation, so a
schema module imported late is rebuilt into the map instead of being missed by it, and a read that
changed nothing costs one integer compare. `relationsOf(entries)` is the same derivation over a
named subset — a `belongsTo` to an entity outside it is still reported, a `hasMany` needs both
sides. An entity holding its own keys reads `entity.$references()`: same closure, so a foreign key
is read once and not twice.

`preload()`, below, is what consumes it — exported because the derivation is a fact about the
schema, not an implementation detail of whoever traverses it first.

## Preloading a relation

`As of 2026-08`. A single `findById` batches itself, and a `for … of` loop over a page batches the
loop it causes — reach for `preload()` to carry the relation from the start, without waiting on
either pattern to trigger it:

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

| | |
|---|---|
| Vocabulary | one method, `preload('<relation>')` — no `include`, `join` or `with` |
| Unknown name | `X_PRELOAD_UNKNOWN_RELATION` at `preload()` itself, not a page later |
| Shape | `belongsTo` attaches the row or `null`; `hasMany` an array — always present |
| Statements | one extra per relation, resolved concurrently; naming one twice is one statement |
| Ceiling | `preload('<relation>', { max })` — the most related rows one relation may attach to one page. Default `MAX_PRELOADED_ROWS` (10,000, the largest page a read may ask for). Past it the read is **refused** (`X_INVARIANT_VIOLATED`), never truncated, and it reads at most one row past the ceiling to know. Naming a relation twice is still one statement: a later call that states `max` replaces the earlier one, as a second `.limit()` does, and one that states none leaves it. The refusal's cause spells the call to write (`.preload('<relation>', { max: n })`); its fix is `x entities show <entity> --json` |
| Tenancy | carried onto the related read only when the other entity's tenant column shares the name; otherwise `X_TENANCY_UNSCOPED` refuses the related read rather than guess |
| Terminals | `page()`, `all()`, `one()` preload; `count()`, `countBy()` and `plan()` don't — none reads a row to attach one to |

## Two drivers, one meaning

```ts
import { database, entity, postgresDriver, uuid } from '@ultimat3/entity';

const orgs = entity('orgs', { columns: { id: uuid().primaryKey() } });
const posts = entity('posts', {
  tenant: 'orgId',
  columns: { id: uuid().primaryKey(), orgId: uuid() },
});

database({ orgs, posts });                                 // memoryDriver() — the default
database({ orgs, posts }, { driver: postgresDriver() });   // production
```

| | `memoryDriver()` | `postgresDriver()` |
|---|---|---|
| Rows live | in a `Map` | in Postgres |
| For | tests, `x dev` before the first migration | production |
| Transaction | `memoryTransactor()` — undo closures | `postgresTransactor()` — real `BEGIN`/`COMMIT` |
| `reset()` | empties every repository it built | not implemented — the rows are the app's |
| A predicate | `memory-match.ts`, by the column's declared KIND | the SQL `pg-sql.ts` compiles |

Both answer the same predicate the same way, and the kind is what decides — never the JS type of
the value: `bigint()`/`decimal()` hold decimal STRINGS, order by their digits (`2, 9, 10, 100`) and
are EQUAL by value (`'2.50'` matches `'2.5'`, `2.5` and `'2.500'`; `'10'` matches `10`),
a `uuid` is ordered and equated case-insensitively because Postgres compares it as a value, `\` escapes a `%` or
a `_` inside a `like` (whose `_` is one CHARACTER, astral or not, and whose match is bounded by
pattern × value — never a backtracking regex), a unique declared as `invariant(name, c.unique([…]))`
is enforced by memory exactly as an index is (a partial one under the switch below), and `in` takes a list or nothing (a scalar matches no rows; a list carrying
a `null` also matches the NULL rows, which `col = null` never does).

**A memory transaction ends as a Postgres one does**, `As of 2026-11-05` (`memory-transactor.ts`,
`memory-journal.ts`):

| Rule | What it means |
|---|---|
| ambient | a memory-store write inside `memoryTransactor().run` that names no `tx` joins it, as one inside `withTransaction` does |
| nested | a nested commit hands its undos **and its effects** up: an `onCommit` effect runs once the root commits, and never after the root rolls back |
| ended | a write after the root ended — a promise `work` forgot to await — is `X_DB_TRANSACTION_CLOSED`, as a statement on a finished Postgres transaction is |
| rolled back | takes back what a nested `run` or a lock's callback still running inside it wrote, at once; from then on a write in the one that rolled back or in any inside it, and the end of one still running, are `X_DB_TRANSACTION_CLOSED`, and a key locked in it is anybody's. One still running when a scope around it committed belongs to the scope outside that one, and if it then fails, that scope may not commit on Postgres: see the table below |
| locks | a row or key lock taken with no `tx` inside a memory transaction is a savepoint of it, held to the root's end |
| observers | `entity.row` and the action's cache bust wait for the root commit, and see nothing of a rollback |

**Where memory is still kinder than Postgres, one switch decides** (`As of 2026-12`,
`memory-parity.ts`): `setMemoryParity('strict')`, once, in the test preload.

| What Postgres does | `'warn'`, the default | `'strict'` |
|---|---|---|
| refuses a duplicate under a partial unique (`where:`, a unique invariant on a soft-deleting table) or a `lower(col)` key | both rows are stored | `X_DB_UNIQUE_VIOLATION`. The predicate is judged per row; NULL is not TRUE, so such a row is not in the index |
| `onDelete: 'cascade'` / `'set null'` on a hard delete; no `onDelete` refuses it | the children stay as they were | the children go, or lose the key; `X_DB_FOREIGN_KEY_VIOLATION` from a key with no action, checked per level after that level's cascades. A child with two keys into one parent, one cascading, is never refused; Postgres decides it by the order the keys were created in |
| refuses every statement after a failed one in a transaction, and its commit | the rest is kept | `X_DB_STATEMENT_FAILED` (`25P02`), then `X_DB_TRANSACTION_ABORTED`. A nested `run` or a lock's callback is a savepoint |
| refuses the commit of a scope in which a nested one failed after the one around it had committed | the nested one's rows are undone alone | `X_DB_TRANSACTION_ABORTED` |

`'warn'` writes one `log.record` line per constraint, `entity.memory.parity`, with the cause and the
fix; a key further down a cascade that refuses the whole delete is the one named. The next major defaults to `'strict'`. Not judged in either: a unique on other SQL (said once per
index), and a row whose parent does not exist, which is accepted. Prove those in a `.live.test.ts`.

`memoryJournal()` answers the open memory transaction of this async chain, or `undefined` — the
memory twin of `@ultimat3/db`'s `currentTx()`, which `@ultimat3/action`'s commit scope reads.

`compareByKind(kind, left, right)` and `sameValueOfKind(kind, left, right)` are that rule, exported
(`As of 2026-10`): `-1 | 0 | 1` and a boolean for two values of one column of a declared
`ColumnKind`, NULL sorting largest. `@ultimat3/query`'s live matcher and in-memory source call them
rather than keep a comparator of their own; `compare-by-kind.test.ts` pins the rule, and
`@ultimat3/testing`'s `entityDriverConformance` holds every driver to it.

Text orders by the DATABASE's collation. Memory orders by code point, which is `C` (PGlite's
default): a server created with a linguistic collation (`en_US.utf8`) orders text differently, by
decision — `collate "C"` in generated SQL would stop a default-collation index serving the sort.
Create the database with `LC_COLLATE=C` where byte order must hold.

`testDriver()` is the third, and only a test takes it (`As of 30.0`): memory until
`@ultimat3/db`'s `setDbClient` installs a client, `postgresDriver()` through that client while one
is, decided per repository call — `database()` resolves each table's repository once at module
load, so a driver chosen once would never follow a test's migrated database. `reset()` empties the
memory half only. `transactor().run` takes the side installed when it starts, and every call inside
it stays there: a client installed or cleared mid-transaction is `X_TEST_DRIVER_CLIENT_CHANGED`,
never a transaction split across two stores. The scaffolded handle's line is
`storeMode(env) === 'memory' ? testDriver() : postgresDriver()`; the recipe is
[Testing](../../wiki/Testing.md#database-state-and-what-a-run-leaves-behind).

`database()` called with no driver takes the process default, and `defaultDriver()` is that same
object — the one seam a test harness needs, `As of 2026-08`:

```ts
import { defaultDriver, entity, uuid } from '@ultimat3/entity';

const posts = entity('posts', {
  tenant: 'orgId',
  columns: { id: uuid().primaryKey(), orgId: uuid() },
});
declare const row: typeof posts.$row;

defaultDriver().repo(posts).insert(row); // seeds what database({ posts }) reads
defaultDriver().reset?.();               // between tests; `?.` because Postgres has no reset
```

`Driver.reset?()` is optional on the interface and implemented by `memoryDriver()` alone, so a
harness asks rather than assumes. It empties the repositories in place: `database()` resolves each
table's repository once, so a driver that swapped in fresh ones would leave every handle the app
already holds reading the old rows. Application code never calls either — it names its driver in
`database(entities, { driver })`, or takes the default implicitly.

They are not two implementations of an idea. They share the plan (scope, sort order, page size),
the cursor codec and the `Repo<T>` contract, so a page taken in a test means the same thing as a
page taken in production. `postgresDriver()` takes no connection: `db()` from `@ultimat3/db`
returns the open transaction when there is one, so a repository call inside `withTransaction`
joins it without being told — which is how a job's outbox row lands atomically with the write
that enqueued it.

`postgresDriver({ client })` pins one instead, for a test harness or `x db branch`. A pinned
repository joins a transaction that was opened ON its own client — `withTransaction(fn, { client })`,
`postgresTransactor({ client })`, `driver.transactor()` — because `tx.origin` says it is the same
database and the same reservation (`As of 2026-10-02`). Inside any OTHER open transaction it is
`X_REPO_CLIENT_PINNED`: a statement sent to the pinned client would commit whatever that
transaction decides and miss what it has written, both silently. `setDbClient(client)` plus an
unpinned repository is the shape that joins the ambient one.

Every value is bound to `$n` and every identifier is resolved through the entity, so a column
name can only be one the entity declared and a row value can never become SQL.

## Custom drivers — `@ultimat3/entity/adapter`

A store that is not Postgres (Mongo, Cassandra, a key-value store) is a `Driver` built with
`defineDriver`, imported from the `./adapter` subpath — never a hand-written `Repo`.

```ts
import type { EntityCore } from '@ultimat3/entity';
import type { DriverFilter, DriverRepo } from '@ultimat3/entity/adapter';
import { defineDriver, entityUniqueViolation, rowKey, selectRows } from '@ultimat3/entity/adapter';

// A whole key-value store: it knows nothing about tenants, cursors or soft delete — the kit does.
const tables = new Map<string, Map<string, unknown>>();

export const kvDriver = defineDriver({
  name: 'kv',
  capabilities: [], // declare only what the store implements
  repo: <Row>(entity: EntityCore<Row>): DriverRepo<Row> => {
    const rows = (tables.get(entity.$name) ?? new Map()) as Map<string, Row>;
    tables.set(entity.$name, rows);
    const key = (row: Row): string => rowKey(entity, row);
    const matched = ({ plan }: DriverFilter): Row[] =>
      selectRows(entity, rows.values(), { plan, after: undefined, limit: rows.size });
    return {
      select: async (read) => selectRows(entity, rows.values(), read),
      count: async (filter) => matched(filter).length,
      insert: async (batch) => {
        for (const row of batch) {
          if (rows.has(key(row))) throw entityUniqueViolation(entity, `${entity.$table}_pkey`);
        }
        for (const row of batch) rows.set(key(row), row);
        return batch;
      },
      update: async (filter, patch) => {
        const hit = matched(filter);
        for (const row of hit) rows.set(key(row), { ...row, ...patch });
        return hit.length;
      },
      // Optional, and what keeps a judged update honest under a concurrent writer: no await
      // between the comparison and the set, so nothing lands between them.
      updateChecked: async (filter, expected, patch) => {
        const hit = matched(filter);
        if (!Bun.deepEquals(hit, expected)) return false;
        for (const row of hit) rows.set(key(row), { ...row, ...patch });
        return true;
      },
      delete: async (filter) => {
        const hit = matched(filter);
        for (const row of hit) rows.delete(key(row));
        return hit.length;
      },
    };
  },
});
```

| `defineDriver` guarantees | How |
|---|---|
| tenant scoping, the soft-delete filter, the page bound, the PK tiebreak | the plan is built with `plan.ts` BEFORE the store sees it — the store answers a scoped plan |
| no cross-tenant row escapes | every returned row is re-checked against the tenant, soft-delete and PK predicates (`X_DRIVER_ROW_OUT_OF_SCOPE`) |
| a written row names this actor's tenant and passes its invariants | `assertRowTenant` + `$assert` before the store's `insert`/`update` |
| sealed columns, append-only, the abort guard | the same `sealedRepo` / `appendOnlyRepo` / `refuseAbandoned` seams both shipped drivers return through |
| a call the store cannot answer is a refusal, not a wrong answer | `X_DRIVER_UNSUPPORTED`, the capability in `meta.capability`; a declared capability with no method is `X_DRIVER_CAPABILITY_MISSING` at definition |

Capabilities (`DRIVER_CAPABILITIES`): `transactions`, `lock`, `series`, `upsert`, `matches`,
`aggregate:countBy`, `aggregate:sum`, `aggregate:avg`, `aggregate:min`, `aggregate:max`,
`aggregate:approximateCount`. A duplicate key is `entityUniqueViolation(entity, constraint)` —
`X_DB_UNIQUE_VIOLATION`, the code Postgres' `23505` becomes, with no faked SQLSTATE.

**A judged update is a compare-and-set only when the store implements `updateChecked`.** An
update of an entity with an invariant or a same-tenant reference (and no `version`) reads the
matching rows, judges every merged row, then writes. `updateChecked(filter, expected, patch,
advance?)` is optional and detected by presence (no capability to declare): atomically, when the
rows `filter` matches are exactly `expected` — the rows `select` answered, every value equal — it
sets `patch` on each and answers `true`; otherwise it writes nothing and answers `false`. The kit
then re-reads, re-judges (a row that left the filter is skipped, one the newer value breaks is
`X_INVARIANT_VIOLATED`) and retries, `MAX_CHECKED_RETRIES` (16) times, then refuses
`X_DB_SERIALIZATION_FAILURE` — retryable, the code Postgres' `40001` becomes. **Without it the
write is today's unconditional `update`**: a writer landing between the judge and the write can
leave a row the invariant refuses (#1379). The first judged table a driver opens without it logs
`entity.driver.update_unchecked` once (`code: 'X_DRIVER_UNSUPPORTED'`, `capability:
'updateChecked'`). A versioned entity needs neither: its writes compare-and-set on the version.
`updateMany`'s rollback (one store write per row, so a refusal part way writes the moved rows
back) goes through it too: a row is restored only while it still holds what the batch wrote. A row
another writer changed first is kept as that writer left it, and the call refuses
`X_DB_SERIALIZATION_FAILURE` naming it, rather than the original error; a plain store restores
unconditionally.

**A custom store owns its own schema, uniqueness and foreign keys.** Migrations, drift and every
`x db` command describe Postgres only; `x verify`'s drift step skips (and says why) when no SQL
store was constructed (`driverStores()`). The meanings a custom store borrows — `matchesPredicate`,
`compareByKind`, the cursor codec — are the memory driver's, which is Postgres' by parity.

## Point lookups batch themselves

`As of 2026-08`:

```ts
import { entity, postgresRepo, uuid } from '@ultimat3/entity';

const users = entity('users', {
  tenant: 'orgId',
  columns: { id: uuid().primaryKey(), orgId: uuid() },
});
declare const orgId: string;
declare const posts: readonly { readonly authorId: string }[];

const repo = postgresRepo(users);
// One statement, not one per post: the lookups issued in this microtask are one `in`.
const authors = await Promise.all(posts.map((post) => repo.findById(post.authorId, { orgId })));
```

`findById` keeps its signature and gets faster. There is no `dataloader()`, no `batch()` and
nothing to opt into: inside a request the point lookups issued in one microtask become one
`select … where "id" in ($1, $2, …)` carrying the scope each of them carried, and outside one — a
job, a script — it is the single statement it always was.

| | |
|---|---|
| Window | one microtask, closed before the statement is sent |
| Lifetime | the request; the batch is keyed by context identity and dies with it |
| Never shared with | another tenant, another soft-delete visibility, another projection, another entity, another client |
| Wider than 500 ids | several whole statements, never one Postgres refuses |
| An id with no row | `null`, exactly as the single statement answered |

## A page batches the loop it causes

`As of 2026-08`. A sequential loop shares no microtask — its `await` ends the window before the
next lookup exists. So a page leaves its foreign key values behind, and the first lookup for any
one of them resolves that key for every row of the page:

```ts
import { entity, postgresRepo, uuid } from '@ultimat3/entity';

const users = entity('users', { columns: { id: uuid().primaryKey() } });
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
  // Two statements for the whole loop: the page, then one `in` over every author on it.
  const author = await postgresRepo(users).findById(post.authorId, { orgId });
}
```

Nothing new to write: the relation is the `references()` the column already declares.

| | |
|---|---|
| Served to | a lookup with the same scope key, the same client, and no write since — to any entity — the preload statement *is* the statement it was widened from |
| Scope | the tenant predicate and `deleted_at is null` are in the preload statement, so a page's ids can never resolve rows outside the reader's own scope |
| Fresh | read again after 5 s, 250 ms after a cache bust elsewhere, and at once after this request's own bust or the end of a transaction it read in — so a job may poll a row with `findById` (`As of 2026-12`). A raw `db().execute()` write is not seen: bust its tag, or read through the chain |
| A write | drops everything preloaded, before the statement goes out: a `countedIn` trigger or an `onDelete` action rewrites rows of an entity the statement never named. The next lookup reads its own statement; the ones after it preload 8 ids, then 64, then 512, so a loop that writes every iteration never reads the page again on each |
| A cache fill | takes no row read before the moment its caller names (`cacheFill` / `mayFill`, `preload-freshness.ts`): `@ultimat3/query` names the last one no process has busted the entry's tags since |
| Held | the ids, never the rows; keyed by context identity, so it dies with the request |
| Declines to the old statement | no request in scope, an id no page indexed, a key that resolved to nothing |
| Switched off | `postgresDriver({ jitPreload: false })`, where the driver is constructed — the one switch. Not an `app.config.ts` key: nothing reads config at the seam that builds a repository |

## A loop that got past all of that is reported, with the fix already written

`As of 2026-08`. The three batching paths above are what a loop *should* have taken; `nPlusOne()`
is what an author is handed when it did not. It takes a repeated statement — the verdict a ledger
reached, never a count this package keeps — and returns the error every surface renders:

```ts
import { nPlusOne } from '@ultimat3/entity';

nPlusOne({ kind: 'read', subject: 'members.findById', count: 50, entity: 'members', op: 'findById' });
// X_N_PLUS_ONE_QUERY: a read repeated once per row
//   cause: members.findById ran 50 times in one request — one read per row
//   fix:   db.posts.preload('author')   # one statement for the whole page
```

The relation in that `fix` is derived, never invented: `preloadsFor(entity, op)` reads the same
`relationMap()` `preload()` resolves against, so the line pastes into a chain that already
compiles. Which edge answers which loop follows from the operation — a point lookup per row is the
`belongsTo` side (`posts.preload('author')`), a filtered read per row the `hasMany` side
(`posts.preload('comments')`), and every other operation falls back to the batched form of the
statement that repeated.

| The loop | The `fix` |
|---|---|
| `findById` / `findMany` with a relation pointing at it | `db.<page>.preload('<relation>')`, the first candidate pasteable and the rest listed — the ledger saw the statement, never the `for … of` above it |
| a read with no such relation, or an operation no preload answers | `db.<entity>.andWhere('id', 'in', ids).inBatches(500)`, iterated with `for await` — every match, a page per statement; a bare `.all()` answers one page |
| `insert` / `update` / `delete` per row | `db.<entity>.insertAll(rows)` / `.where(filter).updateAll(patch)` / `.where(filter).deleteAll()` |
| hand-written SQL, attributed to no entity | the statement's own `any($1)` form, or `expectedQueryLoop('<why>', fn)` |

Nothing here counts or installs anything: `x dev` owns the ledger, `@ultimat3/testing`'s `statements`
fixture owns the strict one, `expectedQueryLoop` from `@ultimat3/db` is the one way to declare a loop
deliberate, and a production process pays the one branch the observer seam costs uninstalled. The
one number both detectors read *is* here — `N_PLUS_ONE_THRESHOLD` (5), next to the codes whose `fix`
it triggers, so a loop that fails a test and a loop that warns in dev are the same loop.

**Both drivers report**, `As of 2026-11-02`. `memoryRepo` sends no statement, so it reports one event
per repository operation as a `db.statement` event on core's bus, under the pair `postgresRepo` names
(`posts.findById`) and with no SQL text. A microtask's point lookups in one request are one event, as
`coalesce.ts` makes them one statement. Postgres also serves a sibling lookup off a page it already
read (`jit-preload.ts`); memory has no such page, so it counts that lookup and is the stricter driver.

## Tenancy is a guard

`tenant: 'orgId'` on the entity names the column outright. Omit it and it is inferred — a
`.tenant()` column, else one named `orgId` — so an entity never becomes unscoped by forgetting the
key; name a column that does not exist and the declaration fails with `X_INVARIANT_VIOLATED`.

**A tenant column may not be nullable**, whichever of the three switches named it, and the
declaration fails the same way. `assertRowTenant` leaves a row that names no tenant alone and
delegates to the column's `NOT NULL`; on a nullable column that delegation has nothing behind it, so
the row lands with a null tenant, is matched by no `org_id = $1`, and belongs to nobody — never in
an export, never in an offboarding sweep, and there for as long as the table is.

**The tenant is the acting actor's, and never an argument.** Inside a request every plan for a
scoped entity is scoped to `ctx.actor.orgId`, whether the call named a tenant or not — so
`db.posts.where({ status })` reads one org's posts and a handler no longer threads a tenant
through its own signatures. Writes are reads: `update(id, patch)` and `delete(id)` build the same
plan, so an id alone never addresses a row, and another tenant's id is `X_NOT_FOUND` rather than
theirs.

An `orgId` argument is still legal and now means "I assert this is the tenant": equal to the
actor's it is a restatement, different from it — an `orgId` that arrived as action input, a query
string or a path parameter — it is `X_TENANCY_ACTOR_MISMATCH`, refused rather than silently
overridden, with both values in the cause. `in` on the tenant column is judged the same way: a set
containing the actor's org is still a set that is not it.

**The database can hold the same line.** `database.rowSecurity: true` in `app.config.ts` gives
every tenant table a forced Postgres policy over this same column (`x db gen "row security"`), so a
raw `sql` read of another tenant's row returns nothing. `describeTenancy()` is the projection the
generator reads — `{ table, column }` per tenant entity, physical names, beside `describeEntities()`
rather than on it, so no schema hash moves. Rules: [Policies and authz](../../wiki/Policies-And-Authz.md#the-databases-own-guard--row-security-as-of-2026-11-06).

**A reference stays inside its tenant.** Both ends scoped makes `references()` a composite key:
`(org_id, post_id) -> posts (org_id, id)`, so a row naming another org's post is refused by the
database with `X_DB_FOREIGN_KEY_VIOLATION`, the code and the text a dangling id gets. Memory refuses
a target found under another tenant and accepts one not found: it never asks whether a parent exists.
A `defineDriver` store is judged the same way by the kit, over targets read in the write's own
transaction; an upsert whose parent is in the same batch, where only the store knows if it skipped
that row, is refused when another tenant holds the value.
`crossTenant: '<reason>'` on the option is the stated escape; blank, or on an edge that was never
same-tenant, is `X_INVARIANT_VIOLATED`. `x db gen` adds the `(tenant, id)` unique index the target
needs and swaps the key online. [The wiki](../../wiki/Entities-And-Migrations.md#same-tenant-keys).

**A table with no tenant column that hangs off one with a tenant says why.** `entity('plans', {
columns, shared: 'one price list for every org' })` states its rows belong to no tenant. Without
it, `x verify`'s `exercise` step reports `X_ENTITY_TENANT_UNDECLARED` for each untenanted entity
whose references reach, directly or through others, a tenant-columned one: a row of one tenant
readable by id from another. A blank reason is `X_ENTITY_TENANT_UNDECLARED` at `entity()`, and
`shared` beside a tenant column is `X_INVARIANT_VIOLATED`. A `shared` entity is not walked through.

**A table read whole says why.** `x verify`'s `exercise` step plans every statement the pass sent
with no index but the declared ones: a sequential scan is `X_QUERY_UNINDEXED`, a limited read that
sorts is `X_QUERY_SORT_UNSERVED`, each printing the `indexes: [{ on: [...] }]` line to add.
`entity('plans', { columns, scan: 'a closed catalog of 8 rows' })` is the one way a bounded table
opts out; blank is `X_INVARIANT_VIOLATED`. A hand-written statement that must scan is
`expectedSeqScan('<why>', fn)` from `@ultimat3/db`.

**A read-modify-write takes a lock.** `db.posts.lock(id, (row, tx) => …)` holds the row for the
callback and `db.posts.lockKey(key, (tx) => …)` holds a key of this table and tenant. A transaction
each, a savepoint inside an open one, and the lock lasts to the root COMMIT. `fn` writes with
`{ tx }`. Inside `withTransaction`, where the caller owns the rollback, `db.posts.holdKey(key)`
takes the same key lock with no savepoint: one statement, held to the root's end unless a
savepoint it was taken in rolls back. `db.posts.holdKey(key, { shared: true })` is for the many that
only need what the key guards to stay as it is. A hand-written
`Repo` without them answers `X_LOCK_UNSUPPORTED`.
[The wiki](../../wiki/Entities-And-Migrations.md#locking-a-row-or-a-key).

| Situation | Answer |
|---|---|
| actor carries an `orgId` | the plan is scoped to it, derived |
| a call names the same one | a restatement; one predicate, not two |
| a call names another one | `X_TENANCY_ACTOR_MISMATCH` |
| actor carries no `orgId` (anonymous, or a service actor minted without one) | `X_TENANCY_ACTOR_ORG_REQUIRED` — inside no org, every tenant-scoped row is somebody else's |
| no request context at all (a script, a seed, a test harness) | there is no actor to derive from, so the caller names the tenant and `X_TENANCY_UNSCOPED` refuses a plan that names none |
| a read that must span tenants | `crossTenant(reason, fn)` |

**A row is judged the same way as a predicate.** `insert`, `insertAll` and `upsertAll` build no
read plan at all, and a patch decides what a row *becomes*, so the tenant a write names is checked
against the actor too: `insert({ orgId: theirs, … })` and `update(id, { orgId: theirs })` are both
`X_TENANCY_ACTOR_MISMATCH`, refused before the statement is sent and before anything is stored. A
batch is all or nothing — one bad row refuses the rows beside it, in both drivers.

**Refused, never stamped.** A row that names no tenant is left exactly as it was written: the
column's own `NOT NULL` answers a missing one. Filling it in from the actor is the ergonomic half
and it is deliberately absent, because the column list an `upsertAll` writes is decided by which
properties a row names — a stamped column would change the statement, silence the uneven-batch
refusal, and let ambient state decide which stored row a collision lands on.

**A cross-tenant upsert is unrepresentable rather than documented.** Two halves, and both are now
enforced: the conflict target must contain the tenant column under `onMatch: 'update'`
(`X_TENANCY_UNSCOPED` — the target is what decides which stored row a collision lands on), and
every incoming row must name the acting actor's tenant. Together, the key a collision is judged by
can only hold a value that is this actor's.

```ts
import { crossTenant } from '@ultimat3/entity';

declare const expireInvites: () => Promise<void>;

// admin surfaces, background reconciliation, support tooling — greppable, and never a boolean
await crossTenant('nightly invite expiry runs for every org', async () => {
  await expireInvites();
});
```

The scope needs the `tenancy:cross` capability on the actor (`scopes: ['tenancy:cross']`), proven
at the call and again at every plan built inside it, so an impersonated child context cannot
inherit it: `X_TENANCY_CROSS_DENIED` otherwise. A blank reason is refused — an escape with no
argument is a pragma. Each scope opened is an `entity.cross_tenant` event
(`{ reason }`) on core's bus once its capability is proven — `x exercise`'s tenant proof subscribes
to tell a job's declared sweep from a leak. There is no build-time tenancy check in `x verify`, and there cannot
usefully be one: the tenant is a request-time value, so the seam every plan is built through is
the enforcement.

## Seeds

`defineSeed(name, build, { tier })` — the fixture graph, written once and **replayed anywhere**: a
second run writes nothing and raises nothing, against Postgres as well as against memory. Rows go
through the columns and the invariants either way, which makes a seed a test of the schema as well.
`x db seed [<name>]` is what applies it.

Two write verbs, because only the author knows which key identifies a row:

| Context member | Use it when | A replay |
|---|---|---|
| `insert(entity, rows)` | the seed chose the ids — `id('post:tenancy')` is a UUID v5 of the label, so the same graph gets the same ids on every machine | one `on conflict … do nothing` statement per call; a stored row is left alone and counted `skipped`. |
| `upsert(entity, { by, preserve? }, values)` | the table owns the id and only a natural key identifies the row | reads first, so an unchanged row is `'skipped'` with no statement; otherwise one `on conflict … do update`, which settles the race between two containers booting at once. A `null` in `by` is a value here (`region: null`, the plan for every region) and no conflict in Postgres, so a row already stored is updated by its primary key, while it still holds that key (one that took another in between is left alone, and the key is read again). Where two live rows hold it, the one with the lowest id is kept up to date, and a warning names both (`entity.seed.two_rows`); 34.0.0 refuses such a seed. A soft-deleted row is no second one, and where it has the lowest id the seed leaves every row of that key as it is, without a warning. The first such row is inserted under one `lockKey` that every seed shares, so two containers booting at once leave one; a hand-written driver without `lockKey` can still leave two. In an open transaction, as `x db seed` runs it, a seed takes that lock before its first write of any kind and holds it to the end: a second seed waits there, and no two wait for each other. On the memory driver, which isolates nothing, whole runs take turns, dry ones included, and in an open memory transaction to its end; a seed that runs another goes on in its own turn. Two that wait for each other by hand, on a promise the other resolves, never end there: run one inside of the other. The lock and the turns are the seeds' own: a plain `insert` of the same key at that moment waits for neither, on either driver, and with a `null` in the key it can leave a second row. On Postgres the first row of a key with a `null` needs READ COMMITTED: at REPEATABLE READ or SERIALIZABLE it is `X_INVARIANT_VIOLATED`, since the snapshot does not show what another seed has committed since |
| `exists(entity, where?)` / `count(entity, where?)` | bulk volume data, where the FILE is the unit of idempotency | the sentinel returns early and nothing is written |
| `deleteWhere(entity, where)` | a scoped wipe before a regenerate | **refused on a soft-deleting entity**: the stamp keeps the row's unique key and no replay can clear it |
| `id`, `now`, `environment`, `tier`, `dryRun`, `metrics` | — | `now` is one instant per run; `metrics` is `{ inserted, updated, skipped }` and `run()` returns it. A **dry run is the real run, rolled back**: every verb writes inside one transaction from the driver's `transactor()`, so the metrics are what a real run reports — a key another tenant holds is skipped, a later verb sees an earlier one's rows — and nothing is kept. `Driver.transactor()` is required, so a hand-built driver that cannot undo does not compile; one that wraps another delegates (`transactor: () => inner.transactor()`) |

Rules worth knowing before the first seed: `upsert` never overwrites `createdAt` (`preserve` names
other columns to spare); `upsert` on a tenant-scoped entity needs the tenant column inside `by`,
exactly as `upsertAll` does, while `insert` needs nothing because `do nothing` writes nothing to a
row it does not own; and `insert` refuses a row that leaves a `uuid().primaryKey()` unnamed —
`$parse` would fill it with a fresh uuid and every replay would insert one more copy.

`tier` is `'dev'` (the default, fixture data) or `'reference'` (data the app is wrong without,
which ships to production). The refusal is the CLI's, never `run()`'s: an app that seeds its own
database from its boot code has decided to, and a library that overruled that would break it.

## Errors

`X_ENTITY_DUPLICATE` · `X_INVARIANT_VIOLATED` · `X_TENANCY_UNSCOPED` ·
`X_TENANCY_ACTOR_MISMATCH` · `X_TENANCY_ACTOR_ORG_REQUIRED` · `X_TENANCY_CROSS_DENIED` ·
`X_NOT_FOUND` · `X_WRITE_UNFILTERED` · `X_PATCH_EMPTY` ·
`X_PRELOAD_UNKNOWN_RELATION` · `X_N_PLUS_ONE_QUERY` · `X_N_PLUS_ONE_WRITE` ·
`X_RECORD_KEY_MISSING` · `X_ENTITY_SEALED_PREDICATE` · `X_ENTITY_SEALED_IN_VIEW`

### Error classes

Every error class `src/index.ts` exports, for `instanceof` inside one process. Across a wire or
a job boundary the class is gone and the `code` is what survives — match on that.

| Class | Code | Declared in |
|---|---|---|
| `EntityError` | any `EntityErrorCode` — `ENTITY_ERROR_CODES` | `src/entity-error.ts` |

## Boundaries

Tier 2. Imports `@ultimat3/core`, `@ultimat3/schema` and `@ultimat3/db` only — `db` is tier 1
(it imports `core` and nothing else), which is what keeps `Driver` and its production
implementation in one package instead of two. No `drizzle-orm` dependency:
`types.ts` declares the narrow structural column vocabulary this package consumes, so the
generated SQL stays readable and an agent can self-correct against it. `@ultimat3/cache`
invalidates by the `entity:<name>` tag.

## Supporting exports

`As of 2026-11-02`.

| Name | What |
|---|---|
| `SameTenantKey` | a `references()` whose two ends share a tenant: the physical tenant column on each side, which makes the key composite. `ReferenceDescription.sameTenant` holds it, or `null` |
