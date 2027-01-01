# @ultimat3/admin — boundary

Tier 5. May import tiers 0–4. The only framework importer is `cli` (declared sideways edge). It mounts `/_x` through `./dev` and imports the root barrel lazily only for a declared app admin (`runtime-admin.ts`).

Keep the dev dashboard (`src/dev/`) out of the production admin: no view imports it and the barrel never re-exports it. Leaves: `./adapter` (`GatewayAdapter`, type only), `./schema`, `./error-groups`, `./audit-retention`.

## Rules

- **One authz.** `AdminAuthz` (`authz.ts`) is the only decision path. `action-gate.ts`, `crud.ts` and `page-guard.tsx` call `decideAll`; views render what the gate returned. Never add a second check in a view or an MCP handler.
- **The subject carries the tenant and the loaded row.** `AdminActor.orgId` reaches `policyActor` and `AdminSubject.row` reaches `evaluate`; `adminDetail`/`adminUpdate`/`adminDestroy` load the row BEFORE the guard. `undefined` = not loaded (left off the subject), `null` = looked and found none (a row rule fails closed). `policy-bridge.test.ts`.
- **A decision sees the real actor** (kind, scopes, `onBehalfOf`, `facts`) via `coreActorOf`: screen, MCP, batch chunk (`actor-kind.test.ts`). **A chunk holds the NAMES of the facts, never a value** (`batch-facts.ts`): a rule or service that reads one is refused, at the request if read there. A lost audit entry fails the chunk. `actor-facts.test.ts`, `audit-draft.test.ts`.
- **The MCP caller is the ambient actor for the whole call, tenant included.** `mcp.ts` runs `callAdminTool` in `asActor`; `resolveToken` and `adminActorOf` carry `orgId` and `facts`. `mcp-context.test.ts`, `mcp-tenant.test.ts`.
- **`defineAdmin({ entities, db })` is a served admin; a host writes nothing.** Every route has a screen (`screens.ts`, a `Record<AdminView, …>`); `AdminRouteConfig.respond(request)` is the only way in: GET or a posted form in, `{ status, body }` or a 303 out. `repo-entity.ts` is the ONE handle → `AdminRepo` adapter: no predicate of its own (tenancy, soft delete, sealing, invariants are the handle's), never a spread row. Neither a table in `db` nor a `repo:`: `X_ADMIN_REPO_UNBOUND` at `defineAdmin`. `mounted-screens.test.ts`, `admin-bind.test.ts`.
- **A screen's guard is composed, never written.** A resource screen asks `crud.ts` FIRST and renders its answer — only it holds the row a row rule reads. Every other screen (`pages:` entry, dashboard, jobs, audit, search) goes through `guardedScreen()` (`screen-frame.tsx`): `decideAll` over the route's permissions, a refusal audited (`auditRefusal`) and 403. `pages.ts` composes `[admin:read, …declared]`; `AdminPageProps.ctx` is required by the type; an empty permission list is `X_ADMIN_PAGE_UNGUARDED` at `defineAdmin`.
- **No screen ships a script; an app file that CLAIMED its route may** (`claimAdminRoute`: a `pages:` entry or the dashboard; `load` = `screenFor`, `frame: 'none'`). Only a config `claims.ts` issued for that path passes `claimable`, else `X_ROUTE_DUPLICATE`. Every admin route is `ssr` + `hydrate: 'never'`, so a control is a link or a native form ([which](../../docs/history/admin.md#moved-out-2026-11-03-plan-101-wave-3-the-claudemd-ceiling)).
- **A list's state is its URL, and a parameter the resource does not derive is REFUSED.** `list-request.ts` is the one parser and builder — `?cursor=`, `?sort=<field>:<asc|desc>`, `?scope=<name>` (`*` = none, not even the default; undeclarable), `?f.<field>[.<op>]=<value>` (repeat for `in`; empty = absent). `list-filters.ts`: operators per filter shape and the ONE validator (`checkedFilter`) the URL and the MCP list tool's `where` both pass. Unknown field, operator, sort, scope or parameter, or a value not of the column's type: `X_ADMIN_FILTER_INVALID`, a 400 naming what the list answers — never the unfiltered list.
- **The audit trail's state is its URL, and a parameter it does not read is REFUSED.** `audit-request.ts` is the one parser and builder (`?entity= ?actor= ?outcome= ?since= ?until= ?changes=1 ?before=`); `orgId` is the actor's, so `?org=` is a 400. The screen re-checks each entry (`auditEntryMatches`): a custom log ignoring a field narrows a page, never widens it. Store parity: `audit-query-fixture.ts`.
- **One composition of predicates** (`list-scope.ts`): row scope (`rows`), then scope, then filters. Every resource read builds its `where` there; every ONE-row read is `findRow`, never `repo.find` (screen, `crud.ts`, `mcp.ts`), so a row outside `rows(actor)` is "not found" on every surface, MCP included (`row-scope.test.ts`). App-declared predicates (`scopes`, `rows`) pass `declaredFilters`: any column, never a sealed one.
- **A widget never reads a row.** What a page shows of referenced resources is read ONCE per target by `relations.ts` (`relationDataFor`: one statement, two for a picked target over `LOOKUP_SELECT_MAX`) and handed down as `WidgetContext.labelFor` / `optionsFor` / `lookupHref`. A target the actor may not list: an id, no name. `list-relations.test.ts` counts statements at the driver.
- **A sealed column is never a filter, a scope or row-scope predicate, a label, a lookup key or a computed column's input** — `.sealed({ lookup: true })` included: a filter value rides a URL, and a URL is logged. `computedRow` drops sealed names from the row a column's `value` is handed.
- **The tenant column is the handle's, never an input** (`crud-input.ts`): not a form field, a list column or a filter; a create is stamped with the ACTOR's tenant and a patch never carries the column.
- **Computed columns are a closed renderer set** (`renderers.tsx`: `badge`, `relative-time`, `money`, `truncate`, `link`, `json`) or a component; `AdminComputedColumn` is typed over `AdminRow` so a resource stays covariant in `Row`.
- **A page seeks on the PAIR `(sort, id)`** (`keyset-seek.ts`): the rest of the boundary's class by id, then past it, then the NULLs (last ascending, first descending), so any number of ties and a nullable sort column are positions; the cursor carries `null`, never `''`. An instant's class is its MILLISECOND — a row's `Date` drops Postgres' microseconds — read whole by id. `repo-entity-keyset(.contract).test.ts` walks to the end and back.
- **A read by a mistyped id is a row that does not exist** — `repo-entity.ts`'s `find` answers `null` (the admin's 404); a write keeps the throw. `'7'` is typed (`typedBy`) for an integer key. An instant the handle compares is a `Date`, never ISO text.
- Every admin document is `noindex, nofollow` (`route-config.ts`).
- **A sealed column is written, never read.** `adminColumnsOf` skips `$meta.sealed`, so no field any screen reads by name exists for it; `resource.secretFields` is touched only by the form (a password input, never a `value`) and `crud.ts` (`splitSecrets`: empty = unchanged). `sealed-egress.test.ts`.
- **The mount registry is on the global symbol registry** (`mounts.ts`), so the CLI asks it without importing this package.
- **One `AdminAction.name`, one handler** — the MCP tool name, the default label key and `callAdminTool`'s lookup. A duplicate is `X_ADMIN_ACTION_DUPLICATE` at `defineAdmin`.
- **A `/_x` source reads a registry through its DESCRIPTOR TYPE, never an untyped bag**; `dev/published-keys.test.ts` walks what registries EMIT. A route fact carries `mount` (`{ by, permissions }` or `null`).
- **A fact `/_x` cannot know is absent or `null` — never a value that happens to be constant.** `JobDescriptor.idempotent` is published *because* `job()` refuses a definition without a key. `DbPanelData.drift` is `null` when nothing wired the check: `[]` claims a match nobody verified.
- **The routes are in the framework's ONE route list, as mounted routes** — `registerMountedRoutes` at `defineAdmin` (`route-config.ts`), so `describePages()` (`x routes`, `/_x`, `sw.js`, the manifest) lists each with `mount: { by: 'defineAdmin', permissions }` and `routeEntries()` holds none. `AdminApp.describe()` (`describe.ts`) is what the manifest's `admin` section records: filters, sorts, scopes, `rowScoped`, routes.
- **Stylesheets are claimed for `app/`** (`stylesheet-scope.ts`).
- **Importing this package declares NO permission.** `defineAdmin()`'s `declareAdminPermissions` registers `ADMIN_PERMISSIONS` plus what the mount derives (`policy-bridge.test.ts`).
- **One bridge per foreign package.** `policy-bridge.ts` → `evaluate`/`definePermissions`; `route-config.ts` → `defineRoute`/`registerMountedRoutes` (+ `claim-route.ts`, `refusal.ts`: `@ultimat3/http`); `mcp.ts` → `defineAppMcp`; `dev/data.ts` → introspection, dynamically. A test calls `defineAdmin()` in `beforeAll`, never at module scope.
- **One entity surface** (`registry.ts`) — the admin reads what `entity()` actually exposes: `$name`, `$primaryKey`, `$columns[c].$meta`, `$schema`, `$describe()`. A structural subset; `RegisteredEntity` is the `tsc`-checked proof.
- **One flattener.** `entity-columns.ts` is the only file that reads `$meta` or calls `$describe()`; everything downstream takes `AdminColumnFacts`. Money stays one property (the admin renders rows, not tables), a FK target comes back resolved from `$describe()`, and only a **generated** default (`uuid`, `now`) is read-only — `.default('free')` is a starting value.
- A deliberate query loop is `expectedQueryLoop()`, with a `reason`.
- **Search: vector, then `contains`** (`search-resource.ts`): `AdminRepo.search` iff `$search`; only `X_SEARCH_IN_MEMORY` falls back.
- **The timeline panel renders the detector's verdicts** (`DevSources.statementLoops()`), never a second count; none wired is `null`, never `[]`.
- **This catalog is the framework's one opt-OUT MCP surface, deliberately**: `mcp-tools.ts` skips `isMcpExposed`: every tool is gated on an admin permission already. `mcp: { expose: false }` withdraws one. Never a second exception.
- **A dev panel catches only the error that means "not wired".** `DevSourceUnavailableError` and nothing wider — in `panel-live`, `panel-db`, `panel-timeline` and `panel-cache` alike (`dev/panel-degrade.test.ts`). Everything else reaches `panelPayload`.
- **What an entity does not declare, the admin does not invent.** `sensitive`, a fixed `currency` and `labelField` come from `AdminResourceOptions` or are absent; a reference widget links through `WidgetContext.hrefFor` or renders plain text.
- **`decideAll([])` DENIES** (`admin.policy.none-declared`): an empty gate is a refusal for everyone, never a grant.
- **Two resources may not claim one `path:`** — `X_ADMIN_PAGE_PATH_INVALID` (`subject: 'resource'`) at `defineAdmin`, every generated path included.
- **The audit diff is TOTAL over every value a row holds** — compared with core's `canonicalJson`, never `JSON.stringify` (a `money()` bigint throws there).
- **A write and its entry commit together** (`atomicallyAudited`, `crud-outcome.ts`): a CRUD write, an action's handler, `matching` and a queued batch's enqueues each run inside `audit.atomic` with their `allowed` entry, so an unwritable entry rolls the work back; ONE `failed` entry is appended after, outside, and the error re-thrown UNCHANGED. A schema refusal and a missing row are `failed` too. `audit-atomic(.contract).test.ts`.
- **An edit is optimistic** (`row-version.ts`): the form posts `_version` = `rowVersion(row)` (keyed), `adminUpdate(…, { version })` answers `stale` (409, `admin.error.row-changed`, the form re-drawn over the current row) when the row moved on, or the post has no version. A create or update is decided again on the validated values as `subject.input` (update: beside `row`).
- **One text per control** (`control-text.ts`): what a widget draws, a post carries and the decode reads. An edit leaves out a control posted back as drawn (`_drawn`, a keyed fingerprint per field). Money (`money-text.ts`): decimals where the posted `<field>.scale` is a locale, else minor units. `form-untouched.test.ts`, `money-form.test.ts`.
- **One projection** (`row-projection.ts`): every value that leaves goes through it (MCP, an action's answer, label, cursor, issue, diff). `sensitive` is `[redacted]`; `hidden`, sealed or undeclared is absent. `row-egress.test.ts`.
- **The audit trail is the actor's tenant's**: `/admin/audit` and the history card pass `orgId` to `entries()` when the actor has one (`audit-tenancy.test.ts`).
- **A table read by a runtime key is `Object.hasOwn` / a `Map`, never a bare index** — `impliedBy`, the `/_x` counters, `list-filters.ts`' operator table, `renderers.tsx` (`bun run proto-index`).
- **The `/_x` SQL runs in `readOnlyQuery`** (`dev/sql-runner.ts`, `readOnlySql(client)`, a host's `runSql`): read-only txn, timeout, `DEV_SQL_MAX_ROWS`, SELECT-only role.
- **One read-only SQL guard, `@ultimat3/mcp`'s**: `panel-db.ts` runs the string `assertReadOnlyQuery` RETURNS, never the textarea's.
- **Every admin operation is audited, reads included**, not `/admin`'s counts (a count reads no row). `ListResult` carries its `AuditEntry` on both branches (`entityId: null`); `AdminSearchResult.audit` one entry per resource decided, and a skipped resource (no text field, no repo, a repo that threw) is in `skipped`, never a 500.
- **A write's RESULT satisfies the actor's row scope** (`row-scope-write.ts`): a create, and an update over the fields it touches, outside `rows(actor)` is refused before the repo — `admin.error.row-out-of-scope`, audited as a denial. The one predicate evaluator in this package; an ordering over text is refused, never guessed. `row-scope-write.test.ts`.
- **An action's `when(row)` is asked by the button AND by the call** (`actionApplies`, `action-gate.ts`; a `null` row — one the actor cannot see — is refused, `when` or none): a row it excludes is `X_ADMIN_ACTION_NOT_APPLICABLE` (409 on a screen, the code over MCP), audited `admin.error.action-not-applicable`. The row it reads carries no sealed column. Every action on one row runs through `invokeRowAction` (`findRow` first).
- **An action with an `input` schema is a form, never a bare post**: its button links to `<row>?action=<name>`, the form posts `input.<field>` (`action-input.ts`, through `tryIntrospect`), the gate validates against the schema and a refusal is a 422 with issues on their fields. No schema: a confirm only.
- **A write that THROWS a refusal is answered on its own form** (`refusal.ts`, `attempted`): a 4xx or a public cause, in `toProblem`'s words, over what was typed, no secret. A fault, a 401 and a 499 stay thrown. `AdminRouteResponse.refusal` is the host's: recorded, and thrown to a program. `landing` is asked after the commit, so a bad one is reported, never an error page. `screen-refusal.test.ts`.
- **A batch is the button's gate once per row** (`batch.ts`): policy, `when`, handler, its entry, a refusal's own words. Checked ids or "all matching" (`listWhere`, keyset by id, `MAX_BATCH_ROWS`). `batch: { threshold }` queues `admin.batch` jobs under a derived `batchIdOf`, run AS the operator. Zero JS (`batch-bar.tsx`). ONE MCP tool per action — a batch action's tool takes `ids`.
- **Sections and form groups never hide a field** (`resource-layout.ts`): undeclared fields fall into a default group drawn last; a name that is not a drawn field, or claimed twice, is refused at `defineAdmin`. `on: 'create' | 'update'` is enforced on the write too (`onlyFor`, `crud-input.ts`).
- **A related list IS the related resource's list** (`related.ts`): a `hasMany` of the entity, read through `adminList` (its gate, its `rows`), filtered to this row; a resource the actor may not list is left out. One label read per target.
- **The log stores entries, sinks copy them.** `entries()` is keyset (`before`); `changes: true` hides allowed reads. `atomic(run)` commits a write and its entry together; `savesAsItGoes` has `started` first, or does not run, then its end, each alone (`auditedFor`). A lost end is counted, never thrown (`appendEnd`). Allowed reads only with `reads: true`.
- **The jobs dashboard is every admin's, built from these pieces only** (`jobs/`): resources `x_jobs`, `x_job_queues`, `x_job_tasks`, `x_job_workers` with `repo:`s over `JobIntrospection`, scopes, a row scope and `job-actions.ts`, plus ONE screen (`overview.tsx`). `job:read` lists, `job:manage` acts; an `orgId` actor sees its org's jobs and none of the fleet. `jobs/boundary.test.ts`.
- **A job-store predicate the store cannot answer is refused by name** (`job-where.ts`, `X_ADMIN_FILTER_INVALID`): one order (`createdAt desc`), equality on state/queue/name/tenant, an id PREFIX for the id box. `listScreen` answers a repo's refusal 400, as the URL's. "All matching" over jobs is `AdminAction.matching` onto the store's bulk verbs, never a walk.
- **A resource's permissions are named after its `permission` noun** (`resource.permission`, default the entity name) — every `permissionsForOperation` site reads it, never `resource.name`.
- **An action's admin gate is ONE function** (`adminPermissionForAction`, `action-gate.ts`): `destructive` → `admin:destroy`; `matching` → `admin:write`, `readonly` beside it or not — it changes every row the list matches; `readonly` → `admin:read`; else `admin:write`. The same value is its MCP tool's `scope`.
- **Every admin MCP tool carries ONE scope** — `admin:read`, `admin:write` or `admin:destroy`, by what it does (`mcp-tools.ts`); `adminToolScopes` hands that cut to `defineAppMcp({ scopes })`. **Unstated = full strength** (the actor's); **`[]` = granted nothing**, every tool refused `X_MCP_SCOPE_DENIED`; a non-admin scope is dropped. The scope gate runs first; the actor's policy still decides. `mcp-scopes.test.ts`.
- **The `/admin` home counts only what opted in** — `count: true` on the resource (`screen-home-counts.ts`): one `count()` over `rowWhere(actor)` per visit, so it is never a default. Only resources the actor may list; no `count()`, or one that throws: no tile, never a zero.
- **`matching` is "all matching" as ONE call** (`batch-matching.ts`): the list's `where`, gated by the batch's grant, confirmed as `<entity>:all matching`, audited once. A checked selection never reaches it.
- **An action's input field is labelled `admin.input.<action>.<field>`**, never under `admin.action.<action>`: that is a leaf.
- **`./schema` (`audit-schema.ts` + `error-groups-schema.ts`) is the DDL leaf**, exempt in `serve-graph.test.ts`. **`./error-groups`**: sink + stores, no screen, off the barrel.
- **`./audit-retention` is lazy and opt-in.** Only its target deletes `x_admin_audit` rows on the boot database. The retention index is built before enabling that target, never on a plain schema upgrade. `actor_class` is nullable and derived from the original actor kind. No backfill or sink changes.
- Money via `assertMoney`, timestamps via `assertZone`, pagination via `pagination.ts`. No `offset`, ever.
- **One cursor codec.** `pagination.ts` is the only file calling core's `encodeCursor`/`decodeCursor`; it wraps them as `encodeAdminCursor`/`decodeAdminCursor`, scoped `admin:<resource>`. An invalid cursor is page one here, not an error page — but the signature is checked first, so a forged one cannot seek.
- Labels are i18n keys derived in `resource.ts` (`admin.<entity>.field.<name>`); only `.tsx` calls `t()`. An action's is `actionLabelKey` (`action-label.ts`), never respelled. `AdminApp.catalogKeys()` (`catalog-keys.ts`) is every derived key — the CLI's `i18n` step audits exactly that list. MCP tool descriptions are literal English (protocol payload).
- Colours only via `ThemeTokenRef` (`--x-*`). Raw hex does not typecheck.
- **The walker is `@ultimat3/core/render-nodes`**: `nodesOf(…, { components: 'keep' })` reads the props a view handed a ui component; `'stop'` keeps ui's internals out. `inert-jsx-fixture.ts` keeps only `h`, `renderHtml`, `renderComponent`; `inert-jsx.test.ts` holds them.
- **A `/_x` panel orders by CODE UNIT, never `localeCompare`**; **the locale picker reads `registeredLocales()`**, never a bundled list.
- Views are functions of props.
- **No test reaches a `.tsx` statically**: `await import('@ultimat3/render/server')`, then `await import('./routes')`.

## Layout

| File | Owns |
|---|---|
| `admin.ts` / `mounts.ts` / `actor.ts` | `defineAdmin` → resources, repos, nav, route table, audit, authz / the registry a host mounts from / the default actor |
| `pages.ts` / `page-guard.tsx` | a `pages:` entry → route + nav item (pure) / the refusal a screen renders and audits |
| `route-config.ts` / `routes.ts` / `screens.ts` | the render bridge: `defineRoute`, `registerMountedRoutes` / route → screen, `adminRouteMatch` / view → screen |
| `claim-route.ts` / `claims.ts` | an app file serving a route in the catch-all's place / the configs issued, by identity |
| `screen-frame.tsx` / `screen-resource.tsx` / `screen-lookup.tsx` / `screen-home.tsx` / `screen-system.tsx` | request/response shape, shell, `guardedScreen` (a body's refused URL is a 400), `widgetContextOf` / list·detail·create·edit and their writes / the picker / dashboard / audit·search |
| `list-request.ts` / `list-filters.ts` / `list-scope.ts` | URL ⇄ list request / operators per shape + the validator / row scope → scope → filters, `findRow`, `scopeCounts` |
| `list.tsx` / `list-filter-bar.tsx` / `list-scope-tabs.tsx` / `renderers.tsx` | the list view / one GET form / tabs as links / computed cells |
| `resource-list.ts` / `relations.ts` / `describe.ts` | `scopes`·`rows`·`columns` normalised / labels + lookup, one read per target / the admin as manifest data |
| `repo-entity.ts` / `keyset-seek.ts` / `row-version.ts` | typed handle → `AdminRepo` / the `(sort, id)` seek / an edit's version |
| `control-text.ts` / `money-text.ts` / `form-decode.ts` / `row-projection.ts` | one control's text / an amount's / posted form → typed input / what of a row may leave |
| `registry.ts` / `entity-columns.ts` | the entity surface the admin reads / one entity → column facts |
| `resource.ts` / `fields.ts` / `widget-value.ts` | derivation, widget table, value guards |
| `crud.ts` / `crud-input.ts` / `crud-outcome.ts` / `action-gate.ts` / `row-scope-write.ts` | policy → confirmation → validation → repo → audit / secrets, tenant, sides, diff / the entry of a write that did not happen / a write's result vs `rows` |
| `action-row.ts` / `action-input.ts` / `action-form.tsx` / `screen-action.tsx` | one action on one row / input schema ⇄ form fields / the action's form / row-action and batch writes |
| `refusal.ts` / `action-landing.ts` | a thrown refusal as a screen answers it / where an action lands |
| `batch.ts` / `batch-queue.ts` / `batch-bar.tsx` / `batch-job.ts` / `batch-facts.ts` | a batch through the gate / its queued half / the bar and row checkboxes / the `admin.batch` job / who queued it |
| `resource-fields.ts` / `resource-layout.ts` / `related.ts` / `list-columns.tsx` | one column → one field / sections and form groups / related lists / a resource's table columns |
| `audit.ts` / `audit-seam.ts` / `audit-pg.ts` / `json-text.ts` / `audit-request.ts` | log interface and memory store / draft fields and lost entries / Postgres store / readable JSON / audit URL and cursor |
| `mcp-tools.ts` / `mcp-scopes.ts` / `mcp.ts` / `mcp-dispatch.ts` | tool derivation, each tool's scope (pure) / scope → tools for `defineAppMcp`, a token's scopes / transport / one call |
| `test-ctx.ts` | `adminTestCtx({ actor?, granted? })` — the `CrudCtx` a test hands a page or a CRUD call; `staticAuthz` over a grant list, its own audit log |
| `jobs/` | the jobs dashboard: entities, repos, the where translation, actions, labels, resources, the overview and its `/_x` tab |
| `batch-matching.ts` / `audit-schema.ts` | a set-based "all matching" / the audit table's DDL, a leaf |
| `dev/server.ts` + `dev/panel-*.ts` | `/_x` mount guard and one panel per file |
| `error-groups*.ts` / `errors-*.tsx` | `./error-groups`: sink + stores, every role / `/admin/errors` (`errorGroupsPages`) |
| `screen-home-kpis.tsx` / `-access.tsx` | home figure tiles / per-resource access matrix |
| `ai-panes.ts` / `localized-app.ts` / `resource-operations.ts` / `row-path.ts` | opt-in scoped AI panes / links under the served base path + locale / reads only on a view or `readOnly` entity / a row's encoded path |

Why: [history](../../docs/history/admin.md).

## Commands

From the repo root (the seal-key preload is the root's):

```bash
bun test ./packages/admin/
bunx tsc --noEmit -p packages/admin/tsconfig.json
```
