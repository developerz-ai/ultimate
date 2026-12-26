# @ultimat3/manifest 📋

Generated facts. `x.manifest.json` is emitted from code, committed, and diffed in review —
it is how an agent learns what the app *is* without reading every file.

`bun add @ultimat3/manifest` · guide: [Agents](https://github.com/developerz-ai/ultimate/wiki/Agents)

```ts
import {
  assertNoDrift,
  buildManifest,
  emitManifest,
  frameworkSources,
  type Manifest,
  verifyContract,
} from '@ultimat3/manifest';

type Sources = Parameters<typeof frameworkSources>[0];
declare const app: Sources['app'];
declare const routes: NonNullable<Sources['routes']>;
declare const policies: NonNullable<Sources['policies']>;
declare const committed: Manifest;

const manifest = buildManifest(frameworkSources({ app, routes, policies }));
await emitManifest({ manifest });                  // x manifest
await assertNoDrift({ manifest });                 // x verify
verifyContract({ before: committed, after: manifest });
```

## What it contains

| Section | Facts |
|---|---|
| `routes` | url, render mode, offline strategy, hydrate, revalidate tags, budget, and, `As of 2026-12`, the `permissions` it asks for and the `cache` it may be kept in, `defineAdmin()` pages included. `diffManifest().exposed` lists the pages that opened against an older manifest: never a breaking change, printed by `contract-diff` as `X_ROUTE_EXPOSED` |
| `entities` | table, columns (type, nullability, PK, FK), named invariants |
| `actions` | input + output schema, policy label, **required permissions**, cache invalidations, declared rate limit, MCP exposure, `mutator` when it is one, and, `As of 2026-12`, `records`: whether the HTTP body is `{ data, records }` because an entity row stands in the output |
| `queries` | input schema, policy label, **required permissions**, live, cache tags, and `rows` — the declared row's wire schema, only when there is one. `As of 2026-12` also `records`, `single` (one row, not a list) `format: 'date-time'` on a row's instants, and what a record in a row holds (`additionalProperties`) |
| `channels` | one entry per `channel()`: `name`, `params`, the `catchUp` query a client re-reads on `replay-gap`, the `records` it carries, `events`, `policy` label and `permissions` |
| `mounts` | one entry per bearer mount: `prefix` and `scopes` (scope → names, sorted). Never `resolveToken`. No key at all for an app with no mount |
| `admin` | one entry per `defineAdmin()`: `basePath`; each resource's `filters`, `sorts`, `scopes` (`name`, `default`, `count`) and `rowScoped`; each mounted route's `url`, `view`, `entity` and `permissions`. `[]` for an app with no admin. Read off the process's own declarations — the one section the CLI does not inject |
| `jobs` | input schema, queue, retry policy, step names, and — only when the job declares a cap — `concurrency: { limit, keyed, whenBusy }` |
| `consumers` | one entry per `consumer()` (`@ultimat3/jobs`, a job plus its supervisor task): `queue`, `supervisor`, `arm`, the UTC `rearm` cron, `batch`, `lags`. No key for an app with none |
| `tasks` | cron, tz, jobs enqueued |
| `subjects` | one entry per `defineSubject()`: the entity, `batch`, each reached table's treatment kind (`delete`, `anonymize` with its columns, `retain` with its reason), the framework targets and any `links`. Never the anonymized values. No key for an app with none |
| `policies` | permission, where enforced |
| `permissions` | **derived** from policies + each operation's own list, never declared twice |
| `locales`, `errorCodes` | catalogs a tool can enumerate |

Plus `manifestVersion` (shape version, so a reader can check compatibility) and `app`. The
`buildId` of a `Manifest` is not in the file: `readManifest` and `parseManifest` derive it.

An operation's `policy` is its **display label** — a composite renders as
`and(post:publish, org:administer)`, which is not a permission and matches no grant. Match a grant
against `permissions`; matching on `policy` reports every non-trivially-guarded operation as
enforcing nothing.

`policyTree`, on an action, a query or a channel, is how those permissions are joined:
`{ "or": ["org:read", { "and": ["org:list", "org:admin"] }] }`, with `true` for an `allow()`, `false`
for a `deny()` and `{ "not": … }`. Written for a composite rule only: one permission, or none, is
already whole in `policy` and `permissions`. A committed file older than the field is not drift.

## The app graph — `buildGraph`, `impactOf`, `pathBetween`

Pure, never stored: `buildGraph(manifest, modules?, observed?)` joins the manifest's declared facts
to the module facts the CLI scans (`ModuleFacts`: each file's imports, opaque files, which file
declares which primitive) and to edges a run observed. Every edge carries `declared`, `import` or
`observed`. `impactOf(graph, id)` walks dependents — an opaque file and its dependents are always in
— and sorts them into routes, actions, queries, jobs, MCP tools, published operations, tests and
budgets; `pathBetween` explains one link; `findNode` resolves a name, id or path, or names the
nearest three. `GRAPH_VERSION` versions the shape. `x graph` and `x impact` are its readers.

```ts
import { buildGraph, impactOf, type Manifest } from '@ultimat3/manifest';

declare const manifest: Manifest;
const reach = impactOf(buildGraph(manifest), 'query:postById');
reach.publishedOperations; // non-empty: contract-diff will have an opinion
```

## Determinism

The file is committed and reviewed, so two builds of the same tree must produce identical
bytes. Enforced, not hoped for:

- **No timestamps, no git sha, no hostname, no build counter.**
- Every collection is sorted by a stable key before writing, inner lists included (a route's
  `revalidateTags`, an action's `cacheInvalidates`, a task's `enqueues`) — `Map`/`Set` iteration order is
  insertion order, and insertion order depends on module load order, which depends on the
  filesystem.
- Object keys are written in a fixed order, not `JSON.stringify` order, so reordering a
  struct literal produces no diff.
- `buildId` is a sha256 of `canonicalJson` (`@ultimat3/core`) over the body, so it changes if and only if a fact changed.
- **The file holds no `buildId`.** It would be the one line every change rewrites, so any two branches that touched
  the manifest conflicted in it, whatever their facts (`packages/cli/src/manifest-merge.test.ts`). The contents say it. A file an older
  release wrote still has the line: it is not read, and the next `x manifest` drops it.
- Job `steps` keep declared order. A job's steps are a sequence, not a set.

A manifest that churns on every build trains reviewers to ignore its diff, which defeats the
whole mechanism.

## The contract diff

`diffManifest(before, after)` classifies every change:

| Class | Examples |
|---|---|
| **breaking** | action/query/route/job/**task**/entity/**policy**/**error code** removed; **an input that refuses a value it took, or takes a left-out one for another; an output member removed, retyped or no longer required, or an output value a reader was not told of**; **a policy that refuses a caller it served**; **a rate limit was tightened or introduced**; MCP exposure withdrawn; column removed, retyped, or made NOT NULL; **a column sealed, unsealed, or moved from `lookup` to opaque** (sealing removes the field from every output; unsealing leaves stored values ciphertext); **a column's `primaryKey` or `references` changed in either direction**; **an entity's `table` renamed**; **an invariant added**; **a job's `queue` moved or its `retry.attempts` lowered**; **a route's `surface` changed**; live query became non-live; **an admin, an admin resource or an admin route removed; an admin list's filter, sort or scope removed; its default scope moved; a row scope introduced**; **a read's row, by the output's rule, or its row no longer published**; **a mount's prefix removed, or a name leaving its cut or moving scope** |
| **additive** | primitive added; nullable column added; **a column that lost NOT NULL**; **a sealed column moved from opaque to `lookup`** (reported: equal values now store equal strings); **a policy that lets more callers in and refuses none**; **an action under a permission already in use**; **an invariant dropped**; a rate limit loosened or removed; **more retry attempts**; MCP exposure granted; locale added; an admin, resource, route, filter, sort or scope added; a row scope removed; **an output or row member added, or newly required, or fewer values answered**; **an input member added that may be left out, no longer required, or taking more values**; **a mount, scope or name added** |
| **internal** | a schema's `title`, `description` or `writeOnly`, an output's `default`; a policy whose callers did not change (its clauses reordered, an `allow()` relabelled), or that cannot be judged; cache tags changed (actions **and queries**); render mode changed; **a route's `offline`/`hydrate`/`budget`/`revalidateTags`**; **a task's `cron`/`tz`/`enqueues`**; **a job's `retry.backoff`**; **a job's `concurrency`, declared, edited or removed**; job steps reordered; **an error code's owning package**; `buildId` |

**An input and an output are judged in opposite directions** (`diff-schema.ts`), at every depth, and
each change names its member: `actions.invite.output.team.email: member removed`.

| Change | Input: is a value refused now? | Output or row: does a reader meet what it was not told of? |
|---|---|---|
| member added | additive; **breaking** when required, or when the object took undeclared members | additive |
| member removed | **breaking**; additive when undeclared members are taken | **breaking** |
| member now required / no longer required | **breaking** / additive | additive / **breaking** |
| more values: an `enum` value, `null`, a union variant, a looser bound, a dropped `format` or rule | additive | **breaking** |
| fewer values | **breaking** | additive |
| `default` changed | **breaking**: a caller that leaves it out gets another value | internal |

A list is a **set**, so its order is no change, where any order says the same: `required`, `enum`, a
`type` list, the variants of a tagged union, the rules of `.refine()`. An `anyOf` of literals is
the `enum` it spells out. A list inside a value (`const`, one entry of an `enum`, a `default`) is
that value, and is ordered.

**The variants of an untagged union are ordered**, because the parser is: the first that takes a value
reads it, and drops the members it does not declare. Which one that is, is not worked out. The order
is free where the kinds of the variants say so, two by two:

| Two variants | Free |
|---|---|
| text, number, boolean, `null`, one object, one list | yes. On an action's or a query's input, only `null`, an object, and listed words that are no number, boolean or date: `?at=1` is text, and a list takes any text |
| `t.date` beside a text or a number; `t.json()` beside an object, a list or a date; two lists | no |
| two objects | with a tag (`t.discriminatedUnion`, or a required constant of its own in each). On an input also where each requires a member the other does not declare |

Anywhere else a move, an addition or a removal is `a value may be read by another variant now; not
judged, so counted as breaking`. A single variant that changed is told at its member, `maxLength 80 ->
40`, never as a variant added.

**An answer is more than its schema** (`diff-answer.ts`). The typed client changes two things off the
wire, and both are judged:

| What moved | Why it breaks |
|---|---|
| `date-time` gained or lost in an output, a union or `t.json()` included | a header names it, and the typed client hands over a `Date` where it was text. Money, a file's URL and any JSON arrive as written |
| `records`: an entity row joined an output that held none, or left | the body is `{ data, records }`, so a client that reads the body itself finds its members one level down |

What the comparison cannot judge stays **breaking** and says so, `… changed; not judged, so counted
as breaking`: a `pattern` against another one, a rule whose words changed (the predicate is code), a
change inside `oneOf` or `not`, several variants that changed at once with no constant member to tell
them apart, `$ref`, and any keyword `@ultimat3/schema` does not write. Tag a union with `t.discriminatedUnion('kind', …)` and
each variant is judged by itself: `output[kind=card].brand: member added`.

**An output member added used to be breaking, and for one reader it still is**: a client in another
language that refuses members it does not know. `openapi.json` says `additionalProperties: false`,
and some generators take it at its word. The typed client and every client `x client` writes read
past such a member, unless it is the entity row that turns the body into `{ data, records }`, and so
does the rule: an entity gaining a column would otherwise cost a major. Where such a client reads your API,
generate it to ignore unknown members, or move the major yourself when an output grows. The rule
is about what travels: a value an output no longer answers is additive, and code that still names it
is for that code's own typecheck to find.

**`diff.deferred` is what this major says and does not refuse**: a break 33.2.0 let pass. `internal`
here, breaking in 34.0.0, and until then a finding on a green `contract-diff`, printed whole. A read
whose body gains or loses its envelope, turns from a list to one row, or whose row gains or loses an
instant; what a record in a row holds, which no file said before; an action whose `records` moved
under an unchanged schema; an `enum` that grew by a word another variant may take, named with its
member. For an input the question is 33.2.0's own (`diff-input-passed.ts`): what it passed waits,
whatever the reason, and what it refused never does.

A committed file older than these facts is not drift, and is judged by what it says: an action whose
output changed and carries entity rows now is breaking, since the file cannot say if it did before.
Its fix is no major: run `x manifest` on the base branch and merge that file first.

Two proofs, and neither trusts the classifier. `diff-schema-proof.test.ts` holds both directions
against values: random pairs of schemas, a validator of its own, and no pair may be called anything
but breaking while a value shows the break. `packages/cli/src/verify-contract-wire.test.ts` models
nothing: two real actions one edit apart behind HTTP's own pipeline, and the typed client of the old
one calling the new one.

**A policy is judged on its structure, never on the names in it** (`diff-policy.ts`). A permission
added under `or(...)` lets more callers in; one dropped from it refuses whoever held it alone; under
`and(...)` it is the other way round. The change names a caller it was decided on: `callers with
connector:manage and without org:read are refused now`. A file without `policyTree` is judged from
its label, which every built-in combinator writes in a form that comes apart again.

What cannot be judged is in `diff.undecided`, `internal` and never breaking or additive: one
permission asked for twice (each `can()` may carry a condition, and a condition is code no manifest
holds), a `Policy` the app wrote itself, a rule with more than 4,096 ways through. `contract-diff`
prints each as a warning. A condition that changed under an unchanged label is not in the file at
all, so nothing is said of it.

Every top-level section is classified, and that is checked rather than promised:
`diff.test.ts` walks `ARRAY_SECTIONS` from `schema.ts` and fails on a section nothing reads. Two
of them — `tasks` and `errorCodes` — were unread until 2026-08, along with ten fields, so deleting
every scheduled task reported `internal buildId: content changed` and passed the gate.

One classifier per section, each in its own file: `diff-operations.ts` (actions, queries),
`diff-policy.ts`, `diff-rate-limit.ts`, `diff-entities.ts`, `diff-work.ts` (jobs, tasks),
`diff-answer.ts`, `diff-input.ts` and `diff-rows.ts` over `diff-schema.ts`, `diff-mounts.ts`,
`diff-routes.ts`, `diff-admin.ts`, `diff-registries.ts` (policies, error codes), over the shared
vocabulary in `diff-change.ts`. Under `diff-schema.ts`: `-read` (keywords), `-facets` (one node's
bounds), `-arms` and `-union` (variants), `-order` (whether the variants may change places), `-walk` (direction,
and the memo: each pair of nodes is compared once, so nested unions cost their size and not its
power; `diff-schema-work.test.ts` counts the steps). `diff.ts` is the orchestrator and nothing else.

`verifyContract()` is the gate: a breaking change fails unless the app's **major** version
moved. The version is the app's `package.json` `version`, never `app.config.ts` — `AppConfig`
has no `version` field. An unparseable version counts as "not bumped" — fail-closed. Its cause names
every operation that broke: the first ten with their first change and how many more, any after them
by name and count. `x verify --json` lists every change in the finding's `meta.changes`,
`{ path, detail }` each.

```
X_MANIFEST_BREAKING: a published contract was removed or narrowed
  cause: 1 breaking change(s) from 1.4.2 to 1.5.0 with no major version bump:
         actions.publishPost: action removed
  fix:   bun pm pkg set version=2.0.0 && x manifest   # the major bump in package.json, and the
         manifest that records it — or restore the removed contract
```

`from === to` is the shape this fires in first, and it gets its own cause: the drift gate forces
both sides equal in any green state, so a comparison that "moved" from 0.1.0 to 0.1.0 describes
nothing. It reads `N breaking change(s) against the committed x.manifest.json, with package.json
unchanged at 0.1.0` instead.

An app still at **0.x** gets the same line, with `version=1.0.0`: only the leading integer is
compared, so `0.1.0 -> 0.2.0` does not satisfy the gate. `x manifest` alone clears nothing, at any
version. The gate compares with a commit (HEAD, or a pull request's merge base), and regenerating
the file moves neither. The other way out is taking the break back.

## AGENTS.md: validated, never generated

`checkAgentsMd()` / `assertAgentsMd()` verify that a **hand-written** `AGENTS.md` exists and
is under 12kB. They do not generate prose, and there is deliberately no generator to point at.
`x new` writes `AGENTS.md` as a relative symlink to `CLAUDE.md` (one source), and the check reads
through the link — so the budget holds that one file; `agentsMdMaxBytes` in `x.verify.json` raises it.

Research shows LLM-generated context files *reduce* task success and add steps: the prose
reads plausibly, drifts from reality the moment anything changes, and an agent trusts it over
the code. So the split is fixed:

- **facts are generated** → `x.manifest.json`, regenerated every build;
- **conventions are human-authored** → `AGENTS.md`, short enough to be read every time.

The checker warns (never fails) when `AGENTS.md` starts tabulating schema or route facts, runs
past 200 lines, or claims to be generated. Those warnings ride in the step's `output`, so
`x verify --json` carries them for a human to judge.

`x verify` runs `assertAgentsMd()` inside its `manifest` step — the same step that checks the
generated half — and unlike the drift check it applies everywhere, including a repo that has
never run `x manifest`. Enforced, not documented: both codes below can actually fail a build.

## Local docs: read, never emitted

`scanInstalledDocs()` reads an installed package tree and returns `DocEntry`
values; `searchDocs()` ranks them against a question. This is what `x docs "how does job() retry"`
answers from — offline, from `node_modules`, with no filename known in advance.

There is **no generated `docs.json`**, on purpose. The published artifact *is* the source
(`PUBLISHING.md`): `files` ships `src/**`, `README.md` and `CLAUDE.md`, and Bun runs the
TypeScript directly. Every doc is therefore already inside the tarball — what was missing was
retrieval, not payload. A per-package `docs.json` would be a **second copy** of bytes the install
already has, and the second copy is the one that goes stale. Reading the installed source cannot
disagree with the installed version, because it *is* the installed version.

| Entry | Source | Topic |
|---|---|---|
| `module` | the file header comment on a module `src/index.ts` re-exports, plus its public symbols | `jobs.retry` |
| `guide` | a `##` section of `README.md` or `CLAUDE.md`, quoted verbatim; a fenced `##` line is code, never a heading | `money.README#why-no-floats` |
| `guide` | a wiki page (`scanWikiDocs(dir, origin)`): its intro, then one entry per heading, anchored as GitHub anchors it. `Error-Codes.md` is never read | `wiki.Upgrading#28x--2900-entry-by-entry` |

`githubSlug(heading)` and `wikiHeadings(markdown)` are GitHub's anchor rule, numbering included —
the one copy: `scripts/wiki-anchors.ts` and `scripts/release-notes.ts` import them, so a topic
`x docs` prints and a link the gate accepts cannot drift apart.
`wikiSection(markdown, anchor)` is a page's whole section — subsections included, up to the next
heading of its level — for `x docs Upgrading#<anchor>`. `tokenize()` is the query and name splitter
(camelCase and digit runs, stop words dropped, `sign-in` and `log in` one word each); `searchDocs()` compares one-suffix stems, and at an
equal score ranks a guide over a source header. A query that is a command line (`x g route offline`) scores
where that command, or the start of it, is written out. The ranking is not a stable surface; the regression
set is `docs-search-eval-set-fixture.ts`, held at 26 of 28 by `docs-search.test.ts`. A question
phrased as the task reaches the mechanism through `docs-synonyms.ts` — "paginate a query with a
cursor" reaches `db.keyset`, "poll every N seconds" `realtime.query-poll` — held by eleven task
questions in `docs-synonyms.test.ts` (As of 2026-12), every one in the top 3.

`@ultimat3/manifest/docs-search` is the ranker alone — `searchDocs`, `nearestTopics` and the
`DocEntry`/`DocHit` types — for a browser island that searches a prebuilt index: no scanner, no
`node:fs`, a few kB minified (`docs-search-subpath.test.ts` bundles it and holds that).

The **file header** is the doc unit, not JSDoc. Measured across this repo, `As of 2026-08`: 99.8%
of source files carry a 1–4 line header (2,510 of 2,514), while only 42.3% of public exports have
JSDoc directly above the declaration (1,868 of 4,414) — `job()` itself has none. Ranking a question
against 42% coverage would have missed the framework's most-used export.

Same split as `AGENTS.md` above: this module **derives** facts and **quotes** human prose. It
never writes, and it never synthesises a sentence.

## Every export

`src/index.ts`, explicit; `./docs-search` is the ranker subpath above. As of 2026-12.

| Group | Exports |
|---|---|
| build | `buildManifest(sources)` · `frameworkSources(input)` · `ManifestSources` · `FrameworkSourcesInput` |
| the file | `emitManifest({ manifest, path? })` · `readManifest(path?)` (`undefined` when absent) · `parseManifest(text)` (the same, for `git show <rev>:x.manifest.json`) · `assertNoDrift({ manifest, path? })` · `verifyBuildId(manifest)` (deprecated) · `isManifest(value)` (a `Manifest` in memory, `buildId` included; read a file with the two before) · `MANIFEST_FILENAME` (`x.manifest.json`) · `MANIFEST_VERSION` (1) · `EmitInput` · `EmitResult` |
| the shape | `Manifest` and one `*Fact` per section (`RouteFact`, `EntityFact`, `ColumnFact`, `ActionFact`, `QueryFact`, `ChannelFact`, `MountFact`, `AdminFact`, `AdminResourceFact`, `AdminRouteFact`, `AdminScopeFact`, `JobFact`, `ConsumerFact`, `TaskFact`, `SubjectFact`, `SubjectTableFact`, `SubjectTargetFact`, `SubjectTreatmentFact`, `PolicyFact`, `RateLimitFact`, `MeterFact`, `ErrorCodeFact`) · `JsonValue` · core's `RenderMode`, `OfflineStrategy`, `HydrateStrategy`, re-exported |
| contract | `diffManifest(before, after)` · `verifyContract({ before, after })` · `ManifestDiff` · `ManifestChange` · `ChangeKind` · `VerifyContractInput` · `VerifyContractResult` |
| graph | `buildGraph` · `impactOf` · `pathBetween` · `findNode` · `nodeId(kind, name)` (`query:postById`) · `GRAPH_VERSION` (1) · `GRAPH_NODE_KINDS` · `AppGraph`, `GraphNode`, `GraphNodeKind`, `GraphEdge`, `EdgeProvenance`, `GraphPath`, `Impact`, `ImpactEntry`, `ModuleFacts`, `ObservedEdge` |
| AGENTS.md | `checkAgentsMd` · `assertAgentsMd` · `AGENTS_MD_FILENAME` · `AGENTS_MD_MAX_BYTES` (12,000) · `AgentsMdCheck` · `CheckAgentsMdInput` |
| local docs | `scanInstalledDocs` · `headerComment(source)` · `shortName('@ultimat3/jobs')` (`jobs`) · `searchDocs(entries, query, limit?)` · `nearestTopics(entries, query, limit?)` · `tokenize` · `scanWikiDocs` · `wikiHeadings` · `wikiSection` · `githubSlug` · `isErrorCodesPage` · `DocEntry` · `DocEntryKind` · `DocHit` · `WikiHeading` · `WikiOrigin` |
| errors | `ManifestFactInvalidError` · `ManifestErrorCode` |

## Errors

| Code | Meaning | Fix |
|---|---|---|
| `X_MANIFEST_DRIFT` | committed file no longer matches the code, or was edited by hand; `cause` names the sections | `x manifest` |
| `X_MANIFEST_BREAKING` | contract broke with no major bump | `bun pm pkg set version=<next-major>.0.0 && x manifest`, or restore the contract |
| `X_AGENTS_MD_MISSING` | no `AGENTS.md` | write one by hand |
| `X_AGENTS_MD_TOO_LARGE` | over the byte budget | move facts to `x.manifest.json` |
| `X_MANIFEST_FACT_INVALID` | a fact is `NaN`, `Infinity` or `-0`, which JSON writes back as `null` or `0`, so the file could never match the manifest it was written from | set the declaration that publishes it to a finite number other than `-0` (`0` for zero), then `x manifest` |

### Error classes

Every error class `src/index.ts` exports, for `instanceof` inside one process. Across a wire or
a job boundary the class is gone and the `code` is what survives — match on that. Every other refusal (as of 31.0.0) has no exported class: match its `code`.

| Class | Code | Declared in |
|---|---|---|
| `ManifestFactInvalidError` | `X_MANIFEST_FACT_INVALID` | `src/errors.ts` |
