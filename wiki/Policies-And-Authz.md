# Policies and authz

One authz system. Authentication is `@ultimat3/auth` ([Auth](Auth)); **authorization is this page**, because it must be identical in HTTP, WebSocket, jobs, and MCP.

```ts
import { can } from '@ultimat3/policy';
import { type Actor } from '@ultimat3/core';

declare function ownsPost(actor: Actor | null, postId: string): boolean;

policy: can<{ postId: string }>('post:publish', ({ input, actor }) => ownsPost(actor, input.postId))
```

## `can(permission, predicate)`

| Parameter | Type | Required | Meaning |
|---|---|---|---|
| `permission` | `string` | yes | a capability id, `resource:verb`. Must exist in the declared permission set or the build fails (`X_PERMISSION_UNKNOWN`) |
| `predicate` | `(args: PolicyArgs) => boolean \| PolicyDecision` | no | the row-level condition. Omitted means the capability alone decides. **Synchronous** — a live query evaluates it per subscriber per change, so an `await` here costs one round trip per watcher. Anything but `true`, `false` or a decision (a Promise, a missing `return`, `1`) denies, under `not()` too, and logs `policy.predicate_non_answer` naming the rule |

`PolicyArgs` — the one signature, identical on every surface:

| Member | Type | Notes |
|---|---|---|
| `actor` | `Actor \| null` | `{ kind: 'user' \| 'service' \| 'agent' \| 'anonymous', id, orgId?, roles, scopes }`. Anonymous is `null`-safe; policies branch on it |
| `input` | parsed input | already validated against the primitive's `input` schema |
| `row` | `R \| null` | the already-loaded row a row-level rule decides about; `null` when the rule decides on input alone. Never pass a row through `input` |
| `ctx` | `Ctx` | repos for lookups, `ctx.tz`, `ctx.logger`. Read-only use |

## `canActor(permission, predicate)`

`can()` whose predicate reads only `{ actor, ctx }` — no `input`, no `row`, a type error to read either; `actor` is never `null` (the permission check refused it first). It is decided **before the input parse**: its exact `denied(reason, code)` is the 403 before the 400, and `decideBeforeInput` answers it for every input — what a guard needs to prove a rule refuses a caller whatever they send. Kind, label, null actor (`X_UNAUTHENTICATED`) and combinator semantics are `can()`'s. Synchronous; a throw before input leaves the clause to the full evaluation. `As of 2026-11`

```ts
import { canActor, denied } from '@ultimat3/policy';

// Refuses an agent actor only; a `service` actor holding `org:read` is still allowed.
export const noAgents = canActor('org:read', ({ actor }) =>
  actor.kind === 'agent' ? denied('not callable by an agent', 'X_APP_NO_AGENTS') : true,
);
```

## `canInput(permission, predicate)`

`can()` whose predicate reads `{ actor, input, ctx }` and is handed no `row`, a type error to read: "the org in the URL is mine". Decided after the input parse, with `can()`'s denial. On a `live: true` query a `can()` predicate is asked about each row, for it may look at it. A rule of `canInput()`, `canActor()` and `can(permission)` alone is asked for the read, and a page reads the rows it serves and not the whole `.limit()`. Under `scoped()`, or with one `can()` predicate beside it, every row is asked about. `As of 2026-12`

```ts
import { canInput } from '@ultimat3/policy';

export const ownOrg = canInput<{ orgId: string }>('post:read', ({ actor, input }) => input.orgId === actor.orgId);
```

## `signedIn()`

Any person who is signed in, with no permission asked for: their own profile, their devices, the authenticator they must add. `As of 2026-12`

```ts
import { signedIn } from '@ultimat3/policy';

export const enrolOwnMfa = signedIn();
```

