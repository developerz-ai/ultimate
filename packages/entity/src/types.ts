// The structural vocabulary of a column. The physical layer is this package's own hand-written
// `postgresDriver()` (`pg-driver.ts` / `pg-sql.ts`), not an ORM; declaring the narrow shape we
// consume keeps the emitted SQL readable and keeps this package free of a dependency an agent
// must learn to read.
//
// A column carries its TypeScript type in `$parse`, which is what lets the row type be derived
// from the column set instead of being written a second time as a hand-maintained schema.

import type { Expr } from './expr';
import type { PersonalDataKind } from './personal-data-kind';

/**
 * Postgres types the builders emit. `money` expands to `bigint` + `char(3)` (+ a nullable
 * `integer` scale); `array` expands to its element's type with `[]` after it.
 *
 * The four beyond the blessed set exist for ONE reason: a schema Ultimate did not generate already
 * has them. A table with a `numeric(18,8)` rate, a `date` a rate takes effect on, a `jsonb` payload
 * and a `bytea` blob cannot be declared at all without them, and an entity that cannot be declared
 * is a rewrite instead of an adoption.
 */
export const COLUMN_KINDS = [
  'uuid',
  'text',
  'char',
  'boolean',
  'integer',
  'bigint',
  'numeric',
  'timestamptz',
  'date',
  'jsonb',
  'bytea',
  'array',
  'money',
] as const;

/**
 * Derived from the array and never written twice — the same shape `PRIMITIVE_KINDS` in
 * `@ultimat3/core`'s `registrar.ts` uses, and for the same reason: a package that has to answer
 * "one case per kind" needs a RUNTIME list, and a list written beside the type is one that drifts
 * from it. `@ultimat3/query`'s `shape-order.test.ts` spelled its own out and counted nine against
 * thirteen — `9 === 9`, a test that could not fail.
 */
export type ColumnKind = (typeof COLUMN_KINDS)[number];

export type ColumnDefault =
  | { readonly kind: 'value'; readonly value: string | number | boolean | null }
  | { readonly kind: 'generated'; readonly by: 'uuid-v7' | 'now' };

export type OnDelete = 'cascade' | 'restrict' | 'set null';

/**
 * A source column's contribution to the entity's search vector — Postgres' own four labels, which
 * `ts_rank` weights `{D, C, B, A}` = `{0.1, 0.2, 0.4, 1.0}` by default. `D` is what an unweighted
 * `to_tsvector` produces, so it is the default here too.
 */
export type SearchWeight = 'A' | 'B' | 'C' | 'D';

export interface ReferenceOptions {
  readonly onDelete?: OnDelete;
  /**
   * Why this edge may point into another tenant. Both ends tenant-scoped is a composite same-tenant
   * key by default; a non-blank reason here makes it a plain one. Stated on an edge that was never
   * same-tenant it is refused: a reason for nothing.
   */
  readonly crossTenant?: string;
  /**
   * The parent's `integer()` column the database keeps equal to the number of rows pointing at it,
   * by a trigger on THIS table in the same transaction as the write (`counter.ts`). Declared here,
   * on the key, because the child already names its parent — a thunk on the parent naming the child
   * would make the two declarations each other's type and neither could be inferred.
   */
  readonly countedIn?: CountedIn;
}

/**
 * What `countedIn` names: the parent integer alone, or with a `where` — a predicate over THIS
 * (child) row, in the invariant language, so only the rows it holds over are counted. A thunk like
 * `to`, resolved once both modules evaluated: `where: (): Expr => whereColumns(likes).kind.eq('up')` —
 * the `: Expr` is required, or TypeScript reads the entity naming itself in its own initializer
 * as a cycle (TS7022).
 * Compiled once into the trigger's condition and the recount's truth; the memory driver evaluates
 * the same `Expr`. A NULL operand is not counted, as a SQL `where` decides it.
 */
export type CountedIn =
  | (() => AnyColumn)
  | { readonly to: () => AnyColumn; readonly where?: (() => Expr) | undefined };

