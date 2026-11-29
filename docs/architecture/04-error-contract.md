# Error contract

`packages/core` owns `UltimateError`. **Never throw a bare `Error`.** Every framework error carries a stable code, a cause, and an exact fix command, and renders identically in a terminal, a browser overlay, and `--json`.

**This page said "Biome fails the build on it" until 2026-08-23, and it never did.** `biome.json`
declares four `style` rules, `noExplicitAny`, two `correctness` rules and `noFloatingPromises` —
no rule about `Error` at all, and test fixtures such as `packages/cache/src/redis-fake-fixture.ts`
threw one under a green gate. What is enforced:

| Where | By | Shape |
|---|---|---|
| a framework **test** | `bun run scripts/test-bare-error.ts`, a step of the gate's `errors` check | a per-package ratchet — 422 sites were already there. Only `throw new Error(…)`, the test stating its own verdict; a `new Error` handed to the subject as input is never reported |
| a **scaffolded app's** shipped source | the `bare-error` guard `x new` writes into `guards/`, run inside the `boundaries` step | a throw, never a construction |
| framework shipped source | **nothing** `As of 2026-08-23` | per axiom 3 this half is a convention. The check that should exist is the app guard's own scan pointed at `packages/*/src`, on the ratchet `test-bare-error.ts` already uses |

Axiom 4: errors are instructions ([`../idea/00-thesis.md`](../idea/00-thesis.md)).

## Anatomy

```ts
throw new UltimateError({
  code: 'X_DB_DRIFT',
  cause: 'table "posts" has column "publish_at" not present in any migration',
  fix: 'x db gen "add publish_at"',
});
```

Three fields at the throw site. Everything else is resolved from the registry —
`UltimateErrorInit` in [`packages/core/src/errors.ts`](../../packages/core/src/errors.ts) is the
declaration, and `UltimateErrorJSON` beside it is what `--json` serialises.

| Field | Where it comes from | Contents | Rule |
|---|---|---|---|
| `code` | the throw site, required | `X_` + SCREAMING_SNAKE | stable forever once shipped |
| `cause` | the throw site, required | what was observed, with the concrete identifiers | names the table, file, route, key — never "invalid input" |
| `fix` | the throw site, required | **an executable command** or a one-line edit instruction | must be runnable/pasteable as written |
| `title` | `describeErrorCode(code)` | the registry's one-line summary | so every instance of a code reads the same |
| `docs` | `describeErrorCode(code)` | `errorDocsUrl` | **omit it at the throw site.** A framework code's page on the docs site; an app's own code has none |
| `retry` | `retryFor(code)`, overridable per throw | `'terminal' \| 'retryable' \| 'retry-after'` | **defaults to `terminal`** — fail closed. Not a boolean. It has an executor as of 2026-08-23: [`20-flight-control.md`](./20-flight-control.md) |
| `meta` | the throw site, optional | structured detail: `{ route, field, chain, actual, limit }` | consumed by `--json` and by MCP tools. Rendered through `renderMetaRecord`, so a value that would throw degrades instead |
| `sourceError` | the throw site, optional | the underlying thrown value this error wraps | never rendered into `cause` — use `renderThrowable` for that |
| `stack` | `Error` | the JS stack | serialised, printed only under `--verbose` |

**`errorDocsUrl(code)` is the whole docs story: one builder, one page per code.** It answers
`https://ultimate.developerz.ai/errors/<CODE>/`, the docs site's page for that code
(`dummy/docs-site`, from `wiki/Error-Codes-<owner>.md`). `@ultimat3/schema` owns it (`error-docs.ts`) and
core re-exports it; `UltimateError`, `SchemaError` and `describeErrorCode` derive their DEFAULT
`docs` from it, and a declaration or a throw site may still set its own. Only a framework code gets
that default — one an `@ultimat3` package registered with `{ owner: 'framework' }`, or one
`SchemaError` declares: an app's (`defineError`) or an unregistered code gets no default docs-site
link, and carries `docs` only when it sets one (`examples/dummy`'s `SeatsExceeded` links its
recipe, `docs://recipes/make-room-for-a-member`). A string that is not an `X_SCREAMING_SNAKE` code
never becomes a path: `errorDocsUrl` answers the `/error-codes/` index for it. `As of 32.0.0`. From 9.x to 31.x `docs` was one wiki page for
every code, because the first per-code links (`https://ultimate.dev/errors/<code>`) answered 404.