| Caller | Answer |
|---|---|
| a user, whatever they hold, so also one [`mfa.requiredFor`](Auth#requiring-an-authenticator-what-it-protects-and-what-it-does-not) holds back | allowed |
| nobody signed in | `X_UNAUTHENTICATED`, under `not()` too |
| an agent or a service | `X_FORBIDDEN`: they act by scopes, and this rule names none |

`can()` and `canActor()` refuse somebody with no permission, and `allow()` lets strangers in. Decided before the input parse. It says nothing about whose row: take the id from `ctx.actor`, never from the input, or narrow a read with `scoped()`.

Policies live in `<feature>/policy.ts` and are referenced by name from the feature's `actions/` and `live/` modules. `agent` is a first-class actor kind: an MCP caller goes through this same function, with no separate path.

## Where a policy is evaluated

| Surface | When | Denial rendering |
|---|---|---|
| HTTP call | before `handle`, after input parse | `X_FORBIDDEN` (403), or `X_UNAUTHENTICATED` (401) if the actor is anonymous |
| Typed client call | server-side, on the same route | same as HTTP; the client sees the JSON body |
| Direct server call | in-process invocation | throws `X_FORBIDDEN` |
| Job execution | per attempt, per step boundary — an actor's rights can be revoked mid-workflow | throws `X_FORBIDDEN`; the job fails, it does not silently skip |
| MCP tool call | before the tool body, same evaluation | tool error carrying `X_FORBIDDEN` + `fix` |
| Live query **subscribe** | at subscribe time | subscription rejected with `X_FORBIDDEN` |
| Live query **per delivered row** | on every patch, for every row, for the lifetime of the subscription | the row is not delivered; no partial object, no id leak |
| The same `live: true` query read once — HTTP, MCP, a server call, `.page()` | per row, once its `sql` returned it (`As of 2026-12`) | the row is left out, by the rule the live screen asks. The rows can still differ: a live window is cut at its `.limit()` before a `scoped()` policy's conditions, a page after |
| Admin visibility | screen and field level | the screen does not render, and its MCP tool is not listed |

The decision is surface-blind. The surface selects only how a denial is *rendered* — never whether authz runs, and never how input was validated.

**Which reads ask a rule about each row.** A rule is always asked once per read with `row: null` ("may this actor read this at all"). It is asked again per row where the read hands it rows:

| The query | The rule sees `row` | Rows it refuses |
|---|---|---|
| `live: true` | on every surface, unless no function of yours in it is handed the row: `can(permission)`, `canActor()`, `canInput()`, and `and`/`or`/`not` of those are asked once | dropped |
| any, with a `scoped()` policy | on every surface, whatever the rule reads | dropped |
| neither | never: `sql` alone decides which rows are served | served |

A rule that reads `row` on a query of the last kind is logged once per query, `query.policy.row_unasked`, with the edit: `policy: scoped(rule, (actor) => […])` asks it per row (`[]` narrows nothing), or filter in `sql` and give that query a rule that does not read `row`. A `download` hands over no row either, and applies no scope: under `scoped()` it is logged the same way, whatever its rule reads. Load what this actor may see in `download.handle`. The rows served are unchanged, and the log line is the only effect.

**Narrow in `sql` or with `scoped()`; the rule is the last line.** The rule runs after `.limit()`, so rows it refuses still take their place in it: with a limit of 20 and twenty newer rows of other members, a member's own rows are not in the answer at all. A filter in `sql`, or a `scoped()` condition on a read over HTTP, MCP or `.page()`, is applied before the cut. A live window is shared by its subscribers and cut before anyone's scope, so put what every subscriber shares (the tenant, the channel) in `sql`, or page the read; `query.policy.live_scope_after_cut` names a query that showed somebody fewer rows for it. A scope that names the time is asked again of a row that changes and of a window sent whole, not as time goes by.

**What a rule may count on in a row** (`As of 2026-12`):

| The row | What happens |
|---|---|
| lacks a column the rule reads, because `sql` did not select it | the rule sees `undefined`, so `row.hidden !== true` admits it, and only a log line may say so: `query.policy.column_unselected` names the query and the column once. It is a sample: the rule is asked once more about the first row it admits, refuses and throws on in a read, and a column that only another row's way through the rule reads is not named. Write the rule to ask for the value that admits, `row.hidden === false`, which refuses a row without the column, and select the column. Test it: `expect(evaluate(rule, { actor, input: {}, row: { id: 'p1' } }).allowed).toBe(false)` |
| makes the rule throw an error about that row (`row.author.id` with no author, two prices in two currencies) | that row is left out on every surface, the live screen included, and the others are served. The error is reported per query, rule and code or class, `query.policy.rule_threw`, with the `id` of the row it is met on first, and again every ten minutes while it goes on, with `rows`, how many were left out since. The answer is not cached. Write the rule for the row it can meet |

An error is about the row when it is a `TypeError`, `RangeError`, `SyntaxError` or `URIError`, or one of
`X_CURRENCY_MISMATCH`, `X_CURRENCY_UNKNOWN`, `X_INSTANT_INVALID`, `X_MONEY_INPUT_INVALID`,
`X_MONEY_NOT_INTEGER` and `X_VALIDATION_FAILED`. The read, or the subscribe, **fails** with the error when

- it is any other: a fact, a service or a context this process has not, a closed database, an abort, a
  code of your own. No row is at fault, and code that acts on "there is none" must not be handed a short
  list. To leave a row out, return `false`;
- the rule threw on more of the rows it was asked about than it let through: then it is the rule. A row
  it refused does not count for it, since a rule may refuse before it comes to the part that fails. A
  live screen that is open keeps the rows it shows and is brought up to date once the rule answers again.
  A page asks about its own rows and the next one: one that is full before it comes to the rows the rule
  fails on is served, says that more follow, and the page that comes to them fails;
- it was thrown with `row: null`: nothing was decided about anybody's row.

**`or()` holds when one clause holds, whichever is written first** (`As of 2026-12`). A clause that throws
does not stop the ones after it, so `or(ownRow, can('post:admin'))` shows an admin a row that `ownRow`
throws on. When no clause allows, an error is raised: "could not say" is not a denial. It is the first that is not
about the row (a missing service, a closed database), which fails the read; else the first, which leaves
the row out.

### Many rows in one action — `decide(rows)`

A handler acting on a batch asks the action's own policy once per row: `handle({ input, ctx,
decide })`, `decide(rows) → { allowed, denied: [{ row, code, reason }] }`. Same rule, same
surface as the call, one `policy.decision` event per row (`evaluateEach` in `@ultimat3/policy`). Rows
are its only parameter — another policy cannot be named. Only an exact allow allows; a throwing
predicate fails the call; a `null`/`undefined` row is denied without asking. The call's own guard
asks the rule with `row: null` first, so a batch rule answers `row === null` as "may this actor do
this at all". Skip-denied or abort-all is the app's choice (axiom 8): no bulk-action factory ships.

| Aspect | Rule |
|---|---|
| Projects to | HTTP guard, live-query row filter, job actor check, MCP tool gate, admin visibility |
| Owns | the yes/no and the denial reason |
| Never | mutate, query outside the declared repos, or return partial data (filter in the `query`) |

## Denials

Same code, three encodings.

```
X_FORBIDDEN: policy denied the request
  cause: actor user_2 (roles: editor) lacks post:publish on post_9
  fix:   x actions show publishPost --json   # the capability it enforces; grant post:publish to editor in apps/web/shared/policies.ts