/**
 * The single value a money column puts on the row. Two physical columns back it.
 *
 * An **alias** of `@ultimat3/schema`'s declaration, which is also what `@ultimat3/money`'s `Money`
 * is — so a row this package decodes IS a `Money`, assignable to `add()`, `formatMoney()` and
 * `<Money>` without a cast. It used to be a third, structurally different interface whose `minor`
 * was a `bigint`, and that was a live defect rather than a stylistic one: `JSON.stringify` throws
 * on a bigint, so returning a row with a money column from an action crashed the response, and
 * `t.money` — the schema node that becomes the OpenAPI contract — rejected the framework's own row.
 */
import type { MoneyValue, SchemaNode, StandardSchemaV1 } from '@ultimat3/schema';
import type { StateMachine, TransitionTable } from './state-machine';

export type { MoneyValue };

/**
 * What a writer may hand a money column. An integer `number` is the value type; a `bigint` is
 * accepted so a minor unit read straight off a `bigint` column (hand-written SQL, a backfill)
 * needs no conversion at the call site. A float throws, and so does a `bigint` past
 * `Number.MAX_SAFE_INTEGER` — see `parseMinor` in `columns.ts`.
 */
/**
 * The physical columns behind a money property, when they are not `<name>_minor`,
 * `<name>_currency` and `<name>_scale`. Named per part and merged over those defaults, so a table
 * that renamed one column does not have to restate the other two.
 */
export interface MoneyColumnNames {
  readonly minor?: string;
  readonly currency?: string;
  /**
   * `null` says this table has NO scale column — the ordinary shape of a money column written
   * before scale existed. Every amount in it is then at the currency's own minor unit, which is
   * what an absent scale already means, so nothing is lost but the ability to store a sub-cent one.
   */
  readonly scale?: string | null;
}

export interface MoneyInput {
  readonly minor: bigint | number;
  readonly currency: string;
  /**
   * Carried through the write, never invented: `undefined` means the currency's own minor unit and
   * `0` means whole units, and the two must not collapse. `null` is accepted because that is what
   * the `<name>_scale` column holds for an amount that declared none.
   */
  readonly scale?: number | null;
}

/**
 * What the author declared. Where it landed — table, property key, physical name — is the
 * binding `entity()` records (see `column.ts`), so a name is never written twice.
 */