**HTTP status is not a field on the error.** `@ultimat3/http` owns the mapping: `registerErrorStatus`
declares it and `statusFor(code)` resolves it, so a tier-0 error carries no opinion about a
transport it cannot import. Default 500; `X_FORBIDDEN` → 403, `X_INPUT_INVALID` → 422.

`cause` and `fix` are the two fields that decide whether an agent closes the loop unaided. An error with a vague cause and a `fix` like "check your configuration" is worse than no error — it consumes a turn and teaches nothing.

## Code registry and naming

| Rule | Detail |
|---|---|
| Prefix | `X_` always. The prefix is what makes a code greppable across logs, JSON, and prose |
| Case | SCREAMING_SNAKE, words separated by `_` |
| Shape | `X_<SUBJECT>_<CONDITION>`: `X_DB_DRIFT`, `X_JOB_MAX_ATTEMPTS`, `X_ROUTE_META_MISSING` |
| Stability | **stable forever once shipped.** A code is a public API — agents match on it, docs URLs resolve to it, dashboards group by it |
| Deprecation | never rename. Add the new code, keep the old one throwing with `data.supersededBy` |
| Ownership | each package declares its own codes in `src/errors.ts` and subclasses `UltimateError` |
| Borrowing | a package that throws another's code names it in `<PKG>_BORROWED_ERROR_CODES` and titles it nowhere. That line is the machine-readable half: it is how `framework.manifest.json` attributes `X_NOT_IMPLEMENTED` to `core` and not to the eleven packages that throw it |
| Uniqueness | one code, one meaning, one package. `x verify` fails on a code declared in two packages |
| Reuse | reuse an existing code rather than minting a near-synonym; add a `rule`/`kind` field in `meta` to discriminate (see `X_BOUNDARY_VIOLATION` in [`02-boundaries.md`](./02-boundaries.md)) |

## Three renderings, one source

### Terminal

```
X_DB_DRIFT: schema differs from migrations
  cause: table "posts" has column "publish_at" not present in any migration
  fix:   x db gen "add publish_at"
```

Two-space indent, aligned labels, no stack trace unless `--verbose`. The stack is noise for an error whose cause is already named.

### Browser overlay (dev)

```
┌─ X_DB_DRIFT ───────────────────────────────────────────────┐
│ schema differs from migrations                             │
│                                                            │
│ cause  table "posts" has column "publish_at" not present   │
│        in any migration                                    │
│ fix    x db gen "add publish_at"            [copy]         │
│ docs   ultimate.developerz.ai/errors/X_DB_DRIFT/           │
│ route  GET /posts                                          │
└────────────────────────────────────────────────────────────┘
```

**The identical strings a terminal shows.** The overlay adds a copy button and a docs link and, when the error came out of a request, the method and path; it never rewords, summarizes, or prettifies the text. The labels are protocol strings, not decoration — [`packages/http/src/overlay.ts`](../../packages/http/src/overlay.ts) says so in its own header. Same words in both places means an agent reading a screenshot and an agent reading stdout reach the same conclusion.

### `--json`

`UltimateError#toJSON()`, verbatim:

```json
{
  "code": "X_DB_DRIFT",
  "title": "schema differs from migrations",
  "cause": "table \"posts\" has column \"publish_at\" not present in any migration",
  "fix": "x db gen \"add publish_at\"",
  "docs": "https://ultimate.developerz.ai/errors/X_DB_DRIFT/",
  "retry": "terminal",
  "meta": { "table": "posts", "column": "publish_at" },
  "stack": "…"
}
```

**There is no `source`, `site` or `stage` field on the error**, and no `data` — `meta` is the one
structured slot. `x errors explain <CODE> --json` does answer a `site: { at, line }`, and that is
the **CLI** locating a throw site in the tree, not something the thrown error carried:

```sh
bun run x -- errors explain X_DB_DRIFT --json
# {"ok":true,"command":"errors","summary":"X_DB_DRIFT — schema differs from migrations",
#  "data":{"code":"X_DB_DRIFT","cause":"…","fix":"…","docs":"…",
#          "site":{"at":"@ultimat3/cli/src/drift.ts","line":182}}}
```