```

```json
{ "code": "X_FORBIDDEN",
  "cause": "actor user_2 (roles: editor) lacks post:publish on post_9",
  "fix": "x actions show publishPost --json   # the capability it enforces; grant post:publish to editor in apps/web/shared/policies.ts",
  "docs": "https://ultimate.developerz.ai/errors/X_FORBIDDEN/" }
```

A `fix` is a command to run, a call to paste, or a file to open — never advice. `x errors explain <CODE> --json` prints the same `{ code, cause, fix, docs }` for any registered code.

| Code | Where | Status |
|---|---|---|
| `X_FORBIDDEN` | everywhere a denial is decided: internal, jobs, direct calls, MCP tool errors, and the HTTP edge for an authenticated actor without the capability | 403 at the HTTP edge, no status elsewhere |
| `X_UNAUTHENTICATED` | HTTP edge, anonymous actor hitting a policy that needs a session | 401 |

`--json` and the MCP response carry the identical code and `fix` string as the terminal and the dev overlay. A denial reason never includes data the actor could not otherwise read.

## Missing or unknown policy is a build error

```
X_ACTION_POLICY_MISSING: action registered without a policy
  cause: action "publishPost" was registered without a policy
  fix:   add `policy: can('publishPost')` to the action definition in the file that exports it
```

| Code | Trigger |
|---|---|
| `X_ACTION_POLICY_MISSING` | an `action` / `mutator` / `query` registered without `policy` |
| `X_POLICY_MISSING` | a permission is referenced but no policy defines it |
| `X_PERMISSION_UNKNOWN` | `can('post:pubish')` — a capability not in the declared set. Typos die at build time |

There is no `policy: 'public'` shortcut and no default-allow. A route that is genuinely public is a `site/` route with no action behind it; a genuinely public action declares an explicit anonymous-allowing policy, which is greppable and shows up in `x policy explain`.

## Introspection

```
$ x policy explain publishPost --json
{"ok":true,"command":"policy","summary":"publishPost — allowed for 0 of 5 actor evaluation(s)","findings":[],
 "data":{"subject":"publishPost","kind":"action","grantingRoles":["admin","author","owner"],
  "declarations":[{"name":"publishPost","kind":"action","capability":"post:publish",
   "label":"post:publish","decidable":true,"rows":[
    {"actor":"anonymous","allowed":false,"reason":"no actor for post:publish","deciding":"post:publish"},
    {"actor":"admin","allowed":false,"reason":"post:publish predicate returned false","deciding":"post:publish"},
    {"actor":"author","allowed":false,"reason":"post:publish predicate returned false","deciding":"post:publish"},
    {"actor":"owner","allowed":false,"reason":"post:publish predicate returned false","deciding":"post:publish"},
    {"actor":"reader","allowed":false,"reason":"actor lacks post:publish","deciding":"post:publish"}]}]}}
```

One row per actor per declaration — every declared role plus `anonymous`, evaluated once for each action or query that enforces the subject. A permission two declarations enforce therefore reports twice the evaluations, which is why the summary counts evaluations and never roles. `deciding` is the clause that produced the verdict and `reason` is why — which is what separates "this role was never granted the permission" from "it holds the grant and the row predicate said no".

The matrix runs **outside a request**: no input, no row. A rule that reads either decides again on the real call, so a `predicate returned false` here is a no-input verdict rather than a standing denial — the human render says so under every table. `decidable` is `false` for a policy that cannot be evaluated at all outside a request (a predicate dereferencing `input.post.id` has nothing to dereference); `rows` is then empty and the render says that instead of printing a table of invented denials.

`<subject>` resolves in order against a permission, an action name, a query name, then an action's HTTP path — so whichever of the four a throwing surface had to hand, the `fix:` line it printed is runnable.

| Want | Command | MCP tool |
|---|---|---|
| one subject explained | `x policy explain <subject> --json` | none — no dev tool takes a subject, and `policies.list` returns the catalog without the per-declaration matrix |
| every permission + who grants and enforces it | `x policy list --json` | `policies.list` (no arguments) |
| unprotected surfaces | `x verify --json` (the `boundaries` step) | `manifest.read` (there is no budgets tool) |

`x policy list` also names the permissions **no** action or query enforces. A grant nothing checks is a grant that does nothing, and it is invisible from any single declaration.

## Scope — a policy's database filter

`scoped(policy, scope)` attaches `scope(actor) → where` to a policy, `As of 2026-11`: the
predicate a read hands the database, so the visible rows arrive as ONE statement's page rather than
a JS filter over an over-fetch that leaves a viewer a short page. The policy decides exactly as
before; the JS rule stays the authority and still runs on every row returned.

```ts
import type { Actor, Policy } from '@ultimat3/policy';
import { policyScope, scoped } from '@ultimat3/policy';