export interface ColumnMeta {
  readonly kind: ColumnKind;
  readonly notNull: boolean;
  readonly primaryKey: boolean;
  readonly unique: boolean;
  readonly index: boolean;
  /** Presence of a tenant column is what turns tenancy on. See `tenancy.ts`. */
  readonly tenant: boolean;
  /**
   * The physical column, when it is not `snake(property)`. The whole of what makes an existing
   * table addressable: `githubLogin` on a row, `gh_login` in every statement, decided once here
   * and read through `columnName()` by every projection.
   */
  readonly name?: string;
  readonly length?: number;
  /** `text().collate('C')`: absent is the database's default collation. `'C'` is code-point order. */
  readonly collation?: 'C';
  /** `numeric(precision, scale)` — both, or neither. A bare `numeric` is unbounded on purpose. */
  readonly precision?: number;
  readonly numericScale?: number;
  /** The element column of an `array`, which carries the element's own kind and `$parse`. */
  readonly element?: AnyColumn;
  /** Where money's three physical columns live, when the table already named them. */
  readonly parts?: MoneyColumnNames;
  readonly values?: readonly string[];
  readonly default?: ColumnDefault;
  readonly onUpdate?: ColumnDefault;
  /** Takes the physical name, so a CHECK can be written before that name is known. */
  readonly check?: (column: string) => string;
  /** A thunk: schema modules reference each other in a cycle. */
  readonly references?: () => AnyColumn;
  readonly onDelete?: OnDelete;
  /** `references(target, { crossTenant })`: the reason, stated once, read only at describe time. */
  readonly crossTenant?: string;
  /**
   * Presence is what puts this column in the entity's generated `tsvector`, and the value is its
   * weight. A modifier and not a column of its own: the vector is derived from every searchable
   * column at once (`search.ts`), so declaring it per column would be one vector per column and
   * one GIN index per column.
   */
  readonly searchable?: SearchWeight;
  /**
   * Presence marks this column as personal data, and the value is what kind. Read by a subject
   * export or erase (`personal-data.ts`); never on `$describe()` — it changes no DDL, so it must
   * not move the drift hash.
   */
  readonly personalData?: PersonalDataKind;
  /**
   * The state machine this column's values move through, when one was declared. Built once at
   * declaration (`stateMachineOf`) so an illegal table is a refusal where it was written, and held
   * as the built machine rather than the literal table because the literal is an object a caller
   * indexes by a data key.
   */
  readonly machine?: StateMachine;
  /**
   * Presence is what makes this column SEALED: stored as `@ultimat3/core`'s `seal()` output, opened
   * on read, absent from every schema that leaves the server. `sealed-repo.ts` is the one reader
   * that seals and opens; everything else reads it to refuse (`sealed-declaration.ts`).
   */
  readonly sealed?: SealedMeta;
  /**
   * `references(() => posts.id, { countedIn: () => posts.likeCount })`: the parent integer the
   * database keeps equal to the number of rows pointing there. `counter.ts` reads it.
   */
  readonly countedIn?: CountedIn;
  /**
   * `json(schema)`'s schema, beside the `$parse` that validates through it, so a reader that must
   * PRODUCE a storable value (`@ultimat3/testing`'s seed values) draws from the declaration rather
   * than guess. Not on `$describe()`: the DDL is `jsonb` whatever it holds, so no hash moves.
   */
  readonly schema?: StandardSchemaV1<unknown, unknown>;
  /** Drawn from where the published node says less than `$parse` holds. Not on `$describe()`. */
  readonly sampledAs?: SchemaNode;
}

/** What `.sealed(options)` declared, resolved. */
export interface SealedMeta {
  /** Deterministic seal: equality in `where` and `.unique()` are allowed, and nothing else. */
  readonly lookup: boolean;
  /**
   * The parser the column had BEFORE it was sealed — the one that judges a plaintext, `max`
   * included. The column's own `$parse` passes any string shaped like a sealed value (a driver
   * hands it one), so a value about to be sealed is judged by this instead.
   */
  readonly plaintext: (value: unknown) => unknown;
}

export interface SealedOptions<Lookup extends boolean = boolean> {
  /**
   * Seal deterministically so the column can be matched by equality (`where`, `in`, `.unique()`).
   * It REVEALS EQUALITY: two rows holding the same value store the same string. Never for a
   * low-entropy value — a boolean, a status, a PIN.
   */
  readonly lookup?: Lookup;
}

/**
 * `Optional` is the phantom that says "this column has a default", so an insert may omit it.
 * It is a real boolean at runtime too, so nothing has to be re-derived to check it.
 */
export interface Column<T, Optional extends boolean = false> {
  readonly $meta: ColumnMeta;
  /** Runtime guard AND the carrier of the column's TypeScript type. */
  readonly $parse: (value: unknown) => T;
  readonly $optional: Optional;
  /** `boolean`: only a uuid key carries a generated default, so only it becomes optional. */
  primaryKey(): Column<T, boolean>;
  nullable(): Column<T | null, Optional>;
  unique(): Column<T, Optional>;
  /** Marks the tenant column; a query without an org predicate then throws. */
  tenant(): Column<T, Optional>;
  references(target: () => AnyColumn, options?: ReferenceOptions): Column<T, Optional>;
  default(value: T): Column<T, true>;
  /**
   * The physical column name, when the table does not spell it `snake(property)`. Name it LAST in
   * a chain: this link returns the general column, so a builder's own methods (`defaultNow()`,
   * a uuid key's narrowed `primaryKey()`) are declared before it — `uuid()` and `timestamp()`
   * override it to keep theirs, and nothing else has any.
   */
  column(name: string): Column<T, Optional>;
  /**
   * Adds this column to the entity's one generated `tsvector`, at `weight` (default `D`). Text
   * only — every other kind is refused here, where the chain was written.
   */
  searchable(weight?: SearchWeight): Column<T, Optional>;
  /**
   * Marks the column as personal data of `kind` — what `accountExport`/`accountErase` walk. No DDL
   * moves, so marking an existing column is not a migration.
   */
  personalData(kind: PersonalDataKind): Column<T, Optional>;
}

