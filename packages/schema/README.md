# ✅ @ultimat3/schema

Tier 0. The validation seam. One schema declaration projects to a runtime validator, a TypeScript
type, a JSON Schema, an OpenAPI body, an MCP tool `inputSchema` and HTTP query coercion.

`bun add @ultimat3/schema` · guide: [The Eight Primitives](https://github.com/developerz-ai/ultimate/wiki/The-Eight-Primitives)

| Owns | Module |
|---|---|
| Standard Schema v1 types + `validate()` / `parse()` for **any** conforming library | `standard.ts` |
| the blessed `t` namespace | `t.ts` |
| builtin validators behind `t` | `validators.ts` |
| the introspectable IR every generator walks | `node.ts` |
| `Schema` factory, `Infer` machinery, `.refine()` | `builder.ts` |
| how a rejected value is described — its shape, never its content | `describe-value.ts` |
| `JsonValue`, `t.json()` / `jsonSchema()`, the 256-level nesting cap | `json-value.ts` |
| a union routed by one literal key | `discriminated-union.ts` |
| `configureSchemaProvider()` — the swap point | `provider.ts` |
| `@ultimat3/schema/adapter`, off the barrel: `builtinProvider`, `schemaProvider()` (the active one), `resetSchemaProvider()` — for a provider author and test teardown | `adapter.ts` |
| schema → JSON Schema (OpenAPI + MCP) | `json-schema.ts` |
| HTTP-boundary coercion, kept out of validation | `coerce.ts` |
| `X_VALIDATION_FAILED` with path-annotated issues | `errors.ts` |
| `SCHEMA_RULES` — the closed vocabulary an issue's `rule` names — and `issueRuleFacts` | `schema-rules.ts` |
| `.sensitive()`'s two readers: `maskSensitive`, `assertNoSensitiveOutput` | `sensitive.ts` |
| `@ultimat3/schema/sample`, off the barrel: `sampleInput` (the minimal value), `arbitrary(schema, { seed, run })` (the contract step's generated inputs), one walker over a `Draw` (`minimalDraw`, `seededDraw`), `sampleGaps`. A `SchemaNode.sampledAs` is what a node is drawn from in its place, where it says less than its parser holds; it is never published | `sample.ts`, `sample-draw.ts`, `sample-seeded.ts` |

## `t`

```ts
import { t, type Infer } from '@ultimat3/schema';

export const publishPost = t.object({
  postId:   t.uuid,
  notify:   t.boolean.default(true),
  title:    t.string.min(3).max(80),
  tags:     t.array(t.slug, { max: 10 }),  // inclusive item-count bounds, both optional
  price:    t.money,                 // { minor: 1999, currency: 'EUR' } — never a float
                                     // { minor: 2, currency: 'USD', scale: 6 } is $0.000002
  timeZone: t.timezone,              // real IANA validation, not an annotation
  cursor:   t.optional(t.cursor),
});

type PublishPost = Infer<typeof publishPost>;
```

| Value schemas | Factories | Methods |
|---|---|---|
| `string` `number` `boolean` `date` `uuid` `email` `url` | `object` `array` `enum` `literal` `union` `discriminatedUnion` `record` `optional` `nullable` `refine` | `.default(v)` `.optional()` `.nullable()` `.describe(s)` `.sensitive()` `.refine(r)` |
| `money` `timezone` `locale` `slug` `cursor` `json()` | `object(...).extend/.pick/.omit` | `string.min/.max/.pattern`, `number.min/.max/.int` |

`nullable` is a value the row holds; `optional` is the caller omitting the key. Every composer
ships once, as a `t` member (`t.nullable`, `t.refine`, …); since v31 its free twin is internal —
`arraySchema`, `discriminatedUnionSchema`, `enumSchema`, `nullableSchema`, `optionalSchema`,
`refineSchema`, `unionSchema`. `jsonSchema`, `recordSchema`, `literalSchema` and `objectSchema` stay
exported beside `t`.

Unknown object keys are **dropped**, never forwarded — an action cannot be mass-assigned.

### `.sensitive()` — sent in, never written down, never sent back

`cardPan: t.string.sensitive()` is JSON Schema's `writeOnly`, published as such. Last in a chain:
it answers a plain `Schema`. Read by the walkers that hold the schema, never by a key table, so
flagging `note` on one action changes nothing another action records:

| Reader | What it does |
|---|---|
| `maskSensitive(schema, value, '[redacted]')` | a copy with every flagged field replaced — through objects, arrays, records and EVERY union branch (fail closed, no branch resolution). The same reference when nothing is flagged |
| `assertNoSensitiveOutput(owner, schema)` | `X_SCHEMA_SENSITIVE_OUTPUT` naming the path — an action's `output` and a query's `rows` are checked at registration |

Reach, exactly: the `audit: true` record of an action or a query, and `x jobs show` (a job whose
declaration is gone shows its input `[redacted]` whole). **Not** an app's own log line — a
`logger.info('x', input)` holds no schema; that stays `redactKeys` or a `Secret`. PII read back
and only hidden in logs is `redactKeys(['ssn'])`, not this flag.

### An issue names its `rule`

Every builtin refusal carries `rule` from `SCHEMA_RULES` and the declared `params` a translator
interpolates — ``t(`form.${issue.rule}`, issue.params)``, never a match on the English `message`:

| `rule` | `params` |
|---|---|
| `required` (nothing sent) · `type` | — · `{ type }` (`string`, `number`, `object`, `money`, …) |
| `string.min` `string.max` | `{ min }` `{ max }` (characters) |
| `string.pattern` · `string.format` | `{ pattern }` · `{ format }` (`uuid`, `email`, `uri`, `timezone`, `locale`, `date-time`) |
| `number.min` `number.max` `number.integer` | `{ min }` `{ max }` — |
| `enum` · `literal` · `union` | `{ values }` (`a \| b`) · `{ value }` · — (a discriminated union: `{ values }`) |
| `array.min` `array.max` | `{ min }` `{ max }` (items) |
| `record.key` `json` `money` | — |
| `refine` | `{ name }` |

The values are contract like an `X_*` code: added, never renamed (`schema-rules.test.ts` pins the
list). `rule` is optional on the issue type — a third-party provider names none — and the exported
`fail(path, message, rule?, params?)` takes both optionally for a provider. Inside this package a
builtin refuses through `rejected`, whose `rule` is required.

Refused at the boundary rather than guessed at (`As of 2026-10`):

| Schema | Refuses | Because |
|---|---|---|
| `t.date` | a day its month does not have — `2026-02-30`, `2026-04-31`, month `13` | `new Date` rolls it over to March 2nd; `@ultimat3/time`'s `plainDate` already refused it |
| `t.url` | leading / trailing spaces and C0 controls, a tab or newline anywhere | the URL parser strips them in silence and the validator returns the string as written. Trim before parsing |
| `t.object` `t.record` `t.money` | anything whose prototype is not `Object.prototype` or `null` — a `Map`, a `Date`, a class instance | none has the own keys the schema declared, so it parsed to `{}` |
| `.default(v)` | a `v` the schema itself rejects — `X_SCHEMA_DEFAULT_INVALID`, thrown where it is declared | an omitted field parsed to a value the same schema refuses when sent |
| `t.array(items, { min, max })` | fewer than `min` or more than `max` items, before any item is read; at declaration, a bound that is not a whole number from 0 up, or `min > max` — `X_SCHEMA_BOUNDS_INVALID` | the bounds sit on the array node, so OpenAPI and the MCP tool schema publish them as `minItems`/`maxItems` — a `t.refine` count was prose no generated client could enforce |

`t.email` takes one inbox written many ways (`As of 2027-01`): `x<me@a.com>`, `(x)me@a.com` and `"me"@a.com` are all
mailed to `me@a.com`, so a limit of one account per address holds nobody. 34.0.0 refuses them. Until then a form
where an address is typed says so itself, and rows already stored stay readable:

```ts
import { t } from '@ultimat3/schema';

export const signUp = t.object({ email: t.email.pattern(/^[^()<>[\]:;,\\"]+$/) });
```

### `t.json()` — a payload whose shape is somebody else's

```ts
import { t, type Infer, type JsonValue } from '@ultimat3/schema';

export const hook = t.object({ event: t.slug, payload: t.json() });
export const payload: JsonValue = ({} as Infer<typeof hook>).payload;
// entity column: json(t.json()) — a jsonb that stores what it was sent
```

| Accepts | Refuses (with the issue's path) |
|---|---|
| `null`, booleans, finite numbers, strings, arrays and plain / null-prototype objects of them, recursively | `undefined` (an array hole too), functions, symbols, bigints, `NaN` / `±Infinity`, a `Date`, a `Map` / `Set` / class instance / typed array, a cycle |
| every key, `__proto__` and `constructor` included — answered on a null-prototype copy | a NUL or a lone UTF-16 surrogate in a string or a key — Postgres `jsonb` refuses both (measured, PG 17) |
| at most `JSON_MAX_DEPTH` (256) nested containers | one more: the walk recurses per level, and an unbounded one was a `RangeError` |

A path into a JSON object is the entry's **position** (`payload[2][0]`), never its key — the
`t.record` rule. A value shared twice is walked once, so a DAG is linear, not exponential. The
JSON Schema is `{}` with the depth bound in `description`; the bound is fixed — narrow it with
`.refine()`. Node `kind: 'json'`, distinct from `unknown` ("the IR cannot say").

Every string-backed schema (`string` `uuid` `email` `url` `timezone` `locale` `slug` `cursor`, with
any `.min/.max/.pattern`) and every `t.record` key **refuses U+0000 and a lone UTF-16 surrogate** —
the rule `t.json()` applies, one predicate (`unstorable-text.ts`). Postgres `text` and `jsonb` cannot
store a NUL, `jsonb` refuses a lone surrogate, and into `text` Bun's sql writes U+FFFD in its place,
so either reached the row write as a 500 or a silent rewrite. A well-formed pair (an emoji), tabs,
newlines and the other C0 controls stay legal text (a field that must hold none says so:
`t.string.pattern(/^\P{Cc}*$/u)`, published with the pattern; what a SEARCH does with one, a space or
nothing, and where it cuts, is the app's own rule). The issue names the fact, never the value:
`title: expected a non-empty string, received a string of 3 characters that contains a NUL
character (U+0000)`. Not published in the JSON Schema — it is a storage fact, not a format.

### Cross-field rules live on the schema

A rule the IR cannot state structurally still belongs to the schema, or it moves into a handler and
disappears from `openapi.json`, the MCP tool schema, the typed client and every form binding at
once — axiom 2 broken for every such rule in the product.

```ts
import { t } from '@ultimat3/schema';

const booking = t.object({ startDate: t.date, endDate: t.date }).refine({
  name: 'end-after-start',                       // stable id → `x-ultimate-refinements`
  message: 'endDate must be after startDate',    // the rule, never the value
  path: ['endDate'],                             // which field the issue lands on
  check: (value) => value.endDate > value.startDate,
});
```

The predicate runs on the **parsed** output and only after the shape passed, so it compares coerced
values and never defends against a type the schema already refused. What ships in the IR is the
declaration, not the closure: `node.refinements`, projected as an `x-ultimate-refinements`
extension **and** appended to `description`, which is the only field an LLM reading a tool schema
is guaranteed to see. `.refine()` returns a plain `Schema`, so refining after `extend`/`pick`/`omit`
— which rebuild from the shape and would drop the rule — is a type error rather than a comment.

A flagged `.pattern(/^[a-z]+$/i)` keeps its flags the same two ways: JSON Schema's `pattern` has no
flag syntax (an inline `(?i)` is not ECMA-262), so the projection publishes `pattern` plus an
`x-ultimate-pattern-flags: 'i'` extension a compiling consumer reads (`@ultimat3/mcp`'s arg
validator), and states the flags in `description` for a reader.

### `discriminatedUnion` names the branch it judged

```ts
import { t } from '@ultimat3/schema';

const body = t.discriminatedUnion(
  'kind',
  t.object({ kind: t.literal('post'), slug: t.slug }),
  t.object({ kind: t.literal('page'), title: t.string.min(3) }),
);
```

`t.union` reports every member's reasons at once, so one bad field in a `post` body arrives as N
contradictory complaints naming fields the caller never sent. This routes on `kind` first and
reports that branch's issues only. A member with no literal (or enum) at the discriminant, or two
members claiming one tag, is `X_SCHEMA_DISCRIMINANT_INVALID` **where the union is built** — a
branch nothing can route to is wrong for every input, not for one request. The node stays
`kind: 'union'` with a `discriminant` beside it, so every existing IR consumer keeps working, and
JSON Schema gains `discriminator: { propertyName }`.

**You rarely import this package.** `action`, `query`, `jobs` and `entity` each re-export the same
`t`, so an authoring file imports its primitive and nothing else. Import `@ultimat3/schema` directly
only where there is no primitive to hang the schema off — app config, a standalone view schema, a
provider swap.

## Errors tell an agent exactly what to send

```ts
import { parse, t } from '@ultimat3/schema';

parse(t.object({ postId: t.uuid, notify: t.boolean }), { postId: 'abc', notify: 'yes' }, 'input');
```

```text
X_VALIDATION_FAILED: value did not match its schema
  cause: postId: expected a uuid, received a string of 3 characters; notify: expected a boolean, received a string of 3 characters
  fix:   send input with the field(s) named in cause corrected to the expected type
```

**An issue message names the shape of the rejected value, never its content**, and `received` on
the issue is empty for the same reason. `@ultimat3/http` folds these messages into
`X_BODY_INVALID`'s `cause`, which is returned to the caller *and* written to the log line — where
the logger redacts by key and a value baked into a string has no key left to redact. Echoing the
value meant a password-strength rule wrote every mistyped password to the central log index in
cleartext. There is no dev-only escape hatch: a flag is one misconfigured environment away from
being the same breach. `describe-value.ts` owns the rule and `describe-value.test.ts` enforces it.

**The issue's PATH is the same public surface**, so it too names only what the framework chose. A
`t.object` segment is a declared field name and stays as written; a `t.record` KEY is the caller's
data, so a failing record entry is named by POSITION — `meta[3]`, the segment `t.array` already
uses. `@ultimat3/http`'s `bodyInvalid` states this contract in its own doc block: the `issues` it
renders "name only facts the framework itself chose". A record keyed by an email address, a phone
number or a pasted credential wrote every one of them into the log index otherwise.

`t.number.int()` demands a **safe** integer. `2 ** 53` is a whole number, and accepting it here
meant the boundary answered 200 and the row write answered 500 for the same value. The published
JSON Schema carries the same bound: `minimum`/`maximum` at `±Number.MAX_SAFE_INTEGER`, or your own
bound where it is narrower.

`error.issues` is `{ path, expected, received, message }[]` with paths like `items[0].price`;
`formatIssues()` renders one line per issue for the dev overlay. `validate()` never throws and
returns the Standard Schema result. Async libraries: `parseAsync()` / `validateAsync()`.

**A refusal is bounded.** Every door — `validate()`, `parse()`, `safeParse()`, `~standard.validate`
— stops collecting at `MAX_ISSUES` (100): a builtin array, object, record or `t.json()` leaves the
rest unchecked, and the result carries `issuesTruncated: true` (`ValidationFailedError.issuesTruncated`,
and `meta.issuesTruncated`). A foreign library's list is cut to the cap. `validate(schema, value,
{ maxIssues })` / `validateAsync(…, { maxIssues })` narrow or widen it; below 1 is
`X_SCHEMA_ISSUE_CAP_INVALID`. A `SchemaError` cause is cut at 4 KiB, as core's is.

This package is tier 0 and cannot import `@ultimat3/core`, so `SchemaError` reproduces
`UltimateError` structurally and carries the same `Symbol.for('ultimate.error')` brand —
`isUltimateError()` from core matches it. Register the codes once from any package that imports
both: `registerErrorCodes(SCHEMA_ERROR_CODES)`.

### Error classes

Every error class `src/index.ts` exports, for `instanceof` inside one process. Across a wire or
a job boundary the class is gone and the `code` is what survives — match on that.

| Class | Code | Declared in |
|---|---|---|
| `BoundsInvalidError` (extends `SchemaError`) | `X_SCHEMA_BOUNDS_INVALID` | `src/errors.ts` |
| `DefaultInvalidError` (extends `SchemaError`) | `X_SCHEMA_DEFAULT_INVALID` | `src/errors.ts` |
| `DiscriminantInvalidError` (extends `SchemaError`) | `X_SCHEMA_DISCRIMINANT_INVALID` | `src/errors.ts` |
| `IssueCapInvalidError` (extends `SchemaError`) | `X_SCHEMA_ISSUE_CAP_INVALID` | `src/errors.ts` |
| `SchemaError` | any schema code; the base of every class that extends it. Extends `Error`, not core's `UltimateError` — schema imports nothing — and carries the same `Symbol.for('ultimate.error')` brand so `isUltimateError` answers `true` | `src/errors.ts` |
| `SchemaUnsupportedError` (extends `SchemaError`) | `X_SCHEMA_UNSUPPORTED` | `src/errors.ts` |
| `SensitiveOutputError` (extends `SchemaError`) | `X_SCHEMA_SENSITIVE_OUTPUT` | `src/errors.ts` |
| `ValidationFailedError` (extends `SchemaError`) | `X_VALIDATION_FAILED` | `src/errors.ts` |

## Swapping the library

The builtin validators (`validators.ts`) are the shipped default — small, dependency-free, no
adapter to install. No ArkType, Zod or Valibot adapter ships in this package; swapping to one
means writing the ~40-line adapter below yourself. All three implement Standard Schema v1, so
any of them works identically once wired.

```ts
import { configureSchemaProvider, type SchemaNode, type TNamespace } from '@ultimat3/schema';

// your ~40-line adapter: the `t` this app writes, built from the library's own types
declare const arkNamespace: TNamespace;
// and its schema as the IR; `undefined` for a value the library did not build
declare function arkToNode(schema: unknown): SchemaNode | undefined;

configureSchemaProvider({ vendor: 'arktype', t: arkNamespace, introspect: arkToNode });
```

`t` reads the active provider on every access, so modules that imported `t` earlier pick up the
swap. `introspect()` is what OpenAPI/MCP generation needs; a provider without it throws
`X_SCHEMA_UNSUPPORTED` with the exact fix rather than emitting an empty request body.

## Unknown keys — what the parse dropped

```ts
import { t, unknownKeys } from '@ultimat3/schema';

const page = t.object({ limit: t.number });
unknownKeys(page.node, { limt: 1 });
// [{ path: 'limt', key: 'limt', declared: ['limit'], present: [] }]
```

An object parse drops a key it does not declare; `unknownKeys(node, value, limit?)` names them,
without changing the parse; `present` lists the declared keys that object already carries. Objects and array items are walked; `t.record`, `t.json()` and `t.money` are
skipped (their keys are the caller's or the kind's). A `discriminatedUnion` walks only the arm its
tag selects, so a key borrowed from a sibling arm is unknown; a plain `t.union` reports a key only
when no arm declares it. Bounded at `limit`, itself at most `MAX_ISSUES`. `@ultimat3/action` and `@ultimat3/query` run it on
every input and refuse what it names as `X_INPUT_INVALID` (#1281); an output or a row is never walked.

## JSON Schema and coercion

```ts
import {
  coerceQuery,
  numeric,
  parse,
  t,
  toJsonSchema,
  toWireOutputSchema,
  toWireSchema,
} from '@ultimat3/schema';

const publishPost = t.object({ postId: t.uuid });
declare const url: URL;

toJsonSchema(publishPost);                    // OpenAPI 3.1 (2020-12)
toWireSchema(publishPost);                    // an MCP tool's inputSchema: what tools/list serves
toWireOutputSchema(publishPost);              // its outputSchema: structure only; undefined for a non-object root
// @ts-expect-error X_SCHEMA_UNSUPPORTED at runtime too — the two spellings are closed
toJsonSchema(publishPost, { dialect: 'x' });
parse(publishPost, coerceQuery(publishPost, url.searchParams));
numeric(' 12 ');                              // 12 — numeric('0x10'), numeric(' '): undefined
```

Coercion is separate from validation on purpose: only the HTTP layer has strings that mean
numbers. `coerceQuery` promotes repeated params to arrays and leaves anything ambiguous
untouched so validation still produces the real error. It never invents data: only a **decimal**
numeral becomes a number (`0x10` stays text; `numeric` is that one reader, for a boundary that
holds a string and no schema node — admin's form decode), only a plain object is read as one (an array is never
spread into `{ 0: … }`), and a union tries **every** member in declaration order — a string some
member already accepts is left alone, and a union of objects coerces through the member whose
literal fields the value carries.