interface Post {
  readonly authorId: string;
  readonly audience: 'public' | 'friends';
}
declare const postRule: Policy<unknown, Post>;
declare const actor: Actor | null;

export const seePost = scoped(postRule, (who) =>
  who === null
    ? [{ column: 'audience', op: 'eq', value: 'public' }]
    : [
        {
          or: [
            { column: 'authorId', op: 'eq', value: who.id },
            { column: 'audience', op: 'eq', value: 'public' },
            {
              and: [
                { column: 'audience', op: 'eq', value: 'friends' },
                {
                  via: { column: 'authorId', entity: 'friendships', target: 'friendId' },
                  where: [{ column: 'userId', op: 'eq', value: who.id }],
                },
              ],
            },
          ],
        },
      ],
);
policyScope(seePost, actor); // the tree, frozen at every depth, or undefined for an unscoped policy
```

| Node | Means |
|---|---|
| `{ column, op, value? }` | a condition. `column` is typed by the policy's row; `op` is one of `eq` `neq` `in` `gt` `gte` `lt` `lte` `is-null` `is-not-null`; `value` is always bound |
| `{ or: [...] }` | any member holds; `[]` holds for no row |
| `{ and: [...] }` | every member holds — the arm of an `or` that needs two conditions |
| `{ via: { column, entity, target }, where: [...] }` | `column in (select target from entity where …)`; `entity` is a registered entity NAME |

| `policyScope(policy, actor)` answers | Means |
|---|---|
| `undefined` | no scope declared: nothing is handed down |
| `[]` | every row (an admin): the empty conjunction |
| `[node, …]` | every top-level node must hold; at most four levels deep (`X_ENTITY_PREDICATE_NODE_INVALID`) |

- **One statement.** `@ultimat3/entity`'s `.andWhereNode(node)` takes the tree on a repository
  chain — `db.posts.where({ deletedAt: null }).andWhereNode(node)` — and compiles it into the one
  select, a `via` as a subselect.
- **A `via` cannot cross tenants.** Its subselect is planned through the TARGET's tenant guard, the
  acting actor's tenant and the target's soft delete applied inside; outside a request its `where`
  must name the tenant, as a read of that table must. An untenanted target behind a tenanted source
  must declare `shared:` or `global:`, else `X_TENANCY_UNSCOPED`.
- **A comparison with no value admits no row**, `As of 2026-12`. `value: actor?.orgId` is `undefined` for a
  signed-out caller and for one in no org. `eq`, `in`, `gt`, `gte`, `lt` and `lte` now answer it with no row
  on every read, and an `undefined` in an `in` list is left out of it. A list compared by any other operator is one value, of a JSON column: one that holds an `undefined`, at any depth, admits no row: `{ org: undefined }` is stored as `{}`, and asked for that. `eq` and `in` used to show each row
  whose column is empty on some reads. To ask for those rows, write `{ column: 'orgId', op: 'is-null' }`.
- **One shape a node**, `As of 2026-12`: a condition, an `or`, an `and` or a `via`. A literal of two compiles, and
  only one of them was read. It is `X_POLICY_PREDICATE_NON_ANSWER` now; write `{ and: [ …, { or: [ … ] }] }`.
- **All but `neq`**: compared with no value it admits every row that has one, as it always has, so "not
  mine" on a public page keeps its rows. It logs `policy.scope_no_value` once, naming the policy, because the
  next major admits none. Say which you mean: `op: 'is-not-null'` for those rows, `op: 'in', value: []` for none.
- **A query read composes it**, `As of 31.11.0`: a `query({ policy: seePost, sql })` whose `sql`
  returns `from()` gets each condition as a filter and each `or`/`and`/`via` node on
  `RowWindow.nodes`, which a repository provider hands to `.andWhereNode(node)` —
  [Queries: a scoped policy narrows the read](Queries-And-Live-Queries#a-scoped-policy-narrows-the-read).
  A live window is shared, so each subscriber's conditions are asked of each of its rows at the first
  snapshot, and of the rows a change moved. Refused (`X_QUERY_SCOPE_UNCOMPOSABLE`), not served without it: another
  `SqlSource`, an `or` group or a `via` hop on a live read (an `and` group is its conditions, and is served), a condition on a whole money or
  an array on a live read (a row is judged in memory, where none of the two compares as the database
  does it), and a `via` over `from()` given a list of rows, or a function that returns its rows and never looks into
  `window.nodes`: only the statement can answer the hop, so that function has to apply them. That it applies
  what it reads is not checked. A scope
  depends on the actor, so a live read is refused per subscriber, at subscribe: an admin whose scope
  is `[]` subscribes to the query a member is refused.
- **A custom store** (`defineDriver`) takes a tree only when it declares `predicate:or` /
  `predicate:via`; otherwise `X_DRIVER_UNSUPPORTED`, before the store is called.
- **`and()` keeps its clauses' scopes**, joined: every clause must hold, so every scope must
  (`As of 2026-12`). `or()` and `not()` hand none down, since a clause's scope is not the scope of the
  whole. A read under one logs `policy.scope_discarded` once per such clause, naming the read: scope the
  outermost policy, or, beside a scoped clause of an `and()`, that clause in its place, as the line says.
- **Tenant scoping is not scope.** Tenancy stays the entity layer's (the tenant predicate every
  repository applies, [below](#tenancy)); a scope narrows what one actor sees inside a tenant and
  never replaces it.
- **`or` and `via` by decision** (2026-11, reversing the AND-only decision of earlier that month,
  `packages/policy/src/scope.ts`): apps whose visibility is a disjunction over a graph over-fetched a
  feed and ORed in JS — the short page `scope` exists to end.
- **Planned, not shipped:** a finding for a scope that admits other rows than its rule on the
  exercise seed (`X_POLICY_SCOPE_MISMATCH`, not registered yet). Until then, a scope wider than its
  rule costs rows the rule then drops — a short page again — and a narrower one hides rows the rule
  would admit, silently.

## Tenancy

Authz and tenancy are separate checks, both mandatory.

```
X_TENANCY_UNSCOPED: query is not scoped to a tenant
  cause: select on "posts" has no predicate on tenant column "orgId"
  fix:   query through posts repo (ctx.posts.*) — it applies the tenant scope from ctx.actor