/**
 * `enumerated()`'s own column: the one that may declare a state machine, because it is the one
 * that already declares a closed set of values for the machine to move through.
 *
 * The links below are overridden for the reason `UuidColumn`'s and `TimestampColumn`'s are — the
 * generic chain answers the general `Column`, so `enumerated(S).default('draft')` would lose
 * `transitions` and `enumerated(S).transitions(T).column('c')` would lose the machine's own type.
 */
export interface EnumeratedColumn<V extends readonly string[], Optional extends boolean = false>
  extends Column<V[number], Optional> {
  /**
   * Declares which values may follow which. The states are `V` — this column's own — so the
   * framework never names one: a missing state, an unknown key and an unknown target are each a
   * compile error against the set the app already wrote.
   *
   * A state machine column may not be nullable: NULL is not a state, so nothing could say what it
   * may move to.
   */
  transitions(table: TransitionTable<V[number]>): EnumeratedColumn<V, Optional>;
  default(value: V[number]): EnumeratedColumn<V, true>;
  column(name: string): EnumeratedColumn<V, Optional>;
}

/**
 * A uuid primary key is generated (v7) when omitted, which is why it narrows to `true`.
 *
 * `T` is the declared id type: `uuid<PostId>()` carries the brand from here to the row, the
 * insert and every repository signature, so a `PostId` cannot be passed where a `UserId` is
 * wanted. It defaults to `string`, so an unbranded declaration reads exactly as it did.
 */
export interface UuidColumn<T extends string = string, Optional extends boolean = false>
  extends Column<T, Optional> {
  primaryKey(): Column<T, true>;
  column(name: string): UuidColumn<T, Optional>;
}

export interface TimestampColumn<Optional extends boolean = false> extends Column<Date, Optional> {
  defaultNow(): TimestampColumn<true>;
  onUpdateNow(): TimestampColumn<Optional>;
  column(name: string): TimestampColumn<Optional>;
}

/**
 * `text()`'s own column: the one that may be sealed, because a sealed value is a string and no
 * other kind has a use for it. `nullable()`, `unique()`, `default()` and `column()` keep the
 * builder, so `.sealed()` reads the same wherever it sits among them.
 */
export interface TextColumn<T extends string | null = string, Optional extends boolean = false>
  extends Column<T, Optional> {
  nullable(): TextColumn<T | null, Optional>;
  unique(): TextColumn<T, Optional>;
  default(value: T): TextColumn<T, true>;
  column(name: string): TextColumn<T, Optional>;
  /**
   * Order and compare this column by code point (`collate "C"`), the order a live window's matcher
   * keeps — so a live query may order by it. `'C'` only; changing it is `x db gen`.
   */
  collate(collation: 'C'): TextColumn<T, Optional>;
  /**
   * Seal this column under the app's master key: the row still reads `string`, the database holds
   * `x1.<keyId>.<iv>.<ciphertext>`, and no view, `$schema`, record or predicate carries it.
   * `.sealed({ lookup: true })` allows equality at the cost of revealing it.
   */
  sealed<const Lookup extends boolean = false>(
    options?: SealedOptions<Lookup>,
  ): SealedColumn<T, Optional, Lookup>;
}

/**
 * A sealed column. `$sealed` is the phantom the typed handle reads: `'opaque'` is refused in every
 * predicate, `'lookup'` in everything but equality. It is a real string at runtime too.
 */
