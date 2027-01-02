# Admin dashboard

One declaration serves it. `defineAdmin({ entities, db })` is a list, a detail and a form for every entity at `/admin/<entity>` — the app writes no page, no screen glue and no repo adapter. `As of 2026-10`.

```ts
// apps/admin/app/admin/admin.ts — the whole dashboard
import { db } from '@app/db';
import { adminEntitiesOf, defineAdmin } from '@ultimat3/admin';

export const admin = defineAdmin({ entities: adminEntitiesOf(db), db });
```

| Input | Default | Override |
|---|---|---|
| `entities` | required — `adminEntitiesOf(db)` is "every entity the handle serves" | name them: `entities: [posts, users]` |
| `db` | the app's `database()` handle; each resource reads through its own table — tenancy, soft delete and sealing are the handle's | `resources: { <entity>: { repo } }` for one resource. Neither is `X_ADMIN_REPO_UNBOUND` at declaration |
| `auth.actor` | the actor the HTTP pipeline resolved for the request | `auth: { actor: (request) => … }`. Answer `null` for somebody who is no operator, a customer say: to them the admin does not exist |
| `auth.authz` | `roleAuthz()` — the role map decides each permission by name, so the admin is closed until a role grants `admin:read` and `<entity>:read` | `policyAuthz({ policies })` for row- or tenant-reading rules; `singlePolicyAuthz(policy)` when one grant runs the whole admin |
| `resources.<entity>` | derived: list columns, filters, sorts, label | `listFields`, `labelField`, `columns`, `scopes`, `count` (a tile on `/admin` — [below](#the-home)), `rows`, `fields.<name>.sensitive`, `permission` (the noun `<noun>:read\|write\|delete` is named after; default the entity's name) |
| `basePath` | `/admin` | `basePath: '/back-office'` |

`x dev` and the container mount every admin the app declared: one catch-all under its base path, `GET` and `POST`. `x new` scaffolds the declaration; `x g entity` adds an entity to the handle and it is a screen on the next boot.

| URL | Screen | Write it accepts |
|---|---|---|
| `/admin` | the home: a count tile per resource that opted in ([below](#the-home)), then each resource the actor may open, with the permission pair behind every operation | `POST` an app-wide action |
| `/admin/<entity>` | list — scope tabs, a filter bar, the batch bar, sort headers and a keyset pager, all links and native forms (`?scope=`, `?f.<field>=`, `?sort=<field>:<dir>`, `?cursor=`) | `POST _operation=batch` (`name`, `selection=checked\|all`, `ids`) |
| `/admin/<entity>/lookup?term=` | the picker every filter and input referencing the entity searches: `contains` on its label, keyset-paged | — |
| `/admin/<entity>/new` | create form | `POST` → 303 to the row, or 422 with the issues |
| `/admin/<entity>/<id>` | detail: sections, related lists, row actions, history (`?history=` pages older) | `POST _operation=action` (`input.<field>`) · `_operation=delete` (needs `confirmation`) |
| `/admin/<entity>/<id>?action=<name>` | an action's own form, when it declares an `input` schema | posts at the row |
| `/admin/<entity>/<id>/edit` | edit form | `POST` → 303 to the row, or 422 |
| `/admin/search?term=` · `/admin/audit` | built-in screens — search is case-insensitive, at most three text fields per resource, four resources read at a time | — |
| `/admin/jobs` · `/admin/jobs/runs` · `/queues` · `/tasks` · `/workers` | the jobs dashboard every admin carries — [below](#the-jobs-dashboard) | row actions and the batch bar, as any resource |
| `/admin/<page path>` | a `pages:` entry | — |

A refusal by policy is a 403 document naming the permission, and an audit entry. A refusal the app **throws** from an action, or from a generated create, edit or delete, is answered where the form was (`As of 2027-01`): in the admin's frame, under the error's own status, with its code, cause and `callerFix` over what was typed. A delete has no form to draw again: its refusal has a link back to the row. That is a 4xx, or a 5xx whose cause is declared public; any other fault is the error page, and says nothing of itself. A program, a caller whose `accept` asks for no HTML, reads the problem document it always did. Either way the trail says `failed` once, beside the start of an action that [saves as it goes](#what-an-action-saves-and-when) and as far as the log can take it, and the host hears of it once: one log line and one call of `onError`. Anonymous is the pipeline's own 401 (or the app's sign-in redirect). A signed-in caller your `auth.actor` answers `null` for gets the ordinary 404 on every address, declared or not. Every admin document is `noindex, nofollow` and carries no `og:*` / `twitter:*` tag. A row action lands on its row, or where its `landing` says (303); a batch answers a page of counts (200).

## The home

**A resource is counted on `/admin` only when it declares `count: true`.** `As of 2026-10`. A tile is one full `AdminRepo.count()` over the actor's `rows` scope on **every** visit, so an operator reloading the front page over a big table was a load generator — the same reason a scope tab's `count` is opt-in.

```ts
resources: { posts: { count: true } },
```

| Resource | On the home |
|---|---|
| `count: true`, the actor may list it | a `StatTile` linked to the list, and a segment of the `DonutChart` |
| no `count` | no tile and no segment; still in the permission matrix |
| the actor may not list it | nothing — no tile, no segment, no matrix |
| its repo has no `count()`, or the store refuses it (`X_TENANCY_UNSCOPED` for an actor with no org) | no tile; the page never fails |

A count reads no row, so it is not audited. Upgrading from a release that counted every listable resource: add `count: true` to each resource whose tile you want back.

**`count: 'estimate'`** (`As of 2026-11`) reads the planner's figure (`AdminRepo.approximateCount()`, constant time) instead of a full count. It applies only when the resource declares no `rows` scope (the estimate is a whole-table figure) and the estimate is at least 10,000 rows (`ESTIMATE_COUNT_FLOOR`). The tile then reads `~1,200,000` (`admin.dashboard.records.approximate`). A small or never-analysed table, a row-scoped resource and a tenant-scoped or soft-deleting table the estimate refuses all show the exact `count()`.

## The list

`As of 2026-10`. Everything on a list page is derived from the entity or declared once on the resource.

| On the page | Source | Notes |
|---|---|---|
| Filter bar | one control per derived filter: text → `contains`, enum → a select of the entity's own values, boolean, number/date/timestamp → a from–to range, reference → a picker | derived for an enum, a boolean, a reference, and a column an index serves: a unique one, a key, or the one an `entity({ indexes })` entry opens with (after the tenant; not a partial index or an expression, `As of 2026-12`). The label field is always first — it is the list's search box. Money, JSON, sealed and tenant columns are never filters |
| Scope tabs | `scopes: { open: { where, default?, count? } }` | at most one `default`; a count is read only for a scope that sets `count: true` |
| Reference cells | the TARGET resource's `labelField`, linked to the row | one read per referenced resource per page, never one per row |
| Computed columns | `columns: { age: { value, render } }` | `render`: `badge`, `relative-time`, `money`, `truncate`, `link`, `json`, or a component |
| Row scope | `rows: (actor) => AdminFilter[]` | applied by the list, the search, the detail read, the lookup, the labels and the MCP tools — one declaration, no second copy of the resource for a second audience |

**Case.** `As of 2026-11`. What an operator types ignores case: the search box, a `contains` filter and a lookup each use the entity's `contains`, a bound `ilike` that a `gin_trgm_ops` index on the column serves. What the app declares does not: a `contains` in `rows` or in a scope's `where` stays exact and case-sensitive (`like`, `caseSensitive: true` on the filter), on the read and on the write. A row scope is authorization, so it never widens. `rows: () => [{ field: 'company', op: 'contains', value: 'Acme' }]` admits `Acme Ltd` and never `acme corp`, however the operator spells a search.

| URL parameter | Means |
|---|---|
| `?f.<field>=<value>` | the field's default operator (`contains` for text, `eq` otherwise) |
| `?f.<field>.<op>=<value>` | `eq` `neq` `contains` `gt` `gte` `lt` `lte` `in` (repeat the parameter) `is-null` (`true` / `false`) — the ones the field's shape answers |
| `?scope=<name>` | a declared scope; absent is the default; `*` is no scope at all — what a related card's link and a home tile open. The filter bar, the paging links and the way back from a batch keep it. A scope may not be declared as `*` |
| `?sort=<field>:<asc\|desc>` | a sortable field. A `money()` column sorts by currency, then minor (`As of 2026-11-19`): amounts compare only within a currency, so each currency is a group, and the id breaks ties; it answered 500 `X_INVARIANT_VIOLATED` before |
| `?cursor=<signed>` | keyset position on `(sort, id)`: any number of rows sharing a sort value, and NULLs (last ascending, first descending), are reached both ways |

An unknown field, operator, sort, scope or parameter — or a value that is not the column's type (a number is decimal digits: no blank, hex or exponent, and no fraction on a whole-number column; a date is one the calendar has) — is `X_ADMIN_FILTER_INVALID`: a 400 naming what the list answers, never the unfiltered list. The MCP list tool takes the same grammar (`scope`, `where: [{ field, op?, value }]`).

**A view lists read-only.** An entity declared `view: { sql }` ([Entities and migrations](Entities-And-Migrations#views)) offers `list`, `detail` and `search` and nothing else: no `new` or `edit` route, no create, edit or delete button, no `admin.<entity>.create`/`update`/`delete` MCP tool — for an actor holding every permission too, because its rows are Postgres' to derive. An `operations` override naming a write on one is `X_ADMIN_VIEW_WRITE` at `defineAdmin`, before any route exists. `As of 2026-11`.

Statements per list page: 1 for the rows (2 when the sort column is nullable, one more when a page ends inside one millisecond of an instant sort, and a page past its first adds the rest of the boundary's tie), 1 per counted scope, 1 per referenced resource per 200 ids (2 for one with more than 50 rows that a control picks from). A reference picker is a `<select>` up to 50 rows and the target's lookup screen above that — both work with scripting off.

## Detail, form, actions

`As of 2026-10`.

| Declared on the resource | Rule |
|---|---|
| `sections: [{ titleKey, fields }]` | titled groups on the detail; a field named in none falls into a default section drawn last — adding a column never hides it |
| `formGroups: [{ titleKey, fields }]` | the same for create and edit |
| `related: ['comments']` | a `hasMany` of the entity, drawn as the related resource's OWN list — its columns, its `rows`, its policy — filtered to this row. A resource the actor may not list is left out |
| `fields.<name>.hintKey` · `.on: 'create' \| 'update'` | the line under the control; a field that exists on one side only, enforced on the write too |

| Declared on an action | Rule |
|---|---|
| `input: t.object({ … })` | the button is a link to the action's form; a refusal is a 422 with each issue on its field. No schema: a confirm only. An input that is `.sensitive()`, or named like a credential, at any depth of it, is never drawn back (`As of 2027-01`): a string is a password box, and a JSON box comes back empty if it holds one, or if what was typed is no JSON |
| `landing: ({ id, output }) => '/orgs?org=' + encodeURIComponent(id ?? '')` | `As of 2027-01`. Where the browser goes when the action is done, and where its form's Cancel leads: an address of this admin, rooted at `basePath` as a page's `path` is. For an entity whose page is one of `pages:` and whose generated detail is refused. `id` is `null` for an app-wide action; `output` is the handler's answer, absent for Cancel. Absent: the row, or the home. A batch answers with its counts. An address outside the admin is reported and the row shown: the action has run |
| `savesAsItGoes: true` | `As of 2027-01`. What the handler saved stays saved when it throws, and the trail has its start and its end: [what an action saves, and when](#what-an-action-saves-and-when). Absent: the handler and its entry are one transaction |
| `when: (row) => boolean` | decides the button on the detail and each list row, and is asked again before the handler: `X_ADMIN_ACTION_NOT_APPLICABLE` (409) |
| `batch: true` | in the list's batch bar: checked rows, or every row the list's URL matches (200 per request, continued from where it stopped). Each row through the button's gate and on the audit log; answered `done` / `refused` / `failed` / `remaining`, and why for each row that was not done: a refusal in the handler's own words, to an agent as `rows[].error` (`As of 2027-01`). Only an "all matching" selection continues: a checked-rows batch past the bound answers `after: null` (screen and MCP) and the caller re-sends the remaining ids — `As of 2026-11-19`; its continuation used to widen to every row the list matched |
| `batch: { threshold, chunk? }` | past `threshold` rows, one `admin.batch` job per chunk, run by a worker as the operator; `queued` in the answer. The batch id is derived from actor, action, rows and input, so retrying a request whose enqueue failed part-way dedupes the chunks already queued. A chunk names the operator's `facts` and holds no value (`As of 33.4`): a rule, a `rows` scope, a handler or a service that reads one is refused (`X_ADMIN_DENIED`), in the request when one is read to admit the batch or as a service is built, else row by row on the worker. Such an action declares `batch: true`. The operator is plain data on the worker, their declared fields and no method: a `rows` scope that calls one of your actor's class fails, so write it over the fields |
| `matching: ({ where, input, ctx }) => { affected, remaining }` | "all matching" as ONE set-based call over the list's `where` (row scope, scope, filters) — a store's bounded bulk verb — decided and audited once; a destructive one types `<entity>:all matching`. Checked rows still run row by row |
| `readonly: true` | the action changes nothing (an export, a verification), so its admin-level gate is `admin:read`, not `admin:write`: a read-only staff role and an `admin:read` MCP token may run it. The action's own `permission` is still required beside it |
| `destructive: true` | gated on `admin:destroy`; one row types `<entity>:<id>`, a batch `<entity>:<n> rows` |

**The admin-level gate an action needs** — `adminPermissionForAction` (`packages/admin/src/action-gate.ts`), first match wins, so a contradiction fails closed:

| Declares | Gate |
|---|---|
| `destructive: true` | `admin:destroy`, whatever else it declares |
| `matching` | `admin:write`, **even with `readonly: true`** — it changes every row the list matches |
| `readonly: true` | `admin:read` |
| neither | `admin:write` |

Still one MCP tool per action — a batch action's takes `ids`. No script on any of it: the row checkboxes join the bar's form by their `form` attribute, and a confirmation is a server round trip. An action's input fields are labelled `admin.input.<action>.<field>` — beside its own `admin.action.<action>`, never under it, so both fit one JSON catalog. An action on a row the actor cannot see (gone, or outside its `rows`) is refused, `when` or none.

A create, or an update of the fields it touches, whose resulting row falls outside the actor's `rows(actor)` is refused before the repo is called — audited as a denial, reason `admin.error.row-out-of-scope`, on the screens and over MCP alike. Both are then decided again on the validated values they write, as the subject's `input` (an update: beside its `row`).

An edit form carries the row's version (`_version`); a row someone changed after the form was drawn is a 409 (`admin.error.row-changed`) with the form redrawn over the row as it is now — never overwritten. A control posted back as it was drawn is left out of the write (a `datetime-local` box holds minutes, a form post spells a line break CRLF): `null`, `''`, a multi-line text, an amount with a `scale` and an instant's seconds survive a save of another field, and an edit that changed nothing writes nothing. An optional boolean is a choice of three (unset, yes, no); a required select nobody answered stops the submit — `As of 2026-12`.

### What an action saves, and when

`As of 2027-01`. Without a word from you, a handler and its audit entry are one transaction
(`AuditLog.atomic`): what it wrote, as the actor it was called for, commits together with the entry,
and a throw undoes both. That is all it promises. Declare `savesAsItGoes: true` for a handler that
writes as another tenant, calls a service with transactions of its own, goes through a list of which
some may refuse, or refuses with something it has to keep, such as the request for a second person's
approval.

| Entry | When it is written |
|---|---|
| its start (`started: true`, outcome `allowed`) | before the handler begins, committed by itself. If it cannot be, the handler does not run |
| one for each thing changed | by your handler, in the transaction of that change, with `requestId: ctx.requestId`: `postgresAuditLog()`'s `append` joins a transaction open on its client, and outside one is committed when it resolves. `memoryAuditLog()` joins nothing. Without them, a list that was half done is a `failed` in the trail, and nothing says which half |
| its end, `allowed` or `failed` | after it, by itself. If it cannot be, that is logged (`admin.audit.end_lost`), counted (`admin_audit_ends_lost_total`), and the handler's answer stands |

By itself, unless you call the action inside a transaction of your own that the log joins: its start and its end are then that transaction's, and go when it is undone. `memoryAuditLog()` keeps them.

On the trail each entry links to the others of its request. A start with nothing after it says so:
the call is still running, or it stopped. `/admin/audit?unfinished=1` lists those.

With [row security](Policies-And-Authz#the-databases-own-guard--row-security-as-of-2026-11-06) on, a tenant's transaction has to be the
outermost one, its actor installed before it: inside the admin's, its inserts are refused by Postgres and
its updates match no row, which the log says once for each place, `X_DB_TENANT_CHANGED`. The
[README](https://github.com/developerz-ai/ultimate/blob/main/packages/admin/README.md) has such an
action whole.

## Sensitive and hidden columns

`As of 2026-12`. `resources: { <entity>: { fields: { <name>: { sensitive: true } } } }` says the column exists and never what it holds: `[redacted]`, a `null` included. `hidden: true` says nothing at all: the column is not there. Both are the admin's words, declared or absent; a value nobody may read back, the server included, is `.sealed()` on the entity.

| Way out | `sensitive` | `hidden` · sealed |
|---|---|---|
| A list | left out; `[redacted]` when `listFields` names it | absent, and refused in `listFields` |
| The detail page, the create and edit forms | absent | absent; a sealed column is a password box with no value, unless `hidden` too. On an edit an empty box keeps the stored value, and a nullable one has a box of its own that clears it, never ticked for the operator |
| MCP `list` · `read` · `create` · `update` | `[redacted]` | absent. The row is an allow-list, so a property no column declares is absent too |
| An action's answer over MCP | `[redacted]` in every row, at any depth, by the entity that row belongs to ([below](#rows-inside-an-actions-answer)) | absent from the same rows |
| A label: reference cell, picker, lookup, search hit | the row's id; a derived `labelField` never picks one | refused as `labelField` |
| Filter, sort, search box | none; `filterable`, `sortable` or `searchable: true` opts in | none |
| Full-text search over a vector built from one | the vector is not asked and the box falls back to `contains`; `searchable: true` lets it back in | the vector is not asked |
| `nextCursor` · `prevCursor` under a `defaultSort` by one | names the row, never the value. If that row is deleted, the next page is page one | the same |
| A stored value its schema now refuses | the column's name and a fixed message, never the schema's own text | the same |
| The audit diff, stored and drawn | `[redacted]`: that it changed, never to what | the same |

**The key is always kept.** It is the row's address, so `hidden` on the primary key column has no effect on what MCP answers.

| Not cut | Because |
|---|---|
| the row a `columns:` renderer or an action's `when` reads | app code; hiding a column to show one derived from it is a normal use. A sealed column is dropped there too |
| a value an action returns under its own name, in an object that is no row: `{ ssn }` | the handler's deliberate answer |
| part of ANOTHER entity's row inside an action's answer, with no `output` to name it | nothing says which entity it is of ([below](#rows-inside-an-actions-answer)) |
| the app's own tools under `adminMcp({ include: 'exposed' })` | projected as on `/mcp`, where these two words are not read |
| what a `pages:` component queries | its own read through the app's handle |

A `sensitive` field is in no form and no MCP argument list. It is still writable by a direct `adminUpdate`: unreadable is not read-only.

### Rows inside an action's answer

An action answers with whatever its handler returns, rows of several entities included. Each object is cut as a row of the first of these that names one:

| An object is a row of | When |
|---|---|
| the entity `output` names at that place | the action declares `output: t.object({ customer: customers.$schema })`. In a union, the arm whose every column the object carries |
| the entity whose columns it carries, all of them | always, `entity` or none on the action. Exactly those columns, else the largest entity among them, so `{ ...customer, url }` is still a customer |
| the action's own entity | the object holds its key and is not exactly another entity's row, so a row with columns left out is covered |

Two that fit are both applied, and the stricter answer stands: an object that may be the action's own row loses what that entity hides, even where another entity shows the name. `output` settles it.

**What you must do.** Declare `output` on an action that answers with PART of another entity's row (a `select()`, a rest spread, a hand-picked `{ id, ssn }`), or that has no `entity` and answers with part of any row. Without it those columns leave as the handler returned them. An action built from a framework `action()` passes that action's own: `output: action.output`. It is read for the entities it names and never validated against; an entity that is no resource of the admin has no `sensitive` or `hidden`, and loses its sealed columns only.

## The audit log

`As of 2026-10`. `defineAdmin({ audit })` takes one `AuditLog`; the default is `memoryAuditLog()`.

| Store | Keeps | Use |
|---|---|---|
| `memoryAuditLog()` | this process's entries, until a restart | tests, `x dev` |
| `postgresAuditLog()` | `x_admin_audit` — applied at boot with every framework table, from `@ultimat3/admin/schema`; one insert per audited write, inside the write's own transaction (`AuditLog.atomic`) — a CRUD write, an action's handler, a `matching` set and a queued batch's enqueues alike: an entry that cannot be written rolls the work back, and the log holds one `failed` entry | production: `audit: Bun.env['DATABASE_URL'] ? postgresAuditLog() : memoryAuditLog()` |
| your own `AuditLog` | anything with `append`, `entries(query)` (async), `atomic(run)` and `kind`. `entries` honours every `AuditQuery` field — `entity`, `entityId`, `actorId`, `orgId`, `outcome`, `requestId`, `unfinished`, `since` (inclusive), `until` (exclusive), `changes`, `before`; stores `started` and `startId` and sets `unfinished` on a start no `startId` names; calls `append`'s second argument with the entry once it is stored, before it hands on any copy; normalise bounds with `auditWindow`, test an entry with `auditEntryMatches`. `/admin/audit` re-checks each returned entry, so a log that ignores a field draws a short page, never a wider one. Not `before` and `limit`: a log that ignores the cursor answers the same page for ever | — |

| Rule | Detail |
|---|---|
| What is recorded | every write and every refusal. An allowed read (`list`, `detail`, `search`, a page) is stored by `postgresAuditLog({ reads: true })` only |
| Redaction | a `sensitive`, `hidden` or sealed value is only ever `[redacted]`, in the diff and on screen — [every way out](#sensitive-and-hidden-columns). `hidden` since 2026-12: an older entry may hold one in clear, masked on screen and not in the table |
| Where it shows | the detail page's history card — `audit.entries({ entity, entityId, changes: true })`, keyset by `?history=`; `/admin/audit` (`audit:read`) for the whole trail, 100 per page, older pages by keyset. Both read only the actor's tenant's entries (`orgId`) when the actor has an org |
| Searching the trail | `As of 2026-11`. `/admin/audit` is one native GET form: `?entity=` `?actor=` `?outcome=allowed\|denied\|failed` `?request=<id>` `?unfinished=1` `?since=` `?until=` (ISO-8601 with an offset or `Z`, `YYYY-MM-DD` as that day's first UTC instant, or the form's `YYYY-MM-DDTHH:mm`, read as the UTC its label says; `until` exclusive). A store (`AuditQuery`) takes only the first two: a zoneless time is refused `?changes=1` `?before=<at>~<id>`. The older link carries the filters. Any other parameter — `?org=` included, the tenant is the actor's — or an unreadable value is a 400, `X_ADMIN_FILTER_INVALID`, never the unfiltered trail. `auditPageHref(path, request)` builds a link to a filtered trail, `auditPageHref('/admin/audit', { requestId })` to one call. An entry links to its row when the resource is mounted and the actor may open it. No CSV: an `AdminCustomPage` with `exportRows()` composes one |
| A copy elsewhere | `memoryAuditLog({ sinks })` / `postgresAuditLog({ sinks })` — each `AuditSink` (`@ultimat3/core/adapter`'s, the one audit port since 31.0.0) gets a copy of every entry; a sink is write-only and never read back |

### Retention

As of 2026-12, `x_admin_audit` is kept indefinitely unless the app sets an
[admin retention window](Configuration#admin). To keep human history indefinitely while
expiring machine activity after 30 days, add `admin: { machineAuditRetentionMs: 2_592_000_000 }`
to `defineConfig` and leave both other windows unset.

| Actor | Retention class |
|---|---|
| User | Human |
| Agent (including API keys) or service | Machine |
| Anonymous, missing kind, or legacy row | Unclassified, only the shared window applies |

An impersonated call uses the original actor's kind, not the impersonated identity. The opt-in
retention target deletes only rows strictly older than the applicable window in `x_admin_audit`
on the boot database, through hourly `x.purge` or the fallback sweep when workers or schedulers
are absent. Enabling retention builds its class-and-age index; an upgrade without retention does not build it.
Under 8 MB, some 50,000 rows, the boot builds it in a moment. A larger trail's is built after the boot and beside its
writes (`create index concurrently`, `As of 2027-01`): nothing waits for it, no row is deleted until it is there, and a
build that was cut off is dropped and made again at the next boot. One server builds it. It waits for every transaction
that was open before it, a backup's too; a deploy meanwhile migrates all the same, unless it changes `x_admin_audit`
itself (a framework upgrade may), which has to wait for the build. The log says `admin audit retention index building`
and `built`. While a trail over 8 MB has no valid index, every hourly pass warns `admin audit retention deleted nothing`:
whether the index is being built or nobody is building it, and the `psql` command for either.
Behind a [transaction pooler](Deployment#through-a-connection-pooler) the boot does not build a large trail's index: it
logs `X_DB_POOLER_SESSION_REQUIRED` and goes on. One role that connects directly builds it, or you do by that command.
Custom logs writing to that same table are swept too. `x_audit`, other databases, memory logs,
custom stores that do not write to `x_admin_audit` on the boot database, and sink copies are untouched.

## Errors

`As of 2026-11`. `pages: errorGroupsPages({ store, navGroup? })` mounts `/admin/errors` — every error group an `errorGroupsSink` folded, newest-seen first, filterable by status — and `/admin/errors/:fingerprint`, one group's sample. Two `pages:` entries, not a new screen kind: the route table, the nav and the refusal audit are every custom page's.

```ts
import { defineAdmin, errorGroupsPages } from '@ultimat3/admin';
import { postgresErrorGroupsStore } from '@ultimat3/admin/error-groups';

const errorGroups = postgresErrorGroupsStore();

export const admin = defineAdmin({
  entities: [],
  pages: errorGroupsPages({ store: errorGroups, navGroup: 'admin.group.ops' }),
});
```

| Rule | Detail |
|---|---|
| Who | `admin:read` plus `errors:read` (`ERRORS_READ`). Grant it in the role map, or the `policy` step is `X_PERMISSION_UNGRANTED` |
| Whose errors | **every org's.** A group folds the same failure across the deployment and records no tenant, so `errors:read` shows the message, stack and request id of an error any org hit. It is a permission for the people who run the system: never put it in a role an org's own admin holds |
| The store | the one the app's sink writes (`@ultimat3/admin/error-groups`): `postgresErrorGroupsStore()` (`x_error_groups`, applied at boot), `memoryErrorGroupsStore()` in tests. Installing the sink → [Observability](Observability#error-groups) |
| A row | code, source, operation, the cause's first line, first and last seen, count, status (`open`, `resolved`, `ignored`; a resolved group that recurs re-opens). The detail shows the redacted sample: release, environment, request and trace ids, meta, stack |
| Labels | `admin.errors.*` keys in the app's catalogs: `title`, `detail.title`, `empty`, `missing`, `back`, `count`, `filter.status`, `status.<status>`, `field.<code\|count\|environment\|first\|last\|operation\|release\|request\|source\|status\|trace>` |

## The jobs dashboard

`As of 2026-10`. Every `defineAdmin()` serves it; the app declares nothing. It is built from the admin's own pieces — four resources over the queue's operator surface (`JobIntrospection`) with a `repo:`, scopes, a row scope and actions, plus one overview screen. Zero JavaScript, like every admin screen.

| URL | Shows | Actions (`job:manage`) |
|---|---|---|
| `/admin/jobs` | tiles: ready, running, delayed, suspended, dead, workers, oldest ready (one `stats()`); done vs failed over `?range=1h\|24h\|7d\|30d` from the settle counters; volume, failure rate and mean duration per job name — every name's counters in one grouped read (`countersMany`), so the screen costs 4 statements at any number of names. Re-read every 30 s by its route's `meta.refresh` (`<meta http-equiv="refresh">` in the head) | — |
| `/admin/jobs/runs` | one tab per state; the search box is an id prefix; filters by name, queue, state, tenant, created time | retry (dead rows), retry from a step, run now (waiting on its clock), cancel (live), remove |
| `/admin/jobs/runs/<id>` | input (redacted by `@ultimat3/jobs`), steps, error and stack, progress, tenant, trace, history | the row's own |
| `/admin/jobs/queues` | depth per state, paused, a link to the queue's jobs | pause, resume |
| `/admin/jobs/tasks` | schedule, IANA zone, last fire, next fire, paused | pause, resume, run now |
| `/admin/jobs/workers` | identity, host, queues, in flight, heartbeat | — |

| Rule | Detail |
|---|---|
| Read-only is a permission | `job:read` sees every screen and no control; `job:manage` (behind `admin:write`, or `admin:destroy` for remove) runs every action and is refused on the server when forged |
| "All matching" | retry, run now and remove over a state tab are ONE bulk call (`requeueMany`, `promoteMany`, `removeMany`, at most 1,000 rows, answering `{ affected, remaining }`). A tab the action is not for, no tab, or a narrowing by id or time is refused by name |
| Tenancy | an actor with an `orgId` sees that org's job rows only, and none of the fleet — queues, tasks, workers and the overview's figures are every tenant's. A platform operator is the actor without one. Override: `resources: { x_jobs: { rows } }` |
| No counts on the state tabs | `stats()` counts every tenant, so a count on a tab would show an org-scoped operator other orgs' numbers. The counts are the overview's tiles, which only a platform operator sees |
| Grants | the four resources share the permission noun `job` (`AdminResourceOptions.permission`), so `job:read` and `job:manage` are the whole vocabulary — never `x_jobs:read`. Both are declared by `defineAdmin()`; a role that should operate the queue is granted them in the role map |
| MCP | `admin.x_jobs.list`, `admin.x_jobs.read`, `admin.x_job_tasks.list`, `admin.action.job.retry`, `admin.action.job.queue.pause`, … — the resources' and actions' own tools |
| `/_x/jobs` | the same overview component over the dev process's queue |

## Screens and their source

The served admin, in every environment:

| Screen | Derived from | Shows |
|---|---|---|
| Entity list | the entity's columns, by type | keyset-paginated table; filters derived per column type ([The list](#the-list)) |
| Entity detail / edit | the entity's Standard Schema | a widget per column kind (`fields.ts`, the one type → widget table); input handed straight to the schema, so validation is the same one the write uses |
| Action form | `AdminAction.input` + its `permission` | a form per action, a 422 with each issue on its field, a 403 naming the permission |
| Jobs dashboard | the queue's operator surface (`JobIntrospection`) | the overview, runs, queues, tasks, workers — [above](#the-jobs-dashboard) |
| Audit | the `AuditLog` | every recorded entry, newest first — [above](#the-audit-log) |

The `/_x` dev dashboard (`devDashboard()`, `@ultimat3/admin/dev`) is a separate page that refuses to mount in production. Its tabs are `DEV_PANELS` in `packages/admin/src/dev/server.ts`; each has a `--json` twin at `/_x/<tab>?json=1`:

| Tab | Shows |
|---|---|
| `routes` | render mode, hydrate timing, offline strategy, budget, meta status. The admin's own routes are MOUNTED routes — `x routes` prints `defineAdmin() · admin:read + <table>:read` where a page names its file |
| `timeline` | one request as a flamegraph — SQL, cache hits, action calls, policy decisions — with the N+1 counted |
| `live` | every live subscriber, what it received, and the matcher's decision trace |
| `jobs` | the jobs overview component over the dev process's queue, its JSON payload (queues, runs, step traces, tasks) folded under it |
| `db` | the tables, read-only by default, and the schema diff against the migration history |
| `mail` | every caught message, rendered, grouped per locale |
| `cache` | the tag graph and the invalidation log |
| `policy` | rule-by-rule decision trace for the last request |
| `manifest` | the emitted `x.manifest.json` diffed against the committed one. Its `admin` section records each resource's filters, sorts, scopes, row scope, sections, related lists, actions and the audit store's `kind` |

## Authz

One authz seam for the whole admin: the rendered button, the HTTP call behind it, the MCP tool, the nav item, and the search result all ask the same interface.

| Property | Detail |
|---|---|
| Actor | the actor the HTTP pipeline resolved for the request — the app's own authenticator; `auth: { actor }` overrides |
| Decision | `roleAuthz()` by default — the role map decides each permission by name, and `admin:destroy` implies `admin:write` implies `admin:read`, as `staticAuthz` answers. `policyAuthz({ policies })` adapts the app's `policy` layer when a rule reads the row or the tenant: a mapped permission is decided by its policy, an unmapped one by the role map, so a grant in `defineRoles` is enough for the jobs and audit screens (`job:read`, `audit:read`). The three framework constructors decide on the actor's roles AND its direct grants (`Actor.permissions`), as the request pipeline does; a custom `AdminAuthz` is handed `actor.permissions` and decides with it as it chooses |
| Admin permissions | `admin:read`, `admin:write`, `admin:destroy`, `admin:impersonate` — ordinary permission strings evaluated by the same policy engine |
| Per-entity gate | an actor needs the admin-level permission **and** the table's: `<table>:read` to list, open and search, `<table>:write` to create and edit, `<table>:delete` to delete. `defineAdmin()` declares them; `x g entity` / `x g resource` declare and grant a new table's three to the scaffold's `admin` role |
| View-only | a role holding `admin:read` and each `<table>:read` and nothing else — every write is refused by the decision that hid its button. It may still run a `readonly` action whose own `permission` it holds. Not a mode |
| Jobs and audit screens | `job:read` and `audit:read`, beside `admin:read`; every jobs action is `job:manage` |
| Denial | `{ allowed, permission, reason, trace }`; `reason` is an i18n key or a rule name, never a sentence |
| UI invariant | the UI cannot show what the call would refuse — one decision per request, consulted by every surface |
| Destructive ops | `delete` requires an echoed confirmation token and is always audited. Both are data in a table, not a code path in a view |
| Audit | every write and refusal is an `AuditLog` entry with a redacted field diff — [The audit log](#the-audit-log). `sensitive` and `hidden` values are never rendered and never in a diff |

### What it never does

| Never | Why |
|---|---|
| A second authz system | two authz systems is how every Meteor-like framework died. There is one `policy` layer |
| An admin-only user table or role table | admins are users with permissions; a parallel identity store drifts and gets forgotten in offboarding |
| A "superuser" bypass | there is no flag that skips policy evaluation |
| Writes without a policy | an action with no `policy` does not compile; the admin cannot invoke what does not exist |
| A raw SQL console that writes | read-only SQL only, statement-capped and row-capped. Writes and data-modifying CTEs are refused with `X_MCP_QUERY_REJECTED` |
| Offset pagination | offset re-scans every page and skips rows when the table is written to mid-page. Keyset only |
| Hidden framework internals as user data | `/_x` panels are dev-only and gated by role |

## MCP over the app's own actions

The admin exposes an MCP surface over the actions **the app already declared**, so the user's agents can drive the user's product with exactly the permissions the human has.

```ts
mcp: { expose: true, description: 'Publish a draft post' },
```

| Property | Consequence |
|---|---|
| Actor = the signed-in user's session | an agent can never exceed the human it acts for |
| Policies unchanged | no separate "API permissions" screen to get wrong |
| Tool list is generated | adding a feature adds a capability; deleting one removes it |
| Every tool carries a scope | the admin-level permission it needs — [table below](#tool-scopes). A token can be narrower than its actor, never wider |
| Ships on | day-one agent access to operations, not a v3 roadmap item |
| Exposure | two surfaces, two defaults — and this catalog is the **only** exception in the framework. Inside the admin's own catalog a registered action becomes a tool unless it sets `mcp: { expose: false }`, because every tool here is already gated on an admin permission and the CRUD tools carry no `mcp` block at all. Everywhere else — the app MCP surface (`defineAppMcp`), the LLM tool list, `openapi.json`'s `x-ultimate.mcpTool` and `x.manifest.json` — one predicate decides, and it is opt-in: only `mcp: { expose: true }` makes a tool, and naming an un-exposed primitive in `defineAppMcp` is `X_MCP_TOOL_UNDECLARED` at boot ([Actions](Actions)) |

The projected tool calls `action.run(...)` — the same entry point the HTTP route calls. Policy evaluation lives inside `run`, so there is nothing to keep in sync. Details: [MCP and AI](MCP-And-AI).

### An admin surface serves the app's tools

`As of 2026-11`. One way: `apps/admin/mcp.ts` exports `adminMcp(...)`, at module scope, and the
mount serves it beside `apps/web/mcp.ts`. `x new` writes it.

```ts
// apps/admin/mcp.ts
import { type AdminApp, type AdminMcpActor, adminMcp } from '@ultimat3/admin';
import type { McpRequestFacts } from '@ultimat3/mcp';
declare const admin: AdminApp; // `import { admin } from './app/admin/admin'` — the defineAdmin() module
// The web surface's resolver (`apps/web/app/auth/agent-token.ts`) and its mapping onto an admin actor,
// both as `x new` writes them.
declare function resolveAgentToken(token: string, facts?: McpRequestFacts): Promise<unknown>;
declare function adminAgentOf(caller: unknown): AdminMcpActor | null;

export const mcp = adminMcp({
  app: admin,
  path: '/admin/mcp',
  include: 'exposed',
  actor: async ({ token, facts }) =>
    adminAgentOf(token === undefined ? null : await resolveAgentToken(token, facts)),
});
```

| Option | Rule |
|---|---|
| `path` | `defineAppMcp`'s own; default `/mcp`, which collides with the web endpoint (`X_MCP_PATH_DUPLICATE`) — an admin surface says `/admin/mcp` |
| `include: 'exposed'` | every action and query with `mcp: { expose: true }`, projected as on `/mcp` (opt-in, the one predicate), each under its kind's admin scope: a query `admin:read`, an action `admin:write` |
| `actor({ token, facts })` | `facts` is how the request arrived (address, `Origin`) — what a development token is decided on |
| where it is built | `apps/<app>/mcp.ts`, never under `apps/admin/app/`: the scan evaluates the former after every primitive registered; one built earlier is `X_MCP_INCLUDE_EARLY` at the mount |
| a CRUD tool's arguments | one per form field, typed by the field; a `.nullable()` column's also takes `null` (`anyOf [type, null]`), a NOT NULL one does not. A `json()` / `arrayOf()` field is typed by the column's OWN schema — an array, an object, a scalar, `null` where the schema admits it — and untyped (`{}`) where the schema cannot be described; never a blanket `object`. `As of 2026-11` |

### Tool scopes

`As of 2026-10`. `adminMcp()` hands the MCP registry one scope per tool (`adminToolScopes`, `packages/admin/src/mcp-scopes.ts`). Tool names are unchanged.

| Scope | Tools |
|---|---|
| `admin:read` | `admin.<entity>.list`, `admin.<entity>.read`, `admin.search`, a `readonly` action's `admin.action.<name>` |
| `admin:write` | `admin.<entity>.create`, `admin.<entity>.update`, any other action — `matching` ones included |
| `admin:destroy` | `admin.<entity>.delete`, a `destructive` action |

A call is decided in this order:

| # | Check | Refusal |
|---|---|---|
| 1 | the actor's own admin authz (`adminMcpTools`) — a tool it denies is **absent** | `X_MCP_TOOL_UNKNOWN` — no such tool for this caller, whatever the token holds |
| 2 | the token's scope, before any argument is validated or a handler runs | `X_MCP_SCOPE_DENIED`, naming the scope |
| 3 | the call's row-level decision inside the tool | the tool's own refusal, audited |

The token's scopes are `tokenScopes` on what `adminMcp({ actor })` returns for a session (`AdminMcpActor`), expanded by `adminTokenScopes`: **`admin:destroy` ⇒ `admin:write` ⇒ `admin:read`**.

| `tokenScopes` | The token may call |
|---|---|
| absent | everything its actor may — what every admin token was before tools carried a scope |
| `['admin:read']` | list, read, search and `readonly` actions — a read-only agent token |
| `['admin:write']` | the above, plus create, update and every non-destructive action |
| `['admin:destroy']` | every tool its actor may call |
| `[]` | nothing — an empty list is a token granted nothing, never "unstated" |
| a non-admin scope (`posts:write`) | dropped; the admin's tools read its own vocabulary only |

Named `tokenScopes`, not `scopes`: core's `Actor.scopes` is a different thing, and an actor handed straight through must not have its `[]` read as "this token may do nothing". A stdio host builds its caller's scopes with `adminTokenScopes(granted)` too.

## Theming

The generated admin reads the same 24 semantic colour roles as the app, through the same four blocks: light in `:root`, dark behind the media query, both mirrored under `html[data-theme]`. A raw hex in an admin stylesheet is the same `raw-colour` guard finding as anywhere else, and `ThemeTokenRef` is a template-literal type, so `--x-*` typechecks and a hex does not.

The `/_x` **dev** dashboard is a standalone page with no stylesheet pipeline, so it inlines its six channels — `bg`, `surface-raised`, `fg`, `fg-muted`, `line`, `accent` — into a `<style>` element. `As of 2026-08` it **derives** them from `@ultimat3/ui`'s `colorTokens` at render time rather than keeping a copy: the copy it used to keep went stale through the WCAG retune and shipped `line` on `surface-raised` at 1.16:1. The barrel is reached by dynamic `import()`, for the same reason the panels reach introspection that way — `/_x` stays out of the production graph → [Theming](Theming).

| Concern | Behavior |
|---|---|
| Theme | follows the OS; explicit `localStorage` choice wins; applied before first paint → [Theming](Theming) |
| Strings | every label through `t()`. `labelKey` fields in the permission and field tables exist so no view holds a sentence. Every key a declaration derives — branding, nav, titles, fields, sections, scopes, columns, action labels (`labelKey`, absent: `admin.action.<name>`) and their input fields — is `admin.catalogKeys()`; `x verify`'s `i18n` step asks each app catalog for exactly that list (`X_CATALOG_MISSING_KEYS`) → [I18n](I18n) |
| Timestamps | the admin refuses to render a timestamp without an IANA zone; the actor's zone comes from the session → [Timezones and dates](Timezones-And-Dates) |
| Money columns | `{ minor, currency }` formatted with `Intl.NumberFormat` → [Money](Money) |
| Money in a form | typed as the list shows it, in the operator's locale (`As of 2026-12-24`): `19.99` or `25` in English, `19,99` in German, `1500` for yen, `1.234` for a dinar. It was minor units before: `25` stored 25 cents. What is stored is unchanged. Text that is no amount is a 422 with the reason at its box. A post without `<field>.scale` (a script, a test, a form opened before the upgrade) is still minor units, whole digits only |

## Render modes

**One shape for every generated route, from one call site** — `adminRouteConfig` in
[`packages/admin/src/routes.ts`](https://github.com/developerz-ai/ultimate/blob/main/packages/admin/src/routes.ts),
never an author's choice, `As of 2026-08`.

| Key | Value | Why |
|---|---|---|
| `render` | `ssr` | behind auth and with no SEO value, but it has to be correct on first byte. It was `spa` until 6.0.0 deleted that mode: nothing built the client bundle it preloaded and `renderSpa` never read the route's component, so every generated view served an empty `<div id="x-root">` |
| `offline` | `network-only` | an operator acting on stale operational data is worse than an error |
| `hydrate` | `never` | every control on a generated screen is a link or a native `<form method="post">` — paging, search, the forms, row actions — so the page ships **zero JavaScript** and has nothing to boot. It also means a generated screen declares **no island**: an island rendered on a route at `never` is `X_ISLAND_NOT_HYDRATED`, whose fix is to remove the `never` |
| `policy` | `permissions[0]`, always | the author never writes this `defineRoute` call, so the author cannot omit the guard; an empty permission list is `X_ADMIN_PAGE_UNGUARDED` at construction |

Interactivity on an admin URL is an app file that claims the route — [An admin page in your own
shell](#an-admin-page-in-your-own-shell) — where `hydrate` derives from the islands it declares.

The **request timeline** and the **live query inspector** are not admin routes: they are `/_x`
panels (`panel-timeline.ts`, `panel-live.ts`), mounted by `devDashboard()`, which throws rather
than mounting when `ROLE` and the environment say production. The live panel reads registered live
queries and their subscribers out of introspection — `@ultimat3/admin` does not depend on
`@ultimat3/realtime` and subscribes to nothing.

See [Routes and render modes](Routes-And-Render-Modes).

## Extending it

Own routes in your own app. Never fork the framework.

| Want | Do |
|---|---|
| A custom screen | `pages: [{ path, titleKey, permissions, component }]` on `defineAdmin` — same route table, same guard, framed in the shell. `x g admin:page <name>` writes it beside the declaration, under `apps/admin/app/admin/`. A path the admin already serves (`/jobs/*` included) is `X_ADMIN_PAGE_PATH_INVALID` |
| A custom screen in your own shell, or with an island | the `pages:` entry above, plus a `page.tsx` at its path whose config is `claimAdminRoute(admin, path, …)` → [An admin page in your own shell](#an-admin-page-in-your-own-shell) |
| A different control for one field | `resources: { <entity>: { fields: { <name>: { widget } } } }` — one of the `AdminWidget` kinds in `fields.ts`; a new column kind is a row in that table, not an app hook |
| A custom operation, on one row or many | `actions: [{ name, permission, entity, input?, when?, batch?, matching?, readonly?, destructive?, handle }]` on `defineAdmin` — a button on the detail and each list row, a row in the batch bar with `batch`, and an MCP tool `admin.action.<name>`. Grant its `permission` in the role map, or the `policy` step is `X_PERMISSION_UNGRANTED` |
| Different columns in a list | `resources: { <entity>: { listFields, labelField, columns } }` — `x g resource <name> --admin` writes the override, with `listFields` read off the entity, and lists it in `defineAdmin()` |
| Tabs, or a second audience | `scopes:` and `rows:` on the resource — never a second resource |
| A secret column | `.sealed()` on the entity: never listed, shown, searched or prefilled; the form writes it through a password input, and an empty box on an edit leaves it unchanged |
| Branding | `defineTheme({ colors, radius, font })` — the one override seam, validated not escaped → [Theming](Theming) |
| Hide an entity | the entity's policy denies `admin:read` — visibility is authz, not configuration |

No plugin API, in 1.x, 2.x, 3.x or 4.0.0 ([axiom](Home)). The extension point is that the admin is your app.

## An admin page in your own shell

**`claimAdminRoute(admin, path, options)` — the one way an app file serves an admin path**, `As of
2026-10`. For a console that keeps the app's own chrome (theme switch, language switch, an
enrolment banner) or needs an island on a page: every other admin route ships no script.

```tsx
// apps/admin/app/admin/credits/page.tsx — the file at the page's own path
import { type AdminApp, type AdminClaimData, claimAdminRoute } from '@ultimat3/admin';
import { island } from '@ultimat3/render';
import type { JSX } from '@solidjs/web';

declare const admin: AdminApp; // `import { admin } from '../admin'` — the defineAdmin() module
declare function AppShell(props: {
  readonly titleKey: string | null;
  readonly children: JSX.Element;
}): JSX.Element;

interface ShellData {
  readonly role: string | null;
  readonly orgId: string | null;
}

// Islands FIRST: the claim's defineRoute drains them, which is how the page hydrates.
const GrantForm = island({ src: './credits-grant.island.tsx', props: ['orgId'] });

export const config = claimAdminRoute(admin, `${admin.basePath}/credits`, {
  hydrate: 'idle',
  budget: { js: '60kb' },
  // The app's half of the data, read AFTER the screen decided — the refused included (`denied`).
  load: ({ ctx }): ShellData => ({
    role: ctx.actor.roles?.[0] ?? null,
    orgId: ctx.actor.orgId ?? null,
  }),
});

export function Page(props: { readonly data: AdminClaimData<ShellData> }): JSX.Element {
  return (
    <AppShell titleKey={props.data.denied ? null : props.data.titleKey}>
      {props.data.body}
      <GrantForm orgId={props.data.app.orgId} />
    </AppShell>
  );
}
```

| The app passes | The admin keeps |
|---|---|
| `load` — the shell's own data; `withStatus(404, …)` from it sets the page's status | `render: 'ssr'`, `offline: 'network-only'`, private `no-store` |
| `hydrate`, `budget`, `navigation` | `policy` — the route's `admin:read`, decided by the pipeline before `load` |
| the page component: the shell around `data.body` | `meta`: the route's title, `noindex, nofollow` on every answer |
| | `load`: the SAME screen the catch-all serves — the page's permission pair decided with `auth.actor`'s actor, a refusal audited and answered 403 (`data.denied`, the author's component never called), the body without `AdminLayout` |

- **Only a `pages:` entry or the dashboard** (`admin.basePath`). A generated screen posts its forms
  back to its own URL, which only the admin answers: `X_ADMIN_PAGE_PATH_INVALID`, naming what may
  be claimed. A claimed dashboard leaves `POST /admin` (app-wide actions) to the admin.
- **Only the config `claimAdminRoute` issued, at the path it was issued for.** A hand-written
  `defineRoute` on an admin path — or `defineRoute({ ...claimed, load })` — is `X_ROUTE_DUPLICATE`,
  as before: the admin answers render's `claimable(path, config)` by identity.
- An island inside the `pages:` component is rendered by the component, but declared by the claiming
  file (the island's `src` resolves against it): hand it down — a module-level slot the file binds,
  or a prop of the shell.
- `x routes` lists the path once: the file, with `defineAdmin() · <permissions>`.

## Deployment

| Fact | Detail |
|---|---|
| Role | `ROLE=web`, the same process and image as the app — `serve-web.ts` mounts every declared admin beside the app's routes (`adminMountRoutes`) |
| Scaling | the web role's: stateless, on RPS |
| Health | the web role's `/healthz`, `/readyz` and SIGTERM drain |
| Isolation | none of its own: the admin is a path prefix (`basePath`) on the app's host. Restricting it to a network or a hostname is the ingress's job |
| A batch past its `threshold` | `admin.batch` jobs, run by the `worker` role; a worker process that never ran `defineAdmin` refuses the chunk with `X_ADMIN_MOUNT_MISSING` |

See [Deployment](Deployment).

## Rules

- One declaration, mounted by the framework. A hand-written page for an admin URL is a second server for it; a file serves one only through `claimAdminRoute`, under the admin's guard.
- One authz seam. The UI never shows what the call would refuse.
- Destructive operations confirm and audit — enforced by the permission table, not by a view.
- Read-only SQL, capped. No write console.
- Keyset pagination only.
- A list's state is its URL; a parameter the resource does not derive is refused, never ignored.
- A sealed column is never a filter, a scope predicate, a label or a computed column's input.
- Every write emits an audit diff with `sensitive`, `hidden` and sealed values redacted.
- MCP runs with the human's own permissions. Projecting an `action` into an app MCP surface is opt-in — `mcp: { expose: true }`, the one rule every other surface reads too; inside the admin's own catalog, and nowhere else, a registered action opts *out* with `mcp: { expose: false }`.
- Extend with `pages:`, `resources:` and `actions:`, never by forking `@ultimat3/admin`.
- No island: every control is a link or a native form, and the admin ships zero JavaScript.

Source: [`packages/admin/src`](https://github.com/developerz-ai/ultimate/blob/main/packages/admin/src)