```

| Rule | Detail |
|---|---|
| Every query is tenant-scoped or it fails | the predicate comes from `ctx.actor.orgId` via the repo, never hand-written per call site |
| Cache keys include tenant + policy scope | framework-generated. A hand-built key missing the tenant is no build error, a convention — but on a primitive the exercise pass reaches it is `X_TENANT_LEAK` on the proof's `after` leg ([below](#the-dynamic-tenant-proof)) |
| Live queries scope in the matcher | not as a post-filter, so a cross-tenant row never enters the fanout path |
| Vector and FTS search filter in SQL | similarity search cannot leak across tenants |
| A reference stays inside its tenant | both ends scoped is a composite key in the database, refused alike for absent and foreign (`X_DB_FOREIGN_KEY_VIOLATION`). `references(() => x.id, { crossTenant: '<reason>' })` is the stated escape ([Same-tenant keys](Entities-And-Migrations#same-tenant-keys)) |
| An agent actor cannot exceed its human | the actor is the signed-in user's session; no broad-rights service account |

### The static tenant check

**A table with no tenant column that hangs off a tenant-owned one is a finding**, `As of 2026-11-05`. The repository guard scopes only tables that carry the column, so a child row with a foreign key to a scoped parent and no tenant of its own is readable by id from another org. `x verify`'s `exercise` step walks every registered entity's references and reports each such entity:

```
X_ENTITY_TENANT_UNDECLARED: a child of a tenant-owned table has no tenant
  cause: attachments has no tenant column and references attachments -> posts, which has one, and declares no shared reason: …
  fix:   orgId: uuid().tenant()   # in entity('attachments', { columns }), then x db gen 'attachments tenant'; or shared: '<why it belongs to no tenant>' in that entity()
```

| Move | When |
|---|---|
| `orgId: uuid().tenant()`, then `x db gen '<table> tenant'` | the rows belong to an org. A table that already holds rows backfills the column: `x g backfill <name> --feature <slice>` |
| `entity('<name>', { shared: '<why>' })` | the rows belong to no org — a price list, a catalog. A blank reason is refused at `entity()`; a `shared` entity is not walked through ([Entities](Entities-And-Migrations#shape)) |
| `entity('<name>', { global: '<why>' })` | the rows belong to no org and reference none — a plan catalog, a stream cursor. Not a fix for this finding: a table that hangs off a tenant's row is `shared` or tenant-owned, so a `global` one with such a reference is still reported. It turns a read over it from `unproven` into `global` ([below](#the-dynamic-tenant-proof)) |

Reported in the `exercise` step, not `policy`: the policy step asks whether a permission exists. Source: `packages/cli/src/exercise-static.ts`.

### The dynamic tenant proof

**Every action, query and job is called as org B with org A's seeded ids, and red if anything of A's
comes back or any row of A's changes**, `As of 2026-11`. It runs inside `x exercise` and the
gate's `exercise` step, around each primitive's own call: B, then A, then B again. Full mechanics:
[The tenant proof](Testing#the-tenant-proof).

| Checks | How |
|---|---|
| a read past the guard — a tenantless child by id, raw SQL by input id, `crossTenant()` under a policy that is not public, a service actor minted from the input | A's row canary, or an id of A's B was not handed, in B's output |
| an effect past the guard — a mail to A's address, an outbound body, an enqueued job's input | the same marks, in the effect's payload |
| a cache key without the tenant | the second B leg, after A filled the entry |
| a write by input id — update, delete, soft delete | a digest of each of A's seeded rows, before and after each B leg |
| the framework's `x_users`, which no repository scopes: a member directory, a suspend, with no `org_id` in it | A's own actor is a row of it: its address and id in B's answer, its digest around each B leg. A warning on 33.x, red on 34.0.0 |

```
X_TENANT_LEAK: another tenant's row reached a call's output or effect
  cause: action readAttachment, called by tenant B with A's own input before A ran, handed back A's seeded data at output.url: …
  fix:   x exercise readAttachment --json — then read the row behind output.url through the repository scoped to ctx.actor, never by the input id alone, nor by an unscoped statement