Run it rather than quoting the site: `X_DB_DRIFT` is raised at four call sites and the command
picks one, so both the file and the line move under an unrelated edit. `As of 2026-08-23`.

Over HTTP the same fields become the problem+json body, with `statusFor(code)` as the status code and RFC-9457 `type` set to `docs`. MCP tool errors carry the same object. One serializer in `core`, four consumers.

## Adding a code

**One literal per `fix:`.** `x errors explain <CODE>` prints the fix off the throw site
(`packages/cli/src/ts-scan.ts`, `scanCodeFixSites`), and it reads a `fix:` only when the value is
ONE literal: a ternary or a concatenation of two is refused on purpose — picking a branch would
publish half a fix as the whole one — and the answer degrades to "the fix is built there out of
values only the raised error carries". Two shapes keep it a literal: one line that covers both
conditions (`X_SEAL_INVALID`), or a second class under the same code, each with its own literal
(`SecretsKeyInvalidError` / `SecretsRingKeyInvalidError`). Where a factory has two literals, the
one written FIRST is the one printed — put the case an author meets first there.

| # | Step | File |
|---|---|---|
| 1 | Confirm no existing code fits (discriminate with `meta` if it nearly does) | `packages/*/src/errors.ts` |
| 2 | Register the code **and** write its wiki row in one command: `bun run new-error-code X_PKG_WHAT_FAILED --package <pkg> --title '<one line>' --fix '<command or edit>' (--status <n> \| --off-socket) --cause '<what usually makes it happen>'`. It adds the title to the package's `…TITLES` table and codes list (or its literal `registerErrorCodes({ … })`), the row to `wiki/Error-Codes-<pkg>.md` (the index on `wiki/Error-Codes.md` regenerated), and the code's HTTP status decision, planned together so none lands alone. The registration file is the first of `error-codes.ts`, `<pkg>-error-codes.ts`, `errors.ts`, `<pkg>-error.ts` in a shape it recognises; none is `X_NEW_ERROR_CODE_PATTERN_UNKNOWN`, and then steps 2 and 6 are done by hand, in the same change. **The status is required for a tier ≤ 4 package**, exactly one of: `--status <n>` — the code can answer a request, so it gets a row in `packages/http/src/error-map.ts`; `--off-socket` — it never does, so it is pinned in `scripts/error-map-backlog.ts`. Neither or both is refused naming both; a tier-5 package takes neither. Without it the `errors` step is red with `X_ERROR_STATUS_MISSING` one command later | `packages/<pkg>/src/errors.ts`, `wiki/Error-Codes.md`, `packages/http/src/error-map.ts` or `scripts/error-map-backlog.ts` |
| 3 | Write the `fix` as a command you have actually run | same |
| 4 | Classify it with `registerErrorRetry({ X_YOUR_CODE: 'retryable' })` **only** if it is not terminal — `terminal` is the default and the safe one | same |
| 5 | Add a test that asserts the code **and** that `fix` is non-empty | `packages/<pkg>/src/errors.test.ts` |
| 6 | Check the row step 2 wrote: the cause and fix columns are what a reader acts on. The `errors` step requires a row for every declared code | `wiki/Error-Codes-<pkg>.md` |
| 7 | If cross-cutting, add a row to the table below | `docs/architecture/04-error-contract.md` |
| 8 | Verify: uniqueness at registration, `fix` shape and docs coverage in the `errors` step | `x verify` |

```ts
// packages/entity/src/errors.ts — one file per package, no codes declared inline
import { registerErrorCodes, UltimateError } from '@ultimat3/core';

/** Every code this package throws, and it owns each one. A borrowed code is never titled twice. */
export const ENTITY_ERROR_CODES = ['X_INVARIANT_VIOLATED', 'X_TENANCY_UNSCOPED'] as const;

export type EntityErrorCode = (typeof ENTITY_ERROR_CODES)[number];

export const ENTITY_ERROR_TITLES: Readonly<Record<EntityErrorCode, string>> = {
  X_INVARIANT_VIOLATED: 'a domain invariant rejected this row',
  X_TENANCY_UNSCOPED: 'a tenant-scoped query has no org predicate',
};

// Registration is the import's side effect: `format()` renders the title, and a second package
// claiming one of these fails as X_ERROR_CODE_DUPLICATE rather than silently winning the race.
registerErrorCodes(
  Object.fromEntries(Object.entries(ENTITY_ERROR_TITLES).map(([code, title]) => [code, { title }])),
);

export class EntityError extends UltimateError {}
```

