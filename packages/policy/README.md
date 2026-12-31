# @ultimat3/policy 🔐

**One authz system.** Two authz systems — one for HTTP, one for "the API", one for
jobs — is how every Meteor-shaped framework died: the surfaces drift, one of them is
wrong, and nobody finds out until it is a CVE. This package exists so a second one is
never necessary. Every MCP tool, live query, job and route resolves the *same* policy
object through the *same* `evaluate()`.

`bun add @ultimat3/policy` · guide: [Policies And Authz](https://github.com/developerz-ai/ultimate/wiki/Policies-And-Authz)

```ts
import { action, t } from '@ultimat3/action';
import { type Actor } from '@ultimat3/core';
import { can } from '@ultimat3/policy';

declare function ownsPost(actor: Actor | null, postId: string): boolean;

export const publishPost = action({
  input: t.object({ postId: t.uuid }),
  output: t.object({ id: t.uuid, orgId: t.uuid, title: t.string }),
  policy: can<{ postId: string }>('post:publish', ({ input, actor }) => ownsPost(actor, input.postId)),
  handle: ({ input, ctx }) => ctx.posts.publish(input.postId),
});
```

**No exception, as of 1.3.0.** `@ultimat3/auth`'s `requireRole()` / `requireScope()` used to gate
*routes* on the ambient actor without evaluating a policy; they are deleted. They were documented
here as "one honest exception" and had **zero callers** in the framework or in either tracked app —
a sanctioned second door nobody walked through, whose own documentation admitted that a route
gated that way is invisible to `x policy list`, to `framework.manifest.json` and to `openapi.json`.
Gate a route with a `Policy`: `can('admin:access')`, which every introspection surface can read.
`requireActor()` and `currentActor()` remain — those assert *authentication*, which is what
`@ultimat3/auth` produces.

## Shape

A policy is a pure `(input, actor, row, ctx) => PolicyDecision`.

```ts
type PolicyDecision =
  | { allowed: true }
  | { allowed: false; reason: string; code: string };
```

`reason` is always **safe to log** (it names permissions, never row data) and useful
to an agent: `actor lacks post:publish` and `post:publish predicate returned false`
are different problems with different fixes.

## One predicate signature, every surface

```ts
import { type Actor } from '@ultimat3/policy';
import { type Ctx } from '@ultimat3/core';

interface PolicyArgs<I = unknown, R = unknown> {
  input: I;
  actor: Actor | null;
  row: R | null; // required — `null` means "this rule decides on input alone"
  ctx?: Ctx;
}
```

A predicate is written once and is correct in an HTTP route, a job, an MCP tool and a
live query's per-row gate:

```ts
// decides on input alone — `row` is null
import { can } from '@ultimat3/policy';

type Post = { readonly id: string; readonly orgId: string; readonly title: string; readonly authorId: string };

can<{ orgId: string }>('post:create', ({ actor, input }) => actor?.orgId === input.orgId);

// decides about a row the surface already loaded
can<{ postId: string }, Post>('post:publish', ({ actor, row }) => row?.authorId === actor?.id);
```

`row` is required and nullable, not optional. An optional field is how the two shapes
drifted apart the first time: the realtime row gate nested the row inside `input`, so a
row rule and an input rule received different objects and nothing caught it.

Callers have it easier — `EvaluateArgs.row` **is** optional, and `evaluate()` normalises a
missing row to `null`. A surface that has no row passes `{ input, actor, ctx }` unchanged.

## Combinators

| Builder | Behaviour |
|---|---|
| `can(p, predicate?)` | permission first, then the row-level predicate |
| `canActor(p, predicate)` | `can(p, pred)` whose predicate reads only `{ actor, ctx }`, so it is decided **before the input parse** |
| `canInput(p, predicate)` | `can(p, pred)` whose predicate reads `{ actor, input, ctx }` and is handed **no row**: a live read whose rule holds nothing else, and no `scoped()`, asks it per read, not per row |
| `signedIn()` | any person signed in, no permission asked: the policy for somebody who holds none, whom `mfa.requiredFor` holds back. Nobody is `X_UNAUTHENTICATED`, an agent or a service `X_FORBIDDEN`. Decided before the input parse (`As of 2026-12`). In a trace: `kind: 'permission'`, the label `signed-in` and no permission listed |
| `allow()` / `deny(reason)` | terminal; `allow()` is how "public" is said out loud |
| `and(...)` | first denial wins, its reason is the reason; **no clauses is `X_POLICY_CLAUSE_EMPTY`** |
| `or(...)` | first allowance wins; otherwise the last denial — except one carrying `X_UNAUTHENTICATED`, or one from a predicate that gave no answer, which outranks a later one. A clause that throws does not stop the next (`As of 2026-12`): an error is raised only when no clause allows, the first that is not about the row (`isAboutRow`), else the first. **No clauses is `X_POLICY_CLAUSE_EMPTY`** |
| `not(p)` | inverts — except `X_UNAUTHENTICATED` and a predicate that gave no answer (a Promise, `undefined`, `1`), which propagate unchanged |

`not()` never turns "there is no actor" into an allow. `can()` denies a null actor with
`X_UNAUTHENTICATED`, and inverting that would make `not(can('order:internal'))` — the natural
simplification of `and(can('order:read'), not(can('order:internal')))` — a public door into the
internal one. `or()` is what makes that true of a whole TREE rather than only of `not`'s direct
child: it used to report the LAST denial, so `not(or(can('order:internal'), deny('read-only mode')))`
**allowed an anonymous caller** — `deny`'s `X_FORBIDDEN` had overwritten the code `not()` had to
recognise.

`not()` never turns a broken predicate into an allow either (`As of 2026-12`). `not(can('post:read',
async ({ row }) => row.banned))` got a Promise, denied it, and inverted the denial: every banned actor
was let in. Such a denial is now marked and propagates through `not`, `or` and `and` in any nesting,
on the before-input gate and per row in `evaluateEach`; a hand-built `Policy` whose `run()` returns no
decision is held to the same rule. The rule is named once per process by a `log.record` warning,
`policy.predicate_non_answer` (`rule`, `returned`, `cause`, `fix`), and `explain()` names the clause.

`and()` and `or()` refuse an empty clause list at the call that builds them. Nobody writes `and()`;
they write `and(...requiredCaps.map(can))` over a config-driven list that filters to nothing — and
an empty `and()` found nothing to deny and **allowed everyone, anonymous callers included**, on all
four surfaces, with no diagnostic beyond a label reading `and()`. `allow('public')` and
`deny('<reason>')` are the explicit spellings, so the refusal costs you nothing you cannot say
another way.

`policy.permissions` (or `policyPermissions(policy)`) is the flattened, deduped, sorted list of
every permission a tree references, `not()` clauses included. It is what a compliance report has
to read: `label` renders a composite as `and(post:publish, org:administer)`, which is a sentence,
never a permission.

`admitsAnonymous(policy)` is the other derived question `As of 2026-08`, and it is a **walk, not a
root read**:
whether an anonymous caller can be allowed at all. `policy.kind === 'allow'` is the read it
replaces, and it answered "needs a session" for `or(allow(), can('x:y'))` — so an HTTP route 401'd
a caller the policy itself allows, while the same policy over MCP or a job let that caller in.

```ts
import { admitsAnonymous, allow, and, can, not, or } from '@ultimat3/policy';

admitsAnonymous(or(allow('public'), can('post:publish'))); // true
admitsAnonymous(and(allow('public'), can('post:publish'))); // false
admitsAnonymous(not(can('order:internal'))); // false — X_UNAUTHENTICATED propagates
```

It is **exact for an anonymous caller, not a heuristic**: with `actor === null`, `can()`
short-circuits on the actor check before its predicate runs and `allow()`/`deny()` ignore their
arguments, so no predicate is ever consulted and the tree alone decides. `true` never means
"unguarded" — it says only that a 401 before the handler is wrong; the surface still calls
`enforce()`. `@ultimat3/action` and `@ultimat3/query` derive `RouteMeta.auth` from it.

## `canActor` — a predicate over the actor alone

`canActor(permission, ({ actor, ctx }) => …)` (`As of 2026-11`) is `can(p, pred)` whose predicate
is TYPED to read only who is asking. Its args are `ActorPolicyArgs`: no `input`, no `row` — reading
either is a type error, and at run time the object it gets has neither key. `actor` is `Actor`,
never `null`: the permission check refused a null actor first.

```ts
import { type Actor } from '@ultimat3/core';
import { canActor, denied } from '@ultimat3/policy';

declare function isSession(actor: Actor): boolean;

export const sessionOnly = canActor('org:read', ({ actor }) =>
  isSession(actor) ? true : denied('needs a signed-in session', 'X_APP_SESSION_ONLY'),
);
```

What it buys: `decideBeforeInput` runs the predicate, so its exact `denied(…)` — reason and code —
is the before-input decision (the 403 before the 400), and a guard can prove "refused whatever the
input is" by asking it, not by probing inputs. A `can(p, pred)` clause stays undecided before the
input for an actor holding `p`: its predicate may read the input.

| Question | Answer |
|---|---|
| Semantics once it passes | identical to a passing `can(p, pred)`: not an unconditional allow, every other clause still applies. `and`/`or`/`not` combine it as they combine `can()`; only the time of decision moves |
| Null actor | `X_UNAUTHENTICATED`, before the predicate — `admitsAnonymous` answers `false`, as for `can()` |
| Introspection | `kind: 'permission'`, `label` and `permissions` the permission's, exactly `can()`'s: manifests, `x policy list`, the `policies_list` tool and grant reports read it as the permission clause it is. No new `PolicyKind`, so no exhaustive switch over kinds breaks |
| Async | not allowed — a predicate is synchronous; a returned Promise is neither `true` nor a decision and denies |
| A throwing predicate | before input: undecided, so the full evaluation runs it again and its throw propagates there, only if that evaluation reaches the clause. Never a throw before the parse that the evaluation after it would not raise |
| Rows, scopes, `evaluateEach` | ignores the row: the same answer for every row of a list. `scoped(canActor(…), scope)` projects only the scope |

## `canInput` — a predicate over the actor and the input

`canInput(permission, ({ actor, input, ctx }) => …)` (`As of 2026-12`) is `can(p, pred)` whose predicate
has no `row`, in its type (`InputPolicyArgs`) and at run time: "the org in the URL is mine". Decided after
the parse, with `can()`'s label, permission check and denial. What it buys is on a `live: true` query:
a `can(p, pred)` predicate may look at the row, so such a read asks it about each one and cuts a page from
its whole window. A rule of `canInput()`, `canActor()` and `can(permission)` alone is asked for the read, and a
page reads the rows it serves. Under `scoped()`, or with one `can()` predicate beside it, it is asked per row.

## Scope — the rule's SQL projection

`scoped(policy, scope)` (`As of 2026-11`) attaches `scope(actor) → where` to a policy: the
predicate a read hands the database, in the entity chain's shape, so the visible rows arrive as ONE
statement's page — not a JS filter over an over-fetch that leaves a viewer with many hidden rows a
short page. One definition, two projections. The policy decides exactly as before; the JS rule stays
the authority and still runs on every row returned.

```ts
import type { Actor } from '@ultimat3/core';
import { can, policyScope, scoped } from '@ultimat3/policy';

declare const actor: Actor | null;
const postRule = can('post:read');

export const seePost = scoped(postRule, (actor) =>
  actor === null
    ? [{ column: 'audience', op: 'eq', value: 'public' }]
    : [
        {
          or: [
            { column: 'authorId', op: 'eq', value: actor.id },
            { column: 'audience', op: 'eq', value: 'public' },
            {
              and: [
                { column: 'audience', op: 'eq', value: 'friends' },
                {
                  via: { column: 'authorId', entity: 'friendships', target: 'friendId' },
                  where: [{ column: 'userId', op: 'eq', value: actor.id }],
                },
              ],
            },
          ],
        },
      ],
);
policyScope(seePost, actor); // the tree, frozen at every depth, or `undefined` for none
```

| Node (`ScopeNode`) | Means |
|---|---|
| `{ column, op, value? }` | a condition. `op` is one of `eq neq in gt gte lt lte is-null is-not-null` |
| `{ or: [...] }` | any member holds; `[]` holds for no row |
| `{ and: [...] }` | every member holds — an `or` arm that needs two conditions |
| `{ via: { column, entity, target }, where: [...] }` | `column in (select target from entity where …)`: `entity` by name, its tenant and soft delete applied inside |

| `policyScope` answers | Means |
|---|---|
| `undefined` | no scope declared: nothing is handed down |
| `[]` | every row (an admin) — an empty conjunction |
| `[…]` | every top-level node must hold. At most four levels deep (`X_ENTITY_PREDICATE_NODE_INVALID`) |

- **One statement.** A repository read takes the tree with `@ultimat3/entity`'s
  `.andWhereNode(node)`; a `query` read composes it and hands it to the provider on
  `RowWindow.nodes`. A `via` is a subselect, never a second round trip.
- **Refused, never guessed** (`X_QUERY_SCOPE_UNCOMPOSABLE`): an `or`/`via` scope on a LIVE read (the
  matcher patches a flat shape) and a `via` over `from()` given a list of rows.
- **A `via` cannot cross tenants.** Its subselect is planned through the target's own tenant guard;
  an untenanted target behind a tenanted source must declare `shared:` or `global:` (`X_TENANCY_UNSCOPED`).
- **`scopedFix(rule)`** is the edit a warning prints for a rule whose scope is missing: `[]` for whoever a
  clause of the rule admits to every row, by its permission, and `() => []` where an `allow()` admits all. A clause with a scope of its own is not read:
  whom that narrows cannot be told from outside, so the line leaves `<permission>` for you to name.
- **`isAboutRow(error)`** says whether an error a rule threw is about the row it was asked about (a closed
  list). `@ultimat3/query` leaves out a row for such a one and fails the read for any other. It fails too
  when the rule threw on more of the rows it was asked about than it let through, so with none let
  through every such error fails it (`RowTally`). `evaluateEach` leaves out nothing: a throw propagates.
- **`and()` keeps its clauses' scopes**, joined (`As of 2026-12`): all must hold. `or()` and `not()`
  carry none, a clause's scope not being the scope of the whole: a read under one logs
  `policy.scope_discarded`, once per such clause, naming the read. Scope the outermost policy; beside a scoped clause of an `and()`,
  scope that clause in its place, or the one scope would stand for both.
- **A comparison with no value admits no row**, but under `neq` (`As of 2026-12`).
  `value: actor?.orgId` is `undefined` for an actor in no org; `policyScope` hands it down as
  `{ op: 'in', value: [] }`, no row to the database, to a list and to a live screen alike, and drops an
  `undefined` from an `in` list. Under any other operator a list is one value, of a JSON column: with an
  `undefined` in it, at any depth, no row. A `neq` still admits every row that has a value, on every read, and logs
  `policy.scope_no_value` once per policy: the next major admits none. `null` is a value, compared as SQL compares it.
- **One shape a node**: a condition, an `or`, an `and` or a `via` (`As of 2026-12`). Two in one node compile, and
  only one was read, so it is `X_POLICY_PREDICATE_NON_ANSWER`: `{ and: [{ column, op, value }, { or: [ … ] }] }`.
- **Not tenancy.** Tenant isolation is the entity layer's (`where({ orgId })`, the tenancy guard);
  a scope narrows what one actor sees inside it and never replaces it.
- A scope that disagrees with its rule on the exercise seed is to be a finding
  (`X_POLICY_SCOPE_MISMATCH`, registered with its raiser).

## Four surfaces, four adapters, one rule

`surfaces.ts` is the proof. Each adapter evaluates and maps a denial to that surface's
error shape; allowed returns `undefined`. The barrel exports `enforceHttp` and
`enforce(surface, policy, args)`; the live, job and MCP adapters are reached through `enforce` only
(off `.` since 31.0.0).

| Adapter | Denial shape |
|---|---|
| `enforceHttp` | RFC-9457 fields, and the status its code means: `401` for `X_UNAUTHENTICATED` (no actor), `403` for every other denial. The title is the code's registered one |
| `enforceLive` | close frame `4403` |
| `enforceJob` | `failed`, `retryable: false` — the answer will not change on retry |
| `enforceMcp` | `isError: true` with readable text |

Adding a fifth surface means adding an adapter here **and nothing else**.

`assertAllowed(policy, args)` is the throwing form, and it throws the code the DECISION carries:
`X_UNAUTHENTICATED` for no actor, `X_FORBIDDEN` for an actor who may not, and the code a predicate
chose with `denied(reason, code)` otherwise (`denialError`, a `PolicyDenialError` for a code this
package does not own).

A predicate — `can(p, fn)` or `definePolicy`'s `check` — allows only by returning `true` or an
`{ allowed: true }` decision. `false` denies, and so does anything that is neither a boolean nor a
decision (`undefined` from a forgotten `return`, `1`, `{ allowed: 'yes' }`): with `check` under
the declared `deny` key, with `can()` as `<permission> predicate returned neither a boolean nor a
decision`. Never a bare `TypeError`, never an allow, and never inverted by `not()`.

`enforce(surface, policy, args)` dispatches over that table with `Object.hasOwn`, and a surface
with no adapter is `X_POLICY_SURFACE_UNKNOWN`. Not a formality: the table is an object literal, so
it inherits `Object.prototype` — `enforce('valueOf' as Surface, …)` used to call
`Object.prototype.valueOf` with the table as its receiver and return a truthy value, so an authz
dispatch failed **closed with a `SurfaceDenial` no caller could read**.

## One guard for action and query

`guardPrimitive(kind, policy, subject, surface)` is the gate `@ultimat3/action` and
`@ultimat3/query` both run — siblings at tier 3 that cannot share a file, so it lives here.

```ts
import type { Actor } from '@ultimat3/core';
import { can, guardPrimitive } from '@ultimat3/policy';

declare const actor: Actor | null;
const refused = guardPrimitive(
  'query',
  can('post:read'),
  { stage: 'actor', name: 'postFeed', actor },
  'mcp',
);
// `@ultimat3/query` throws its own class from the answer: `new QueryDeniedError(refused)`.
if (refused !== undefined) console.log(refused.code, refused.reason);
```

| Field | Meaning |
|---|---|
| `kind` | `'action'` or `'query'` — picks the surface table |
| `subject.stage` | `'actor'`: before the input parse, only `can()`/`canActor()`/`allow()`/`deny()` decide, undecided passes · `'input'`: the full evaluation, with `input` and the loaded `row` |
| `surface` | where the primitive ran: action `server · http · mcp · job`, query `server · http · mcp · live` |
| returns | `undefined` to proceed, or `{ kind, name, surface, code, reason, denial }` |

`PRIMITIVE_POLICY_SURFACES` is the surface rule as data: `server` is judged as `job`, `mcp` as
`mcp` for **both** primitives (a read was judged as `job` until v31). A surface the primitive does
not run on is `X_POLICY_SURFACE_UNKNOWN`, never a decision. `denialCode(denial)` /
`denialReason(denial)` read any `SurfaceDenial` back as one code and one reason — the MCP text
without its `<code>: ` prefix.

## Permissions and roles

`definePermissions(['post:publish', ...])` gives a typed set; augmenting
`PermissionRegistry` (which `x g policy` generates) makes a typo a compile error, and
`can()` throws `X_PERMISSION_UNKNOWN` at declaration time either way. Roles are sugar:
`defineRoles({ owner: { grants: ['post:delete'], inherits: ['editor'] } })` expands
depth-first to a flat set, cycles included. `post:*` and `*` are supported. A wildcard reaches
its PREFIX and nothing beside it: `billing:invoice:*` grants `billing:invoice:read`, never
`billing:refund:issue` (`@ultimat3/core`'s `grantCovers`, the one reading `auth` shares).

`defineRoles()` **merges** into the app's one role map. A second call in a new feature folder
adds roles; it never deletes the first module's. A role two modules define *differently* is
`X_ROLE_REDEFINED`, naming both declaration sites — and an identical re-declaration is a no-op,
so `defineRoles({ ...roleDefinitions(), … })` stays legal.

`permissionDeclarationSites()` answers where each permission was declared — one stack frame per
distinct `definePermissions()` call. `x verify`'s `policy` step reads it to refuse an app rule
whose permission only a package declared (`X_PERMISSION_BORROWED`: `defineAdmin()` declares
`<entity>:read|write|delete`, and a process that never mounts the admin does not).

The flattened grant set is memoised per actor and invalidated the moment the role map changes.
It is keyed on the actor object, so it lives exactly as long as the request does: `@ultimat3/auth`
re-reads the user row every request, and a revoked role takes effect on the next one.

## Many rows — `evaluateEach`

```ts
import type { Actor } from '@ultimat3/core';
import { can, evaluateEach } from '@ultimat3/policy';

interface Post {
  readonly authorId: string;
}
declare const actor: Actor | null;
declare const rows: readonly Post[];

const ownPost = can<unknown, Post>('post:edit', ({ actor, row }) => row?.authorId === actor?.id);
// One evaluation per row, in row order; one `policy.decision` event each.
export const allowed = evaluateEach(ownPost, { input: {}, actor, rows }, { surface: 'job' })
  .map((evaluation, index) => (evaluation.allowed ? rows[index] : undefined))
  .filter((row) => row !== undefined);
```

`evaluate(policy, { …, onRowRead })` calls `onRowRead` when the rule is heard to read `row`: for a warning,
since a function may look at the property unheard. `decidesWithoutRow(policy)` is the answer to go by: no
part of the rule is ever handed a row, known by how it was built (`allow()`, `deny()`, `can(permission)`,
`canActor()`, `canInput()`, and `and`/`or`/`not` of those; a `scoped()` rule by the one it wraps, as it is then). `@ultimat3/query` asks every other rule, and any rule under `scoped()`, about each row of a live read.

`evaluate()` once per row, in row order: one `PolicyEvaluation` and one `policy.decision` event
each — never one verdict standing for the batch. A predicate that throws propagates, so a caller
gets no list rather than a partial one. `@ultimat3/action`'s `decide(rows)` is built on it; what to
do with the denied rows is the caller's, not this package's.

## Traces

`evaluate()` returns a depth-first trace naming the clause that decided. `/_x` renders
it, `explain()` logs one line, and `policyMatrix()` turns actors × policy into an
assert-ready table:

```
owner   allow
editor  deny   post:read predicate returned false
viewer  deny   actor lacks post:publish
```

Building it is opt-in: on outside production, and in production only while a `policy.decision`
subscriber is listening. A live query evaluates policy per subscriber on every change event, so an unread
`TraceEntry[]` per evaluation is real allocation on the busiest path there is. Force it with
`evaluate(policy, args, { trace: true })`.

## The decision log

```ts
import { subscribe } from '@ultimat3/core';

// { label, allowed, code, reason, actorId, actorKind, orgId, surface, deciding }
export const stopAudit = subscribe('policy.decision', ({ payload }) => {
  void payload.label;
});
```

`As of 2026-11` (v31): every evaluation is one `policy.decision` event on core's instrumentation
bus (`PolicyDecisionEvent`, re-exported here). Nothing is built until something subscribes, it is
emitted from **one place** — inside `evaluate()`, so a fifth surface inherits it — and it records
the **allow** as well as the denial, which is the half an access review actually asks for. It never
carries `row` or `input`: `reason` is safe to log by construction, and the event inherits that
guarantee. Every subscriber hears it — there is no slot to replace. A subscriber's throw is
contained by the bus, as on every event: an observer is not an authorization input, so it can
neither deny nor break the evaluation.

## Errors

`X_FORBIDDEN` · `X_POLICY_MISSING` · `X_PERMISSION_UNKNOWN` · `X_POLICY_SURFACE_UNKNOWN` ·
`X_ROLE_REDEFINED`

A missing policy is a **type** error, not a throw: `ActionDef.policy` is required, so an action
without one does not compile. `policyMissing()` stays for a declaration site that cannot say it
in a type — a config-driven route table, a policy resolved by name.

### Error classes

Every error class `src/index.ts` exports, for `instanceof` inside one process. Across a wire or
a job boundary the class is gone and the `code` is what survives — match on that.

| Class | Code | Declared in |
|---|---|---|
| `PolicyError` | any `PolicyErrorCode` | `src/errors.ts` |

## Boundaries

Tier 2. Imports `@ultimat3/core` only. Surface error shapes are declared structurally
so this package never imports `@ultimat3/http` (sibling tier) or the tier-3/4 surfaces
that import it.