export interface SealedColumn<
  T extends string | null = string,
  Optional extends boolean = false,
  Lookup extends boolean = false,
> extends Column<T, Optional> {
  readonly $sealed: Lookup extends true ? 'lookup' : 'opaque';
  nullable(): SealedColumn<T | null, Optional, Lookup>;
  /** `lookup` only: uniqueness over ciphertext needs equal values to seal equal. */
  unique(): SealedColumn<T, Optional, Lookup>;
  column(name: string): SealedColumn<T, Optional, Lookup>;
}

/** The columns no predicate may name, and the ones only equality may. Read by `query.ts`. */
export type OpaqueKeys<C extends ColumnMap> = {
  [K in keyof C]-?: C[K] extends { readonly $sealed: 'opaque' } ? K : never;
}[keyof C];
export type SealedKeys<C extends ColumnMap> = {
  [K in keyof C]-?: C[K] extends { readonly $sealed: string } ? K : never;
}[keyof C];

/**
 * Which keys the typed chain refuses: `opaque` in every predicate, `sealed` (opaque and lookup
 * both) in an order or a group. A pair rather than the column map itself, so `ReadBuilder` stays
 * row-shaped and a `select()` or a `preload()` carries it along unchanged.
 */
export interface SealedKeySet {
  readonly opaque: PropertyKey;
  readonly sealed: PropertyKey;
}

/** The default: an entity with no sealed column, and every row-agnostic consumer. */
export interface NoSealedKeys {
  readonly opaque: never;
  readonly sealed: never;
}

export interface SealedKeysOf<C extends ColumnMap> {
  readonly opaque: OpaqueKeys<C>;
  readonly sealed: SealedKeys<C>;
}

/** A filter's shape: the row without the columns no predicate may name. */
export type Filterable<Row, S extends SealedKeySet> = [S['opaque']] extends [never]
  ? Row
  : Omit<Row, S['opaque']>;

/**
 * The row as it leaves the server: without its sealed columns. `[…] extends [never]` so an entity
 * with none — and every row-agnostic `EntityCore` — keeps `Row` itself, not a mapped copy of it.
 */
export type WireRow<Row, C extends ColumnMap> = [SealedKeys<C>] extends [never]
  ? Row
  : Omit<Row, SealedKeys<C>>;

export type AnyColumn = Column<unknown, boolean>;

export type ColumnMap = Readonly<Record<string, AnyColumn>>;

export type TypeOf<C> = C extends Column<infer T, boolean> ? T : never;

/**
 * How a row is addressed: the type its own `id` column declared, or `string` when the entity is
 * keyed by something else (a composite key, or an unbranded uuid).
 *
 * This is where a brand used to die. `RowOf` and `Insertable` carry it through the derivation
 * without help, but `Repo.findById(id: string)` and `Table.update(id: string, …)` erased it at
 * the last hop — so `posts.update(someUserId, …)` type-checked and Postgres returned nothing.
 * `IdOf<Row>` collapses to `string` for every unbranded entity, so nothing that compiled before
 * stops compiling.
 */
export type IdOf<Row> = Row extends { readonly id: infer I extends string } ? I : string;

/** The row type a column set describes. This derivation is why the package exists. */
export type RowOf<C extends ColumnMap> = {
  readonly [K in keyof C]: TypeOf<C[K]>;
};

type DefaultedKeys<C extends ColumnMap> = {
  [K in keyof C]-?: C[K]['$optional'] extends true ? K : never;
}[keyof C];

/**
 * A `.nullable()` column is omissible too, and that is not a convenience — it is the difference
 * between declaring a fact and restating an absence. `nullable()` widens the type to `T | null`
 * without setting `$optional`, so every insert had to spell out `avatarKey: null, deletedAt: null`
 * for columns whose whole meaning is "there may be nothing here", and SQL was going to write NULL
 * either way. That is boilerplate the declaration already contains.
 *
 * Omitting it and passing `null` stay equivalent, deliberately: a caller building a row
 * programmatically should not have to strip keys to avoid a type error.
 */
