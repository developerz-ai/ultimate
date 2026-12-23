# Boundaries

Every boundary is a **build error**, never a lint warning, never a review convention. Axiom 3: a convention that isn't a build error doesn't exist ([`../idea/00-thesis.md`](../idea/00-thesis.md)).

**One code per condition, not one code for the family.** `X_BOUNDARY_VIOLATION` is this repo's own
tier finding; a generated app's surface rules each carry their own `X_BOUNDARY_*` code, so
`x errors explain` answers the specific mistake instead of a category.

## Framework rules — this repo, `scripts/boundaries.ts`

The script imports no workspace package and reads source through Bun's own transpiler, so the CI job
that runs it needs no `bun install`. Five rules, `As of 2026-10-03`:

| Rule | Code | Forbids | Prevents |
|---|---|---|---|
| the tier table over `packages/*/src` | `X_BOUNDARY_VIOLATION` | importing anything but a strictly lower tier — sideways and upward both fail, unless the edge is in `SIDEWAYS_ALLOW` | `core` depending on `render`; two packages that must be released together |
| the tier **floor** over the same set | `X_TIER_FLOOR_UNDECLARED` · `X_TIER_FLOOR_STALE` | a package sitting above the floor its own imports allow with no reason in `FLOOR_ABOVE` — or a reason left standing for a package that has since reached its floor | a tier that reads as an enforcement and is only a habit; and a waiver protecting nothing while reading as a rule in force ([`01-package-map.md`](./01-package-map.md#floors-the-other-half-of-the-rule)) |
| the leaf rule over a tracked app's `shared/` | `X_BOUNDARY_SHARED_LEAF` | `shared/` loading an `app/` or `site/` **module**. Naming its type is allowed | `shared/` stops being a leaf; the graph becomes bidirectional and unbudgetable |
| the admin one-flattener rule | `X_ADMIN_FLATTENER_VIOLATION` | a second flattener beside `entity-columns.ts` | two answers to "how does a row become columns" |
| the one config loader | `X_CONFIG_IMPORT_OUTSIDE_LOADER` | an `import(` of an app's `app.config.ts` outside `packages/cli/src/app-config-load.ts` (`scripts/lib/config-import.ts`; a tier-forced exemption is a row in `CONFIG_IMPORT_EXEMPT`) | seventeen readers, each with its own defaults and trust policy, disagreeing about one file |

`X_CATALOG_KEY_UNREACHABLE` rides on the same step — the framework catalog defining a key no
framework source can reach. It is a boundary in the same sense: a rule this repo makes about itself
that the framework cannot know.

The **executable** tier table is [`scripts/lib/tiers.ts`](../../scripts/lib/tiers.ts), and the prose
copies in the root `CLAUDE.md` and in [`01-package-map.md`](./01-package-map.md) must agree with it
— `tier-table-drift.test.ts` asserts both, row for row. `SIDEWAYS_ALLOW` is the one list of
declared sideways edges: `llms.txt` carries a generated copy, the root `CLAUDE.md` and
`01-package-map.md` copies are held to it by the same test, and that test refuses any other doc
that enumerates them. **`schema → core` is not one of them and never was**:
`packages/schema/src/errors.ts` states outright that schema may not import `@ultimat3/core`, because
core's error machinery would make tier 0 a cycle.

## Generated-app rules — `packages/cli/src/app-boundaries.ts`

Ten, each with its own code (`BOUNDARY_CODES`, `As of 2026-11`), every one a refusal: `x verify` reports them
in the step's `findings`, and `x fix boundary` re-reports a surface or layer violation as a cut, off one rule → code table.

| Rule id | Code | Forbids | Prevents concretely |
|---|---|---|---|
| `site-imports-app` | `X_BOUNDARY_SITE_TO_APP` | `site/` → `app/`, transitively — one finding per crossing: the first edge in the chain that lands on `app/`, at the file that writes it; the legal `app/ → app/` edges below are never reported (`As of 2026-11-19`, `classify()` in `packages/render/src/surfaces.ts`) | the marketing page that ships a charting library three hops away from any reviewed file ([`../idea/06-surfaces.md`](../idea/06-surfaces.md)) |
| `shared-is-a-leaf` | `X_BOUNDARY_SHARED_LEAF` | `shared/` → `site/` or `app/` at runtime | `shared/` stops being a leaf |
| `app-imports-api-at-runtime` | `X_BOUNDARY_APP_TO_API` | `app/` → `api/` as a **value** import | bundling server handlers into the client. `import type` is allowed; call the typed client instead |
| `surface-imports-surface` | `X_BOUNDARY_SURFACE_IMPORT` | every other surface crossing `SURFACE_SPECS` does not allow — `api/ → site/`, `site/ → api/`, `app/ → site/` (`classify`, `packages/render/src/surfaces.ts`) | a surface table whose `mayImport` lists were read by nothing, so those crossings classified as no violation |
| route → db | `X_BOUNDARY_ROUTE_TO_DB` | `page.tsx` / `layout.tsx` / `route.ts` importing `@ultimat3/db`, a `*/db` or `packages/db/` specifier, `drizzle-orm`, or a slice's `repo` module under any source extension (`./repo`, `../posts/repo`, `repo/index`, `./repo.ts`, and the emitted-JS spellings `./repo.js` / `.mjs` / `.cjs` — `isRepoSpecifier`; `report` and `repository` are names, not repos); the cause names the repo hop. A `site/` page reading a slice is one finding, whose fix is the read beside the page (`repo.ts` + `service.ts`): `x g query` would put it in `app/`, the other violation (`siteReadFix`, `packages/cli/src/app-boundaries.ts`) | N+1 queries in a `<head>` computation, SQL no policy guards, a route that cannot be unit-tested |
| service → http | `X_BOUNDARY_SERVICE_TO_HTTP` | `service.ts` importing `@ultimat3/http` or a `*/http` specifier | a service that only works inside a request — so the identical logic gets re-implemented in a job |
| app → adapter | `X_BOUNDARY_ADAPTER_IMPORT` | a `site/`, `app/`, `api/` or `shared/` module importing `@ultimat3/<pkg>/adapter` at runtime. `import type` is allowed; `apps/<app>/runtime.ts`, tests and `packages/db/factories.ts` are not scanned | an installer or override (`overrideHandler`, an `install*`) called at import time, silently replacing a production port — the port goes in `apps/<app>/runtime.ts` |
| app → loader | `X_BOUNDARY_LOADER_IMPORT` | a `site/`, `app/`, `api/` or `shared/` module importing `@ultimat3/action/loader` or `@ultimat3/query/loader` — `registerAction(s)`/`registerQuery(ies)`, `x`'s module scan's. The one rule that reads the surfaces' `.test.` files too (`app-loader-imports.ts`) | a second registration path beside `defineApi`, and a name stamped outside `apps/<app>/api/index.ts` |
| package → app | `X_BOUNDARY_PACKAGE_TO_APP` | a file under `packages/` importing `apps/` at runtime, relative or by workspace name (`package-boundaries.ts`). `import type` is allowed, and `packages/db/src/` may read an entity module: that is the typed handle `x g entity` writes | a shared package silently depending on one app. No per-package tiers: an app's `packages/` layout is its own |
| role → development entry | `X_BOUNDARY_DEV_IMPORT` | a module the boot scan imports reaching `@ultimat3/cli` (the barrel), `@ultimat3/testing` or `bun:test` through static imports, followed through the app's own files and never into an installed package (`app-dev-imports.ts`). Types and `import()` are no edge; tests, islands, `*.island.states.ts`, `server.ts`, `prerender.ts`, `exercise.ts` and `apps/*/test/` are outside the scan, and a kit there counts at each scanned module that imports it. Refused since 32.0.0 | a shared test helper under `app/` (`board.fixture.ts`) loading every command and the test harness into each role, until an image without `@ultimat3/testing` boots none |

**Four rules this page claimed and no checker implements**, `As of 2026-10`: `component-holds-logic`,
`cross-feature-repo`, `site-emits-js`, `raw-img`. Three it once listed here ship as guards in every
scaffolded app instead — `raw-hex` as `raw-colour`, `hardcoded-string` as `untranslated-string`,
`date-no-tz` as `unzoned-date` (`packages/cli/src/templates/scaffold-guards.ts`). Nor do
the framework-side `tier-cycle`, `barrel-star`, `deep-import`, `no-any` or `node-api` rule ids exist
as rules — `no-any` is Biome's `noExplicitAny`, and the rest are conventions in
[`00-conventions.md`](./00-conventions.md) that no build error enforces. Per axiom 3 an unenforced
convention does not exist; each is a check somebody has to write before this table can claim it.
The two that *are* separately mechanised have their own steps, not boundary rules: JS bytes are
`X_BUDGET_EXCEEDED` on the `budgets` step, and a surface crossing inside `@ultimat3/render` is
`X_SURFACE_BOUNDARY`.

## How it runs

```
  1. read         every .ts/.tsx under the scanned root
  2. parse        Bun.Transpiler().scanImports — no full typecheck needed
  3. resolve      specifier → owning package (framework) or surface (app)
  4. evaluate     each rule over the edges; type-only edges skip value-only rules
  5. report       one Finding per violation, with the chain and a fix command
```

| Property | Detail |
|---|---|
| Runs in | the `boundaries` step of the gate — `bun run verify` in this repo, `x verify` in an app. **Not** in `x dev`: nothing in `cmd-dev.ts` runs a boundary check, so a violation is found at the gate, not as you type |
| Cost | import scan only, no type resolution |
| Transitive | app rules, yes — `appImportGraph` walks module → module edges. The framework tier rule is per-specifier, which is enough: a package's own imports are what the tier table constrains |
| Type-aware | the app's runtime rules read `scanRuntimeImports`, so an `import type` edge is exempt from `app-imports-api-at-runtime`. The **tier** rule reads `allImportsOf` and applies to type-only imports too — a type edge is still a build-order edge |
| Output | human + `--json`, identical content |

```
X_BOUNDARY_SITE_TO_APP: site/ imported app/
  cause: site/pricing/page.tsx → shared/ui/button.tsx → app/charts/sparkline.tsx → chart.js
  fix:   x fix boundary site/pricing/page.tsx   (or move sparkline out of shared/ui)
```

`x fix boundary <file>` is **analysis and a plan only — it never rewrites a file, and there is no
`--write` flag.** It prints the minimal cut (which edge to delete) and, for the `shared/` fattening
case, the split: the `git mv` plus every import specifier the move invalidates, each named with its
file. `--json` carries the same plan structured, so an agent applies it without re-parsing the
sentence.

## Why the chain matters

A direct-import checker passes the pricing-page case. The import that costs you is three hops from the file anyone reviewed, added by someone who was correct in their own file. Printing the chain converts "bundle too big" into a one-line instruction.

Same reasoning for budgets: a failure names the *transitive import that added the bytes*, never just the total ([`09-rendering-internals.md`](./09-rendering-internals.md)).

## Adding a framework package

| # | Step | Command / file |
|---|---|---|
| 1 | Pick the tier from what it must import — **not** from what it feels like | [`01-package-map.md`](./01-package-map.md) |
| 2 | Write the one-line responsibility. If it needs "and", stop and split | `packages/<name>/README.md` |
| 3 | Scaffold | `bun run scripts/new-package.ts <name> --tier <n>` |
| 4 | Declare deps explicitly in `package.json`, pinned at the lockstep version | `packages/<name>/package.json` |
| 5 | If it needs a same-tier sibling: move the shared **type** down to `core`, and wire the concrete value where both are already visible — or declare the edge, with its reason | `packages/core/src/` · [`scripts/lib/tiers.ts`](../../scripts/lib/tiers.ts) |
| 6 | Add its tier row to **all three** copies — the executable one and the two prose ones `tier-table-drift.test.ts` pins. If it sits above the floor its imports allow, write its `FLOOR_ABOVE` row in the same edit or `bun run boundaries` refuses it | [`scripts/lib/tiers.ts`](../../scripts/lib/tiers.ts) + root `CLAUDE.md` + [`01-package-map.md`](./01-package-map.md) |
| 7 | Add its `X_*` codes, and a row per code in the error reference (`bun run new-error-code` writes both) | `packages/<name>/src/errors.ts` + `wiki/Error-Codes-<name>.md`, indexed by [`wiki/Error-Codes.md`](../../wiki/Error-Codes.md) |
| 8 | Add it to the root `tsconfig.json` `references` — `tsc -b` builds referenced projects and nothing else | root `tsconfig.json` (`X_PACKAGE_UNREFERENCED`) |
| 9 | Prove the graph still holds | `bun run boundaries` then `bun run verify` |

Rules that keep the graph healthy:

- A new package at tier 0 or 1 needs justification in its README — low tiers are load-bearing for everything above.
- Never raise a package's tier to fix an import. Invert the dependency instead — and a tier raised past the floor now needs its `FLOOR_ABOVE` sentence, which has to say what moving the package back down would **legalise**.
- A sibling pinned at a version that is not the lockstep one is `X_RELEASE_VERSION_SKEW` on the `package-shape` step. An **undeclared** cross-workspace import in shipped source is caught on the same step: `checkWorkspaceDependencies` (`packages/cli/src/workspace-graph.ts`) reports `X_WORKSPACE_DEP_UNDECLARED` — every dependency field counts as the declaration. The remaining blind spot is tests, `As of 2026-10`: a test file's import is not judged, because tests are excluded from the published tarball and resolve through the root manifest's hoisted `devDependencies` — no `packages/*` here declares a `devDependencies` block of its own — so a test-only cross-workspace edge stays a convention.
- Cycles are not detected as cycles: the tier rule makes most of them unreachable, and `tsc -b` refuses the rest at build time with its own message rather than an `X_*` code.

## There is no escape hatch

No waiver comment, no `boundaries.allow` key, no global disable, no config flag. This page
documented both of the first two until 2026-08 and **neither has ever existed** — a grep of
`scripts/` and `packages/cli/src/` finds no reader for either, so an agent that wrote one got a
build error with no explanation. They are removed rather than built: a second way to make a rule
not apply is axiom 1 broken, and the framework already has one way.

**Widening the table is the only way to add an edge**, and it is a deliberate act:
`SIDEWAYS_ALLOW` in [`scripts/lib/tiers.ts`](../../scripts/lib/tiers.ts), with a doc-block row
saying why the edge is not a lower-tier extraction. `cli → testing` is the worked example — it was
already live as a relative specifier the checker could not see, and declaring it made the rule
enforce what shipping already assumed.

**Adding a rule of your own is `guards/`.** A file in an app's `guards/` directory
([`packages/cli/src/guards.ts`](../../packages/cli/src/guards.ts)) returns `Finding[]` and rides on
the `boundaries` step, so "green" keeps meaning what it meant. Discovered, never registered — no
`defineGuard`, no index, no manifest row. `x g guard <name>` writes one and its test. What it
returns is held to the error contract: an `X_SCREAMING_SNAKE` code, a non-empty cause and a `fix:`
that passes the same rule every shipped `fix:` passes, or `X_GUARD_FINDING_INVALID`.