```

| Not a failure | Why |
|---|---|
| `public` | the policy admits an anonymous caller: what it returns, anyone may read. The read half is skipped; a crossed **write** is still red |
| `public`, as a declared sweep | a job that reads every org on purpose says so with `crossTenant(reason, fn)`, and its input names no org's rows. The proof sees the scope and quotes the reason; the read half is skipped, a crossed **write** is still red. The same scope in an action or a query, or in a job handed A's id, is still `X_TENANT_LEAK` |
| `public`, as a tenantless job | a job declaring `tenant: 'none'` whose input names none of A's rows — a nightly cleanup across every org, input `{ occurrenceMs }`. No org and no id of B's choosing reaches its run, so B's run is A's run: what it writes it writes for every enqueuer. The **write** half is skipped, the read half kept. Handed one of A's ids it is crossed as ever; an action or a query handed no id still crosses, since B's org runs it |
| `global` | a query whose every statement read an `entity('<name>', { global: '<why>' })` table — a plan catalog the same for every org. No row of A's exists to come back, so the reasons are quoted; a crossed **write** is still red. One other entity, or one hand-written statement, and it stays `unproven` |
| `global`, as a directory | a query whose exercise entry says `globalUsers: '<why>'`: every tenant may read `x_users` through it, and it reads no other table that could hold a tenant's row. A crossed **write** still counts |
| `unproven` | A's own call was not reached (that record is already red as `X_CONTRACT_EXERCISE_UNREACHED`), or a query answered A none of A's rows — B's empty answer then proves nothing |
| `proven`, with `unjudged` | clean, but it read or changed a framework table the pass holds no row of A's in (`x_sessions`; `x_users` from a job): not judged there, a warning. Test it with two tenants of your own |

B holds the role A held, minus `tenancy:cross`. **Not checked**: a `route` `load` and a `task`
are not walked, so raw SQL there is outside the proof; neither is another user in the **same**
org — ownership is a per-app row predicate, a denial test's job (below).

### The database's own guard — row security (`As of 2026-11-06`)

A second enforcer for the same `tenant:` declaration, below the repository: Postgres row level security, so a raw `sql`, a report or a hand-written join cannot read another tenant's row either. Off by default — it costs a transaction around each bare statement that may reach a tenant table, and a role split.

```ts
// app.config.ts — the whole app, every tenant table. Per-entity would leave the holes this closes.
import { defineConfig } from '@ultimat3/core';