The status is **not** declared here. `ERROR_STATUS` in `@ultimat3/http` is the one place a code
becomes a status, for the reason the next section gives.

**A code a repo script owns** never ships, so it has no package, no registration and no status:
`bun run new-error-code X_SCRIPT_WHAT_FAILED --script scripts/<file>.ts --title '<one line>' --cause '<what usually makes it happen>' --fix '<command or edit>'`
adds it to `wiki/Error-Codes.md`'s never-ships list (unless an `X_FAMILY_*` entry already covers
it) and writes its row on `wiki/Error-Codes-scripts.md`, in code order. A package code's row goes
on `wiki/Error-Codes-<pkg>.md` the same way; either form regenerates the index on
`wiki/Error-Codes.md` (`bun run error-code-pages --check` refuses a stale one,
`X_ERROR_CODE_INDEX_STALE`), and `--section` is refused. `--package`, `--status`,
`--off-socket`, `--browser` and `--server-only` beside it are refused. `scripts/gate-codes.ts`
holds both halves: a code declared under `scripts/` and missing from the list, or listed with no
row, is `X_GATE_CODE_UNDOCUMENTED`. `bun run new-error-code --help` prints both forms.

## Code → HTTP status

`ERROR_STATUS` in [`packages/http/src/error-map.ts`](../../packages/http/src/error-map.ts) is the
one place a code becomes a status. It is closed, and it holds the **framework's** codes — every
package's, because HTTP is the only layer that knows what a status means, so no other package ever
hardcodes one.

An app's own codes are not in it, and `statusFor` falls back to 500. Left there, every
app-defined code answered 500 — and the `error-map` stage reports `status >= 500` to the error
monitor, so a wrong password paged whoever was on call. An app declares its half:

```ts
// beside the module that declares the codes — importing it IS the registration
registerErrorStatus({ X_CREDENTIALS_INVALID: 401, X_SIGNUP_CLOSED: 403 });
```

| Rule | Why |
|---|---|
| the framework table wins, and registering a code it already holds is `X_ERROR_STATUS_INVALID` | an app that could map `X_UNAUTHENTICATED` to 200 changes a contract every client depends on |
| a status outside 100–599 is `X_ERROR_STATUS_INVALID` | a status the runtime cannot send is a 500 with extra steps |
| re-registering one code with a **different** status is `X_ERROR_STATUS_INVALID`; the same status is a no-op | a re-import is not a bug; two answers for one code is |
| an undeclared code is still 500 | a missing row is a loud fault, never a quiet 200 |

The status decides the paging, not only the response: 4xx is the caller's mistake, the problem
document already told them, and a monitor holding those is a log nobody reads. An app that wants
to be paged declares a 5xx and gets one.

## The `fix:` rule

**Every error carries an executable `fix:`.** Not advice — a command, or a one-line edit naming the file.

| ❌ Rejected `fix` | ✅ Accepted |
|---|---|
| `check your database connection` | `x doctor --json` |
| `add a description` | `add description to meta in site/pricing/page.tsx` |
| `see the docs` | `x errors explain X_SW_SCOPE_INVALID` |
| `this is not supported` | `set auth.signInPath = '/signin' in app.config.ts` |
| `retry later` | `x jobs retry 8f2a1c --from-step nudge` |

Enforced by the **`errors` step** of `x verify`. It reads every `fix:` string literal in shipped source — test files and `.d.ts` excluded — and treats a `${…}` interpolation as unknown, so nothing inside one counts as a command.

| Fails on | Code |
|---|---|
| an empty `fix` | `X_ERROR_FIX_INVALID` |
| a `fix` carrying `check`, `make sure`, `try` or `see the docs` with no command token | `X_ERROR_FIX_INVALID` |
| a `fix` citing an `x <command>` the registry does not hold, or one that is **planned** | `X_ERROR_FIX_INVALID` |
| a declared `X_*` code with no row on its owner's page, `wiki/Error-Codes-<owner>.md` | `X_ERROR_CODE_UNDOCUMENTED` |