type NullableKeys<C extends ColumnMap> = {
  [K in keyof C]-?: null extends TypeOf<C[K]> ? K : never;
}[keyof C];

/** Money is the one column whose write shape is wider than its row shape. */
type InputOf<T> = T extends MoneyValue ? MoneyInput : T;

/** What an insert must supply: every column that is neither defaulted nor nullable. */
export type Insertable<C extends ColumnMap> = {
  readonly [K in Exclude<keyof C, DefaultedKeys<C> | NullableKeys<C>>]: InputOf<TypeOf<C[K]>>;
} & {
  readonly [K in DefaultedKeys<C> | NullableKeys<C>]?: InputOf<TypeOf<C[K]>>;
};

/**
 * A whole row as a WRITER may spell it — the row's own type, or money's wider write shape.
 *
 * `Insertable` says this at the `database()` seam, where the columns are still in hand;
 * `Repo.insert`/`insertAll`/`upsertAll` reach the same rows one layer down with only `Row`, and
 * they took `Row` itself — so the `bigint` minor unit `MoneyInput` documents, `narrowMoney` exists
 * to narrow and both drivers already store correctly was a compile error at the one entry point a
 * caller uses. `postgresRepo()` is exported, so that caller is public API, not an internal detour.
 *
 * `Row[K]` stays in the union rather than being replaced by `InputOf<Row[K]>`, for the reason
 * `RowPatch` below states: a conditional type over an unresolved `Row` never reduces, so `Row`
 * would stop being assignable to its own write shape and every internal caller would redden.
 */
export type RowWrite<Row> = {
  readonly [K in keyof Row]: Row[K] | InputOf<Row[K]>;
};

/**
 * A patch or a filter: every property optional, **and every property allowed to be present and
 * `undefined`**.
 *
 * `Partial<Row>` cannot say the second half. Under `exactOptionalPropertyTypes` — which this repo
 * has on — `{ k?: T }` means "absent, or a `T`", so `{ postId: undefined }` is a type error, and
 * that is the ONE value every filtered write in this package is built to refuse:
 *
 * - `plan.ts`'s `namedColumns` drops `value !== undefined`, so `deleteWhere({ postId: undefined })`
 *   yields no predicate and throws `X_WRITE_UNFILTERED` rather than deleting the table. That
 *   refusal exists for exactly one caller — a variable that came back `undefined` — and
 *   `Partial<Row>` made the caller unable to spell it and the test unable to prove it.
 * - `updateWhere(filter, { createdAt: undefined })` is `X_PATCH_EMPTY`, one argument over.
 * - `bulk-write.ts`'s `owns()` is `Object.hasOwn`, so for a batch a present-`undefined` property
 *   IS a named column — the opposite reading, deliberately, and equally unspellable.
 *
 * A type that forbids the value its own runtime is written to catch is a type that documents
 * nothing: `bulk-write.test.ts` carried `as Partial<Item>` with the comment
 * "`exactOptionalPropertyTypes` is why it takes a cast to say", which is the defect written down.
 *
 * Money goes through `InputOf`, for the reason `Insertable` does: a patch is a WRITE, and money's
 * write shape is the wider one. `conflictKeyOf`'s own `cellKey` renders a `bigint` minor unit
 * (`${part}n`), so refusing one here would have been a type refusing a value one function down
 * spells out how to serialise. The row's own type stays in the union rather than being replaced by
 * `InputOf<Row[K]>`: a conditional type over an unresolved `Row` never reduces, so `Row` itself
 * stopped being assignable to its own patch and every internal caller reddened. Both spellings are
 * accepted here, which is the honest statement anyway — a patch may carry either.
 */
export type RowPatch<Row> = {
  readonly [K in keyof Row]?: Row[K] | InputOf<Row[K]> | undefined;
};

// A declared index is its own vocabulary (`index-def.ts`); re-exported so a column import stays one.
export type { IndexDef } from './index-def';