export const config = defineConfig({ name: 'my-app', database: { rowSecurity: true } });
```

Then `x db gen "row security"`, commit the migration and `packages/db/schema/`, `x db migrate`.

| Piece | Rule |
|---|---|
| switch | `database.rowSecurity: true`, nothing per entity or per query. `'true'` is `X_CONFIG_INVALID` |
| migration | `x db gen` writes the policy once per `tenant:` table (`describeTenancy()` names its column), recorded as `rowSecurity: true` on the snapshot; flag off drops each. `x_*` and `shared:` tables get none |
| drift | the flag against the newest snapshot, no database: `X_DB_ROW_SECURITY_DRIFT`, fix `x db gen "row security"`. After `x db migrate`, the same code for a recorded policy the catalog lacks (or holds unforced), or one it holds unrecorded |
| schema dump | `10_policies/<table>.sql`: `enable`, `force`, each policy with every clause. A test database loaded from the dump enforces the policy |
| roles, test services | `acquireWorkerDatabase({ rowSecurity: true, migrate })` migrates as `x_migrator` and hands the suite a URL serving as `x_app` |
| roles, PGlite | its one session is a superuser; the migrate step (`x db migrate`, `ROLE=migrate`) holds `x_migrator` and takes over what the superuser owned in `public`; `x dev` and a served role switch to `x_app` at boot (`serveAsAppRole`) and grant it DML on every table already there |
| roles, production | the operator's: `DATABASE_URL` of a serving role is a `nosuperuser nobypassrls` role owning nothing; `ROLE=migrate`'s owns the tables. Grants on tables, the `x_*` ones included, are the operator's too. A serving role may not create in the schema, and owns nothing in it. On a database made by Postgres 14 or older every role may create there, through PUBLIC: the next migration `x db gen` writes takes that right away, once, where the migrator owns the schema. It stops before its first change, `X_DB_ROW_SECURITY_BYPASSED`, when a serving role owns something there. Another tool's role counts as serving when it may `insert`, itself or through a role it is in, into a table under a policy or an `x_*` one |
| `x doctor` | with the flag on, connects as `DATABASE_URL` and names `X_DB_ROW_SECURITY_BYPASSED`; the drift half rides the drift probe. It warns, with the same code, while the role it connects as may create in the schema or owns anything in it, and prints the lines for either |
| policy | `enable` + `force row level security`, one `ultimate_tenant` policy: `case when (select current_setting('x.cross', true)) = 'on' then true else org_id = (select nullif(current_setting('x.tenant', true), '')::<type>) end`, as `using` AND `with check`. Unset fails closed: no rows. Each setting is read once per statement (`As of 2026-12`), not once per row: a count over 4,000 rows takes a quarter to two fifths of the time, a read of one row 0.005 ms more. A statement keeps the tenant it had at its first row, whatever changes the setting while it runs; so does an open cursor, which means one opened under `x.cross` goes on answering every tenant until it is closed. A `case`, not an `or`, `As of 2026-11`: same rows, but an `or`'s guessed selectivity made a tenant's keyset page (`where org_id = $1 order by … limit n` on an `(org_id, …)` index) a bitmap scan plus a sort for the runtime role; the `case` keeps the ordered index scan. A policy an older release generated has an older text, and nothing reports it. It holds while the tenant stays the same for the whole statement, which is every statement the framework sends. It lets rows out where SQL of your own changes the tenant half way, in a function the statement calls or between two fetches of a cursor: from there on the rows are the other tenant's, and once `x.cross` is on they are everybody's. If you have such SQL, run `x db gen "row security"` now; otherwise the next `x db gen` writes the same: one `alter policy` per table in a step of its own, each taking its table's lock for a moment. A policy follows a `tenant:` that moves to another column. One whose text you changed by hand is left alone and named: keep your rule in a policy of its own, `as restrictive`, because Postgres adds the rows of any other to the tenant's |
| the tenant | set per root transaction, local (`set_config(…, true)`), so a pooled connection hands nothing on (pooler transaction mode is safe). `crossTenant()` sets `x.cross`. On Postgres it rides the `BEGIN`: one simple-protocol message, `BEGIN; select set_config('x.tenant', '<id>', true)`, so, when it can, a transaction sends no statement more than with the flag off (`As of 2026-11-30`); when it cannot, one more per setting. Only row security's own `x.tenant` and `x.cross` are spliced, and only a uuid-like value (`[A-Za-z0-9_.:-]`, at most 128); any other setting a provider adds (it may carry a token), a value outside the screen, and PGlite send the `BEGIN`, then `select set_config($1, $2, true)` bound. A failure in either half rolls the transaction back and reaches the caller as any statement's. The spliced text goes on the wire only: the framework's spans, `db.statement` text, error excerpts and logs show `BEGIN; select set_config($1, $2, true)`, the values in `db.statement.values` as before. Postgres's own `log_statement` logs the wire text, and `pg_stat_activity.query` shows it to a role with `pg_read_all_stats`, the tenant id included: with statement logging on, the id is in the server's log (it was a bound parameter there before, logged per `log_parameter_max_length`) |
| bare statements | a statement sent outside a transaction while a tenant is set: framed as `BEGIN …; select set_config(…)` (one), the statement, `COMMIT` — three where it was four, where the settings ride the `BEGIN`; on PGlite or with a value outside the screen, `BEGIN`, a `set_config` per setting, the statement, `COMMIT`, as before. Sent alone, unframed, only when the typed repository generated it (a `findMany`, `findById`, … of an entity: raw `sql`, a report, a hand-written join is framed always) and provably no tenant table is read: a plain `select`, every table it names in the catalog's reading with row security off, only pure built-in calls (`count`, `lower`, `coalesce`, … — `current_setting`, `query_to_xml`, `ts_stat`, any app or qualified call is framed), ASCII only, no app cast or operator written in SQL and no app domain with a CHECK anywhere in the schema (each runs code the text need not spell: `nullif(a, b)` compares through `=`, so while one exists every bare statement is framed), and no word naming a table with row security on, a view or an app function. The reading is the catalog's, as the serving role, kept current: every `migrate()`/`rollback()` sends `NOTIFY x_schema_changed` with each migration's commit, and a serving process drops its reading when the notification arrives (framing everything) and reads again; the boot never waits for a reading, framing everything until the first lands, and a LISTEN that cannot be set up serves with everything framed. A migration outside a transaction announces after each statement, and a failed one announces too. The announcement is `NOTIFY`, a command no function privilege gates, so a migrator always may send it; a notification queue Postgres finds full fails a migration in a transaction at its commit, loudly, and it applies again once the queue drains; after a statement that committed on its own (`create database`, a concurrent index) the unsent announcement is logged (`db.schema_change_unannounced`) and the migration goes on to its ledger row. A role, database or connection that presets `x.tenant` or `x.cross` (`alter role … set x.tenant`) opens no table: every bare statement is framed. A provider setting other than `x.tenant`/`x.cross` (a `search_path`, …) frames every bare statement: skipping it could change the answer. A session's temporary relation is never judged open: one in the catalog's reading is guarded, and once a statement that may create one goes through the client, bare or on a connection a transaction pinned, it never skips the framing again: anything naming `temp`, a `call`, a `do` block, a `set` (not `set local`) or `reset`, DDL, and in raw `sql` a call off the built-ins known to change no session (an app function, `set_config`, a schema-qualified call), and any call of a name the app also defines (an overload such as `lower(integer)`, judged against the catalog's reading). The first one logs `db.row_security_skip_ended` with its `cause`, a name and never the statement: from there on each bare read is three messages in place of one, until the process restarts. A trigger a write fires is not read: one that creates a temporary relation named like an open table makes that session's bare reads of it answer no row until a restart, never another tenant's. A bare read in the milliseconds between a migration's commit and that notification still uses the old reading; a table given row security in that window answers it no row, never another tenant's. **Enabled row security on an existing table, or set `x.tenant`/`x.cross` on a role or database, outside `x db migrate` (a hand `psql`)? Restart the serving roles: a reading is changed only by an announcement. Until the restart a bare read of that table goes unframed: it answers no row, or, with a preset tenant added by hand too, that tenant's rows.** Behind a transaction-mode pooler (`DATABASE_POOLER=transaction`), where a LISTEN hears nothing, the reading is never used and every bare statement is framed. A write, a CTE, `select … for update`, `select 1`, a table created after the reading: framed (`As of 2026-11-30`) |
| what `x exercise` counts | the embedded pass sends no setting, so its `statements` leave the framing out: the report says so (`statementsCounted`). Served on Postgres, add 2 per framed bare statement; where the settings cannot ride the `BEGIN` (PGlite, a value outside the screen), 2 plus one per setting, and one per setting to each transaction |
| who is subject | a role that is `nosuperuser nobypassrls` and owns no table. Anything else is `X_DB_ROW_SECURITY_BYPASSED` at boot. The migrator (`bypassrls`) owns the tables, so a backfill still sees every row |
| limits | catches forgetting, not hostile SQL already in the process: a raw `set_config('x.cross', 'on', true)` lifts it. Another actor, or `crossTenant()`, inside an open transaction does not reach it — its settings were fixed at `BEGIN`. So its insert for another tenant is refused, and its read or update does not find that tenant's rows. Open the tenant's transaction outermost. A nested `withTransaction` there is an error in the log, once for each place (`db.transaction.tenant_changed`, `As of 2027-01`), and refused from 34.0.0 on with `X_DB_TENANT_CHANGED`; a bare statement is not noticed |

## Testing denials

Generated with the primitive, fails until filled in:

```ts
// contract test — generated as a scaffold with the action
import { type Action, t } from '@ultimat3/action';
import { testActor } from '@ultimat3/policy';
import { contractTest, expect } from '@ultimat3/testing';