A **command token** is the `x` CLI, a known tool (`bun`, `bunx`, `git`, `docker`, `psql`, `curl`, …), a literal call expression (`name(`), or a file path (`app.config.ts`, `apps/web/api/index.ts`). "check `x doctor --json`" passes; "check your database connection" does not.

The citation rule is **conditional, and that is load-bearing**: *if* a `fix` names `x <command>`, `citationProblem` (`packages/cli/src/fix-command.ts`) resolves it against the registry — the same one `x help` prints — and a second word is judged as a subcommand only when the spec declares subcommands. A `fix` that names no command at all is fine when it is executable on its own (`set OTEL_EXPORTER_OTLP_ENDPOINT=…`). A **planned** command fails the rule: `x logs tail` parses and `x help` lists it, and running it hands the reader `X_NOT_IMPLEMENTED` instead of the fix.

The docs half is a **host check** the framework repo contributes to the `errors` step — the same seam the tier table uses on `boundaries`.

"Which codes exist?" has one implementation, `collectDeclaredCodes` in `packages/cli/src/error-contract.ts`: one walk of every shipped source file, one entry per code, the owning registry preferred over any throw site and over any registry that borrowed it. The docs check reads it, and so does `framework.manifest.json` — a second scanner over a narrower file set is how the manifest came to omit 26 codes and misattribute a 27th.

Out of reach: a `fix` computed at runtime. `fix: input.fix` has no literal to read, so the step cannot judge it — the value's own author does.

For deliberately unimplemented paths, the throw is still typed and still actionable:

```ts
throw new UltimateError({
  code: 'X_NOT_IMPLEMENTED',
  cause: 'jobs driver "redis" has no claim implementation yet',
  fix: 'drop the jobs: field from apps/<app>/runtime.ts so the boot installs postgresJobDriver() over DATABASE_URL; nothing needs moving first, because enqueue here refuses too, so no job was ever written to it',
});
```

