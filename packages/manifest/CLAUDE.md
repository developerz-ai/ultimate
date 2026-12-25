# @ultimat3/manifest — boundary

Tier 4. May import tier 0–3: `core schema i18n money time cache seo entity policy http action
query jobs realtime`. **Never** `render mcp ai pwa ui admin testing cli`. `package.json` and
`tsconfig.json` declare `schema` too (`sources.ts`).

Route, policy, task and locale facts come from tier 4 / per-app code, so they are **injected**
by the CLI, not imported.

## Owns

| File | Job |
|---|---|
| `schema.ts` | the manifest's typed shape + `MANIFEST_VERSION` |
| `build.ts` | `buildManifest` — pure, deterministic, stably sorted |
| `sources.ts` | wires `describe*` from entity/action/query/jobs into `ManifestSources` |
| `sources-admin.ts` | the declared admins, read off `Symbol.for('ultimate.admin.mounts')` through each one's own `describe()` — never an import of `@ultimat3/admin`. `unknown` in, field by field: a description this build does not understand is skipped whole |
| `diff.ts` | `diffManifest` — the orchestrator: one classifier per section, nothing else |
| `diff-change.ts` | the shared vocabulary: `ManifestChange`, `index`, `diffNamedSet`, `diffScalar` |
| `diff-operations.ts` | actions and queries |
| `policy-tree.ts` | how a policy's permissions are joined: projected from the rule, read back from a file, or out of the label of a file older than the field |
| `diff-policy.ts` | whether a moved policy refuses a caller it served, for actions, queries and channels |
| `diff-rate-limit.ts` | how a declared rate limit moved |
| `diff-meter.ts` | how a declared `meter:` moved: breaking iff a call pattern the old one admitted is refused (UTC periods nest — a shorter period at the same limit is LOOSER); a rename is breaking (`meta.meter` is public), `warnAt` internal |
| `diff-entities.ts` | tables, columns, keys, invariants |
| `diff-work.ts` | jobs and tasks — the two things that fail by silently not happening |
| `diff-routes.ts` | a URL's surface and its delivery facts |
| `diff-admin.ts` | the `admin` section: a filter, sort, scope, resource or mounted route removed is breaking; a default scope moving or a row scope appearing is breaking; a route asks for every permission it lists, so one gained is breaking |
| `diff-registries.ts` | policies and error codes |
| `diff-fixture.ts` | TEST-ONLY: one fully-populated `ManifestSources`. Never in `index.ts` |
| `verify.ts` | `verifyContract` — the major-bump gate |
| `emit.ts` | canonical serialisation, write, `--json`, drift check |
| `agents-md.ts` | read-only AGENTS.md existence + size check |
| `docs-scan.ts` | read-only: an installed package tree → `DocEntry[]`. Never writes |
| `docs-search.ts` | pure ranking of `DocEntry[]` against a question. No I/O, no clock |
| `docs-search-subpath.ts` | the `./docs-search` entry: `searchDocs`, `nearestTopics`, the entry types. Nothing with I/O may join its graph — an island imports it (`docs-search-subpath.test.ts` bundles it for a browser) |
| `docs-wiki.ts` | read-only: a shipped `wiki/` directory → `DocEntry[]`, topic `wiki.<Page>#<GitHub anchor>`; `wikiSection` is one whole section. Never reads `Error-Codes.md` |
| `docs-tokens.ts` | pure: the query/name splitter and the one-suffix stem both sides of `docs-search` share |
| `docs-synonyms.ts` | pure data: a task word (`paginate`, `poll`, `typing`) → the mechanism that does it (`keyset`, `pollEvery`, `debounce`). Keyed on the word, never the stem |
| `diff-schema.ts` | how a JSON Schema moved, member by member and by direction: an input breaks when it refuses a value it took, an output when a member is gone or a value is new to its reader. Not judged means breaking, and the detail says what it was. Never `canonicalJson` inequality: an entity gaining a column would flip every `rows: X.$schema` read |
| `diff-schema-read.ts` / `diff-schema-facets.ts` / `diff-schema-arms.ts` | what a node holds (types, values, the keywords understood; `asRead`: an output's `date-time` is a type of its own, since the typed client answers a `Date`) · one keyword moved, `wider`, `narrower` or `other` · a union taken apart. A keyword `JsonSchema` gains is a type error in `CONSTRAINTS` until it is given a facet and a row in `diff-schema-rules.test.ts` |
| `diff-schema-union.ts` / `diff-schema-order.ts` | two unions variant by variant · whether the variants may change places, told by their kinds alone. Never work out which one reads a value: that rule was wrong six times. A new case is "not judged" until no value can fit both |
| `diff-schema-walk.ts` | direction and memo. Every comparison of a pair of nodes goes through `changesOnce`: without them nested unions are exponential. `diff-schema-work.test.ts` counts steps, never milliseconds |
| `diff-answer.ts` / `schema-answer.ts` / `sources-rows.ts` | the body around the schema: `records`, `single`, a row's instants and what its records hold · those facts' types · where they are read. A thing the client or the server does by a schema and not by its JSON is a fact here first |
| `diff-input.ts` / `diff-input-passed.ts` / `diff-rows.ts` | the directions of `diff-schema.ts` by name · what 33.2.0 asked of an input, word for word: where it said yes every break waits for 34.0.0, where it said no none does. Goes with 34.0.0 |
| `schema-limits.ts` | `RateLimitFact`, `MeterFact`: types only, split from `schema.ts` at the ceiling |
| `diff-mounts.ts` | a bearer mount's cut, per (scope, name): the one classifier that sees a held token's 404, because the primitive stays registered |
| `diff-consumers.ts` | the `consumers` section: a consumer removed is breaking (its stream is never read again, nothing throws); every field that moved is internal |
| `graph.ts` / `graph-schema.ts` | the app graph: `buildGraph` (pure — manifest + injected `ModuleFacts` + observed edges; never a registry or a file), `impactOf`, `pathBetween`, `findNode`. Never written to `x.manifest.json`: a contract that churned on every import. Every edge carries its provenance |
| `schema-subjects.ts` / `diff-subjects.ts` | the `subjects` section (`defineSubject()`): a subject removed, or a table's treatment moving from `retain`/`anonymize` to `delete`, is breaking; a subject or table added is additive; the anonymized VALUES are code and never projected |

## Invariants

- **`checkAgentsMd`'s `maxBytes` is a whole number of 0 or more** (`As of 2026-08-26`),
  `finiteCount('checkAgentsMd', 'maxBytes', …)`, and it is screened in `checkAgentsMd` rather than
  in `assertAgentsMd` because that is the function that READS the option — "inspect without
  throwing" is a promise about the repository's state, not about a caller passing a budget that is
  not a number. `bytes > maxBytes` is false when `maxBytes` is `NaN`, so `assertAgentsMd` passed an
  `AGENTS.md` of any size while the `AgentsMdCheck` it returned reported `ok: false`: the gate's
  throw and the gate's report disagreeing about one file, with nothing raising.
- **No nondeterminism.** No timestamp, git sha, hostname, counter, or unsorted iteration.
  `buildManifest` is pure — it must never read a registry, a clock, or the filesystem.
- Top-level key order in the file is fixed by `KEY_ORDER` in `emit.ts` — `as const satisfies
  readonly (keyof Manifest)[]` AND walked by `emit.test.ts`, the treatment `ARRAY_SECTIONS` has,
  because the annotation catches a key that is not on `Manifest` and only the walk catches one that
  is MISSING. `manifestJson` writes those keys and no others while `fingerprint` hashes the whole
  body, so a 14th field would go into the hash and be dropped from the file — after which
  `assertNoDrift` refuses every file `x manifest` itself writes. **`buildId` is the one key left out
  on purpose**: a hash of the other lines is a line every change rewrites, so any two branches that
  touched the file conflicted in it (#1899, `packages/cli/src/manifest-merge.test.ts` runs `git merge`). `parseManifest`
  derives it; never write another digest of the whole into a committed file.
- **Every author-declared inner list is sorted**, `routes[].revalidateTags` included (`As of
  2026-08-23`). It was the one collection `buildManifest` left in declaration order, so reordering
  `revalidate: [tag.b, tag.a]` in a route file churned `buildId` and emitted a
  `routes.<url>.revalidateTags` change nothing had changed. `jobs[].steps` is the one exception and
  says so at its own declaration: steps are a sequence, not a set.
- `buildId` = sha256 of `@ultimat3/core`'s `canonicalJson` over the body — the framework's one
  INJECTIVE form, and the same one every `diff-*.ts` equality is taken over. It was a local
  `JSON.stringify(sortKeys(v))` until 2026-08-22, exported from `index.ts` as `canonical`
  (**removed, breaking**): that form spells `-0` as `0` and `NaN`/`±Infinity` as `null`, so a
  default a client is told to expect could move and the diff answered "no change". Ordinary JSON
  is byte-identical between the two — both tracked apps' committed manifests hash to the same id
  they already carried — so the swap is observable only where the old form folded. **The published
  document is `manifestJson` and is still `JSON.stringify` with a fixed key order**: an injective
  form emits tokens JSON cannot parse, which is why `@ultimat3/action`'s `stableStringify` exists
  as a separate function and why this one may not be written to disk. **So a fact the document
  cannot hold is refused at build** (`As of 2026-10-02`, `finite-facts.ts`, `X_MANIFEST_FACT_INVALID`
  with `meta.path`): `NaN`, `±Infinity` and `-0` hashed apart from what the file wrote, so a manifest
  carrying one read as drift on every build.
- Job `steps` keep declared order. Everything else sorts.
- `permissions` is derived, never a second declared list — and derived from each operation's own
  `permissions`, **never from `policy`**. `policy` is a DISPLAY label: a composite renders as
  `and(post:publish, org:administer)`, which is not a permission and matches no grant, so deriving
  from it published one fictional entry per composite rule and dropped every real one.
- **An operation's own `permissions` and `rateLimit` are contract, and `diff.ts` classifies both.**
  A policy is breaking when a caller it served is refused, additive (and reported) when it only
  serves more: `diff-policy.ts`, below. A rate limit tightened — in burst OR in refill rate,
  compared cross-multiplied so no rounding can invent a change — is breaking, and so is
  introducing one where there was none; loosening or removing is additive. A limit resolved per call
  is `rateLimitPerCall: { windowMs }` (never beside `rateLimit`): a move to or from one is breaking,
  `diff-meter.ts`'s per-call rule; two of them compare windows (longer is breaking).
- **An absent `permissions` is NOT an empty one.** Unlike `mcp.expose` there is no value to fold
  absence into: `[]` asserts "this operation requires nothing", so reading an absent field that
  way would call every permission of every operation newly required the first time an app diffs
  against a manifest written before the field existed. Absence is no evidence — the comparison is
  skipped. Same for a `rateLimit` neither half of which `toBucket` would accept.
- **A moved policy is one line, `<operation>.policy`, judged on `policyTree`** (`As of 2026-12`, #1878).
  The flat list was compared as if every name were required, so `or(...)` read backwards: widened was
  breaking, narrowed was "access widened". `callers()` lists who a rule lets through or refuses and
  the diff asks whether one caller is in both; never compare name sets, never read `policy` as text
  outside `treeOfLabel`. A refusal found is breaking whatever a `can()`'s condition says; the
  opposite is only claimed when no rule asks for one permission twice, else `undecided`.
- **`policyTree` is written for a composite only, and `assertNoDrift` accepts a file without it**
  (`beforePolicyTree`): an app that only upgraded has a right manifest. `null` is a `Policy` no
  combinator built. `next` may drop the allowance.
- **A rule's label in `policies` / `permissions` is judged with its operation** (`ruleLabels`), and so is
  an `enforcedIn` site `action:` / `query:` (internal): a new action under a permission already in use
  was a break nobody could make.
- **`deferred(path, detail)` (`diff-change.ts`) for a break the last minor let pass**: `internal`, listed in `ManifestDiff.deferred`, printed by `contract-diff` as a finding on a green step. A verdict never gets stricter in a minor. `packages/cli/src/verify-contract-wire.test.ts` is the proof over HTTP: a new rule about what a client reads is tried there.
- **`isManifest` checks every top-level key, never five and a cast.** `diffManifest` reads
  `before.queries`, `before.jobs`, `before.permissions` and `before.locales` with no guard, so a
  section a truncated or hand-trimmed file happens not to carry was a bare `TypeError` two calls
  from the gate that exists to explain. The FACTS inside a section stay unwalked — a manifest
  written before a field existed is still readable, which is `MANIFEST_VERSION`'s rule.
- **A byte count is `Buffer.byteLength`, never `String.length`.** `EmitResult.bytes` measures the
  file on disk and a manifest carries the APP's strings — a locale name, an entity description, a
  title in the app's own language — so UTF-16 code units under-report every non-ASCII one.
  `agents-md.ts` measures the same quantity the same way. Nothing committed carries the number:
  `writeAppManifest` is the only caller and it reads `path` alone, so correcting it is not drift.
- **`--json` is awaited.** `emitManifest({ stdout: true })` writes through `await Bun.write(
  Bun.stdout, …)`: a write to a pipe is asynchronous and `process.exit()` discards the queue, and
  this is the largest payload the CLI prints. Same bug `scripts/stdout-truncation.test.ts` pins.
- **One package's tree costs that package.** `scanInstalledDocs` guards each `scanPackageDocs`,
  and a `package.json` that will not parse is "not a package", not a `SyntaxError` thrown through
  the `Promise.all` for every other package to inherit. `node_modules` is not curated and is not
  stable while an install is running.
- `agents-md.ts` **never writes**. Generated prose lowers agent task success; facts go in
  `x.manifest.json` and conventions stay human-authored.
- `docs-scan.ts` emits **no artifact**. The published tarball is the source, so the docs are
  already installed; a generated `docs.json` would be a second copy of them, and the second copy
  is what drifts. There is no drift check for local docs because there is nothing that can drift.
- `docs-scan.ts` indexes the **file header comment**, not JSDoc: `As of 2026-08`, 99.8% of source
  files carry a header, 42.3% of public exports carry JSDoc, and `job()` is in the missing 57.7%.
- A guide topic is unique within its package — repeated headings take a document-order suffix.
- **`docs-search-eval-set-fixture.ts` is the ranking's regression set**: `docs-search.test.ts` holds it at
  `EVAL_FLOOR` (18 of 20) over the repo's `packages/` and `wiki/`. Ranking is not a stable surface.
- **`docs-synonyms.test.ts` holds the synonyms table**: ten task questions each land their page in
  the top 3 (no floor), four unrelated ones sharing a table word stay off its target, and every
  target is a name the shipped tree carries. A row whose word means more than one task fails there.
- Neither docs module may import a registry or a clock. `docs-search.ts` is pure; `docs-scan.ts`
  reads files and nothing else.
- **A new manifest field ⇒ a `diff-*.ts` rule for it.** Always — a field nothing classifies is a
  fact the gate cannot see, which is the whole reason the field was added. Now enforced rather
  than stated: `diff.test.ts` walks `ARRAY_SECTIONS` (exported by `schema.ts`, the same list
  `isManifest` checks) and fails on a section emptying without a classified change. `tasks` and
  `errorCodes` were unread until 2026-08, along with ten fields — a renamed table, a dropped
  `primaryKey`/`references`, emptied `invariants`, a moved job `queue`, `retry.attempts` 5 → 0, a
  route's `surface`/`offline`/`hydrate`, and a query's `cacheTags` — and every one of them
  reported exactly `[{ kind: 'internal', path: 'buildId' }]` with `hasBreaking: false`. A new
  SECTION needs its own file beside the others; a new FIELD joins the file its section owns.
- **`ActionFact.mutator` is classified, and LOSING it is breaking** (`As of 2026-09`). It was
  written by `sources.ts` and read by no `diff-*.ts` rule — two manifests differing only in an
  action that stopped being a mutator answered `[{ kind: 'internal', path: 'buildId' }]`, the exact
  failure the rule above exists for. A mutator is a client-contract CAPABILITY (it decides the HTTP
  method and the idempotency the typed client and OpenAPI publish), so losing it refuses callers
  written against it and gaining it refuses nobody. Folded with `=== true` rather than compared
  through `diffScalar`: `sources.ts` writes the field only when true, so absence IS `false` here,
  and an older manifest can therefore only under-report a mutator as newly GAINED, which is
  additive. `mcp.description` joins it as `internal` — visible in the file, in no contract.
- **The axis is what a change refuses, not how it reads.** Something that rejects input that was
  valid yesterday is breaking (an invariant added, a NOT NULL, a policy narrowed, a lowered
  `retry.attempts`); something that accepts more is additive and still reported (an invariant
  dropped, a policy widened, more attempts, **a column that lost
  NOT NULL** — `diffColumns` implemented only the tightening half until 2026-08-23, so a loosened
  column was reported as nothing at all). A removal is
  breaking on every section, including the two that fail silently: a deleted task never runs
  again and a job whose `queue` moved piles up where no worker is subscribed.
- **Absence is evidence only where absence has a meaning.** `primaryKey`/`references` absent IS
  "no key", so a dropped one is classified. `surface`, `offline`, `hydrate`, `budget` and
  `revalidateTags` absent means "this file predates the field", so `diffScalar` skips a side that
  carries nothing rather than reporting every route in an upgraded app as re-surfaced.
  `QueryFact.input` follows the same rule (`As of 2026-10-02`): `sources.ts` now projects the
  handle's schema through `jsonSchemaOf` — it wrote none before, so the README's promise was false
  and the input compare never fired — and a committed manifest from before carries none.
  `hasDefault` is different: absent IS "no default", so a NOT NULL column losing one is breaking,
  a nullable one `internal`, gaining one additive.
- **`MANIFEST_VERSION` bumps only when a reader built for the old version would be WRONG** — a
  field removed, retyped, or given a new meaning — never for one that is merely added. Two costs
  make the reflex expensive: `isCompatible` is an equality check, so a bump rejects every
  `x.manifest.json` in existence at once; and `diff.ts` classifies a `manifestVersion` change as
  **breaking**, so it also demands a major release of every APP that regenerates. Charging every
  app a major for a field their readers never had to look at is a fix line that is not true.
  `build.test.ts`'s `shape compatibility` case is the assertion — if it fails, the bump is earned.
- **`QueryFact.subscribes` is the one fact a tier-1 generator cannot reach any other way** (`As of
  2026-08-26`). `@ultimat3/db` needs the tables a live query subscribes to so `x db gen` can grant
  them `REPLICA IDENTITY FULL`, and `@ultimat3/cli` (tier 5) cannot import `@ultimat3/query`'s
  runtime to ask — the manifest is the crossing. Written only when the read declared some:
  `QueryDescriptor.subscribes` is `null` for a read that named none and an empty list is refused at
  `query()`, so absence carries the whole meaning and no plain read pays a key for it. Classified
  in `diff-operations.ts` as **internal** — no caller's contract moved — but reported, because the
  list is what a migration is keyed on.
- `diff.ts` reads `mcp.expose` through `isMcpExposed` from `@ultimat3/core`, on **both** sides.
  `before` is a file parsed off disk, so an older or hand-trimmed manifest can carry an absent or
  non-boolean value that `!==` would classify from; and the fact `sources.ts` publishes has to be
  the answer `@ultimat3/mcp`'s catalog gives, or the gate demands a major bump for a tool that never existed.
- **`consumers` follows `mounts`' rule** (`As of 2026-11`): written only when one is declared, `?? []` on both sides in `diff.ts`. So does `subjects`.
- **`mounts` is written only when there is one** (`As of 2026-11`), unlike `channels` and `admin`, so an app without a mount keeps its bytes; `diff.ts` reads `?? []` on BOTH sides because the key is absent after the last mount leaves. **`QueryFact.rows` present before and absent after is breaking** (the 200 turns untyped; `before` carrying it proves its writer knew the field); absent before is additive.

## Commands

```
bun test ./packages/manifest/
bun run --filter @ultimat3/manifest typecheck
x manifest        # build + emit
x verify          # drift + contract gate, and the AGENTS.md check under the `manifest` step
```