const PostView = t.object({ id: t.uuid, orgId: t.uuid, title: t.string });
const PublishPostInput = t.object({ postId: t.uuid });
declare const publishPost: Action<typeof PublishPostInput, typeof PostView>;
declare const postId: string;

// Named here because this file does not boot the app; at boot `defineApi` stamps the same name.
const target = publishPost.named('publishPost');

// Holds the grant, wrong org: a denial here is the policy deciding, not the permission check.
const outsider = testActor('outsider', {
  orgId: '00000000-0000-4000-8000-000000000009',
  permissions: ['post:publish'],
}).actor;

contractTest('publishPost denies a foreign org', async () => {
  const denied = await target.as(outsider, { postId }).catch((error: unknown) => error);
  expect(denied).toBeUltimateError('X_FORBIDDEN');
});
```

| Test type | Asserts about authz |
|---|---|
| `x test unit` | policy predicates in isolation — pure logic, no DB |
| `x test contract` | one denial per policy branch, plus the MCP tool + OpenAPI shape |
| `x test live` | a policy-failing row is **never delivered**, including after a reconnect delta |
| `x test job` | a revoked actor fails the job instead of skipping the step |

Fixtures are deterministic: `seed('two-orgs')` produces identical rows and identical UUIDs every run, so a denial test cannot pass by accident.

## Why it is shaped this way

> **Two authz systems is how every Meteor-like framework died.** Meteor had `allow`/`deny` rules for the client sync path and plain method bodies for the server path; the two drifted, and the drift *was* the security model. Anything that lets an agent expose data through a second door — a "public" MCP tool, an "internal" RPC, a sync rule table — is a rejected design, not a config option.

Designs this rejects, permanently:

| Rejected | Why |
|---|---|
| A sync/subscription rule table separate from server authz | the two drift; the drift is the vulnerability |
| MCP-specific permissions, "trusted tool" mode, agent service accounts | an agent must never exceed the human it acts for |
| An "internal" RPC surface that skips `policy` | a second door, and the one no one audits |
| GraphQL | a second schema language **and** a second authz surface, per resolver |
| Row-level security as the only mechanism | policy must also run for jobs and MCP calls, where no DB session carries the actor |
| Authorization inside `handle` | unreachable from the live-query and MCP paths, so it silently protects one door of four |

Source: [`docs/idea/02-primitives.md`](https://github.com/developerz-ai/ultimate/blob/main/docs/idea/02-primitives.md), [`docs/idea/09-ai-first.md`](https://github.com/developerz-ai/ultimate/blob/main/docs/idea/09-ai-first.md). Related: [Actions](Actions), [Queries and live queries](Queries-And-Live-Queries), [MCP and AI](MCP-And-AI), [Error codes](Error-Codes).