Not a config edit. `JobsConfig.driver` was deleted in 5.0.0 for having no reader, so there is no
key that selects a driver — `jobs:` in `export const runtime = { … }` (`apps/<app>/runtime.ts`) is the seam (31.0.0 deleted `setJobDriver`), and the fix has to name the one that
actually replaces the stub. It names no drain: `x jobs` has no `drain` (it left the registry
`As of 2026-11-15`, [Known gaps](../../wiki/Known-Gaps.md#open-by-decision)) — a command that does
not run in a `fix` is `X_ERROR_FIX_INVALID` — and `enqueue` on a stub refused, so nothing was ever queued onto it; the
"then move what is already queued" clause this line carried until 2026-09-06 was a second
unrunnable instruction. This was
the Redis job-driver stub's own line until 25.0.0 deleted it, quoted rather
than invented: a worked example in the page that DEFINES the rule may not be the one place it is
broken.

## Cross-cutting codes

Thrown by more than one package, or by the gate about any of them; every package may reference them.

| Code | Owner | Status | Meaning | Typical `fix` |
|---|---|---|---|---|
| `X_CONFIG_INVALID` | `core` | 500 | env or `app.config.ts` failed its schema at boot | `x doctor --json` |
| `X_NO_CONTEXT` | `core` | 500 | ALS context read outside a request/job/subscription | `move this call inside a handler` |
| `X_NO_REQUEST` | `http` | 500 | a request-scoped reader (`useRequestCookie`, `setRedirect`) used inside a job or a task | read it in a handler; a job takes the value from its payload |
| `X_ERROR_STATUS_INVALID` | `http` | 500 | `registerErrorStatus()` given a framework code, an out-of-range status, or a second answer for one code | map a code this app owns to a status the framework does not hold |
| `X_NOT_IMPLEMENTED` | any | 501 | a labelled unimplemented driver path | switch to the default driver |
| `X_INTERNAL` | `core` | 500 | a non-`UltimateError` escaped | report with the trace id |
| `X_FLIGHT_GATE_OVERLOADED` | `core` | 503 | a `flightGate` is at `maxConcurrent` with its queue at `maxQueued`; `meta.retryAfterSeconds` is what `retryAfterOf` renders onto the header | retry after `Retry-After`, or widen the ceiling at the call site |
| `X_SUPERSEDED` | `core` | 499 | `fence.guard(issued)` was handed a generation the fence has moved past | discard the answer and re-issue against `fence.generation()` |
| `X_INPUT_INVALID` | `action` | 400 | `input` parse failed; `data.path` names the field | fix the caller's field |
| `X_OUTPUT_INVALID` | `action` | 500 | handler returned a value the `output` schema rejects | fix the handler or the schema |
| `X_FORBIDDEN` | `policy` | 403 | authz refused; `data.reason` is the denial reason | grant the permission or change the actor |
| `X_TENANCY_ACTOR_MISMATCH` | `entity` | 403 | a predicate or a row names a tenant that is not the actor's | scope the read to `ctx.actor.orgId` |
| `X_TENANCY_CROSS_DENIED` | `entity` | 403 | `crossTenant()` refused: the actor's scopes do not carry the capability | grant the cross-tenant scope, or drop the `crossTenant()` |
| `X_DB_DRIFT` | `entity` | 500 | schema differs from migrations | `x db gen "<name>"` |
| `X_BOUNDARY_VIOLATION` | `cli` | build | an import rule broke; `data.chain` is the path | `x fix boundary <file>` |
| `X_ERROR_FIX_INVALID` | `cli` | build | a `fix:` literal is empty, or advice with no command token | `rewrite the fix at <file>:<line> as a runnable command` |
| `X_ERROR_CODE_UNDOCUMENTED` | `cli` | build | a declared `X_*` code has no row in the error reference | `add a row for <CODE> to wiki/Error-Codes-<owner>.md` |
| `X_MANIFEST_STALE` | `manifest` | build | `x.manifest.json` / `openapi.json` differ from the code | `x manifest` |
| `X_BUDGET_EXCEEDED` | `render` | build | route bytes / LCP over budget; `data.cause` names the import | `x fix boundary <file>` |
| `X_BUILD_SKEW` | `http` | 409 | client build ID incompatible with the server contract | `reload` (client-side signal) |
| `X_RATE_LIMITED` | `http` | 429 | token bucket exhausted for `(tenant, actor, route)` | retry after `data.retryAfterMs` |
| `X_CATALOG_MISSING_KEYS` | `i18n` | build | a locale's catalog lacks a key source calls `t()` with | `x i18n sync <locale>` |
| `X_CURRENCY_MISMATCH` | `money` | 500 | arithmetic across two currencies | convert explicitly first |
| `X_TIMEZONE_INVALID` | `time` | 500 | a `zone` that is not an IANA `Area/Location` identifier | pass an `Area/Location` id such as `Europe/Berlin` — never `CET`, and never a single-label legacy name like `Japan` |
| `X_TEST_NETWORK_SEALED` | `testing` | test | unmocked egress inside a test | mock the named URL |

There is no runtime code for *formatting with no zone at all*: `FormatContext.zone` is required
(`packages/time/src/format.ts:14-18`), so an omitted zone is a type error and never reaches a throw.
`X_TIMEZONE_INVALID` covers the case a type cannot — a string that is not an IANA name.

Package-local codes live with their subsystem: jobs in [`08-jobs-internals.md`](./08-jobs-internals.md), realtime in [`07-realtime-internals.md`](./07-realtime-internals.md), rendering/SEO/PWA in [`09-rendering-internals.md`](./09-rendering-internals.md).

## The classification is read, not decorative

`As of 2026-08-23` two readers consult `retry` before deciding to run work again, and both live one
tier apart from the table they read:

| Reader | Effect |
|---|---|
| `nextRetryForError` (`packages/jobs/src/retry-classification.ts`), wired at `execute.ts` | a `terminal` code stops on the attempt that failed — the remaining attempts are a queue slot and a provider bill. `retry-after` replaces the delay, never the ceiling |
| `retryDecision` / `retry` (`packages/core/src/retry-loop.ts`, `retry.ts`) | the same two rules, as a loop any caller can run |

Both read `classifyThrown`, not `error.retry`, and the difference is load-bearing: `retryFor` fails
closed, so every **unclassified** error already carries `terminal`. Reading the field would
dead-letter the first attempt of every job in every app whose codes nobody has classified.
Register the code to have a `terminal` honoured. Mechanism and refusals:
[`20-flight-control.md`](./20-flight-control.md).
