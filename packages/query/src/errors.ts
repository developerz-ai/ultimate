/** Every failure @ultimat3/query can produce, one subclass per stable code. */
import {
  deniedCallerFix,
  registerErrorCodes,
  renderCauseValue,
  renderFixShellArg,
  UltimateError,
} from '@ultimat3/core';
import type { PrimitiveDenial, SurfaceDenial } from '@ultimat3/policy';
import type { ValidationIssue } from '@ultimat3/schema';
import { MAX_FOLLOWED } from './actor-moved';

// No `docs:` on the classes below.
// `UltimateError` fills it from `describeErrorCode(code).docs`, which is `@ultimat3/core`'s
// `errorDocsUrl` — one page per code, served by the docs site. The `https://ultimate.dev/errors/<code>` links this file built until 9.x answered
// 404, host included, on every read this package has ever refused.

// `CursorInvalidError` is core's and imported from there: core owns the cursor codec, so core
// owns `X_CURSOR_INVALID` and its one import path.

/** Titles for the framework-wide code table — every one of them owned by this package. */
const OWNED_TITLES: Readonly<Record<string, string>> = {
  X_CURSOR_VALUE_UNSUPPORTED: 'a sort value cannot be carried in a cursor',
  X_MATCHER_UNSUPPORTED: 'live query shape cannot be patched incrementally',
  X_QUERY_CACHE_TTL_INVALID: 'a query declares a cache ttlMs no tier can hold',
  X_QUERY_COLUMN_UNSELECTED: 'a read filters or sorts on a column its rows do not carry',
  X_QUERY_DEPRECATION_INVALID: 'a query declares a deprecation whose dates cannot be rendered',
  X_QUERY_DUPLICATE: 'two queries are registered under one name',
  X_QUERY_FOREIGN: 'a value that is not a query was projected as one',
  X_QUERY_INPUT_UNENCODABLE: 'a query input cannot be carried in a query string',
  X_QUERY_NOT_PAGEABLE: 'a read returned rows with no id, so a cursor cannot name a position',
  X_QUERY_POLICY_MISSING: 'a query was registered without a policy',
  X_QUERY_SUBSCRIBES_DRIFT: 'a live query subscribes to a relation its own sql never reads',
  X_QUERY_SUBSCRIBES_INVALID: 'a query declares subscribed relations no live read can use',
  X_QUERY_UNREGISTERED: 'a query was used before it was registered',
  X_QUERY_SINGLE_INVALID: 'a query declares single: as something other than a boolean',
  X_QUERY_AUDIT_SINK_MISSING: 'a query declares audit: true and no audit sink is installed',
  X_QUERY_AUDIT_SINK_FAILED:
    'an audited read was refused because the audit sink rejected its record',
  X_QUERY_DOWNLOAD_INVALID: 'a query declares a download it cannot serve',
  X_QUERY_DOWNLOAD_ONLY: 'rows were asked of a query that answers a file',
  X_QUERY_DOWNLOAD_TOKEN_INVALID: 'a download URL carries a token this app did not mint for it',
  X_QUERY_DOWNLOAD_TOKEN_EXPIRED: 'a download URL is past its expiry',
  X_QUERY_HTTP_PATH_INVALID: "a query's pinned http.path is not a valid path template",
  X_QUERY_ETAG_INVALID: 'etag: true on a read that has its own validator',
  X_QUERY_TIMEOUT_INVALID: 'a read declares a timeoutMs that is not a whole positive number of ms',
  X_QUERY_MAX_PAGE_INVALID: 'a query declares a maxPage no page bound can hold',
  X_QUERY_SCOPE_UNCOMPOSABLE:
    'a scoped policy guards a read whose source cannot take its predicate',
  X_LIVE_ORDER_COLLATION:
    'a live query is ordered by a text column the matcher cannot order as Postgres does',
  X_QUERY_LIVE_UNBOUNDED: 'a live query declares no limit, so its window is the whole table',
  // Retired, and raised by nothing: an undeclared input key is refused as `X_INPUT_INVALID`
  // (#1281). Kept registered, because a shipped code is forever: a log line from an older build
  // still resolves through `x errors explain`.
  X_INPUT_UNKNOWN_KEY:
    'retired in 32.0.0 (an undeclared input key is refused as X_INPUT_INVALID): an input carried a key its schema does not declare',
};

/**
 * Codes another package owns that this one only throws. `X_INPUT_INVALID` describes an action's
 * job — enforcing an input schema — and `X_NOT_FOUND` is `@ultimat3/entity`'s "no row for that
 * id", which a `single: true` read answers over HTTP. The owner declares the title and query never
 * re-declares it: two copies of a title are two titles, one of which is stale. `X_RPC_FAILED` left this list in
 * 21.0.0: the typed read client's wire failures are `@ultimat3/core`'s `clientTransport`'s now.
 */
// `X_CONTRACT_*`: the exercise assertion `contract-test.ts` runs, a twin of action's (`exercise.ts`).
export const QUERY_BORROWED_ERROR_CODES = [
  'X_INPUT_INVALID',
  'X_NOT_FOUND',
  'X_CONTRACT_DRIFT',
  'X_CONTRACT_DEFECT',
  'X_CONTRACT_EXERCISE_UNREACHED',
  'X_CONTRACT_EXERCISE_UNDECLARED',
] as const;

// One unconditional call: a presence guard would turn "another package claims one of these codes"
// from an X_ERROR_CODE_DUPLICATE at import into whichever module loaded first deciding the title.
registerErrorCodes(
  Object.fromEntries(Object.entries(OWNED_TITLES).map(([code, title]) => [code, { title }])),
  { owner: 'framework' },
);

/**
 * An authz denial from `guardQuery()`. The code and reason come from the policy
 * decision — this package never invents an authz code — and the surface-shaped
 * denial rides along so a live socket can close with 4403 rather than a 403 body.
 */
export class QueryDeniedError extends UltimateError {
  readonly denial: SurfaceDenial;

  /**
   * Built from `guardPrimitive`'s answer, which already read the code and the reason out of the
   * surface shape — a type-only import, so the browser-reachable error module pulls in no policy.
   */
  constructor(refused: PrimitiveDenial<'query'>) {
    super({
      code: refused.code,
      cause: `${refused.name} denied: ${refused.reason}`,
      fix: `x policy explain ${renderFixShellArg(refused.name, '<permission>')} --input '<the request input as JSON>' --json   # shows which clause decided and why; --input decides a predicate that reads the request`,
      callerFix: deniedCallerFix(),
    });
    this.denial = refused.denial;
  }
}

/** Thrown when a read is used before `defineApi()` gave it a name. */
export class QueryUnregisteredError extends UltimateError {
  constructor() {
    super({
      code: 'X_QUERY_UNREGISTERED',
      cause: 'a query was used before it was registered, so it has no name',
      fix: "defineApi({ queries })   // in apps/<app>/api/index.ts, listing the query's module — the boot names it before serving reads",
    });
  }
}

/**
 * Thrown when a projection is handed something that never came out of `query()`.
 * The declaration is private to `read.ts`, so an object that merely looks like a
 * query has no `sql` to build and no policy to evaluate — refusing it here is how
 * "there is one read path" stays true at runtime, not just in the types.
 */
export class QueryForeignError extends UltimateError {
  constructor(name: string) {
    super({
      code: 'X_QUERY_FOREIGN',
      cause: `"${name === '' ? 'anonymous' : name}" is not a query built by query()`,
      fix: "export const name = query({ input, policy, sql })   // with query imported from '@ultimat3/query'",
    });
  }
}

/**
 * A read whose declared input cannot survive its own route. Thrown at `query()`, so the file that
 * wrote it is the file that fails.
 *
 * The `fix` names the three edits that exist, because which one applies depends on what the key
 * means: a structure belongs in an `action`'s JSON body, a filter can be flattened into scalar
 * keys, and an explicitly-null argument is spelled as an absent optional one.
 */
export class QueryInputUnencodableError extends UltimateError {
  constructor(offender: string) {
    super({
      code: 'X_QUERY_INPUT_UNENCODABLE',
      cause: `${offender}, and a read is served as GET /_x/query/<name> — a query string carries characters, not structures or nulls`,
      fix: '{ status: t.string, limit: t.number }   // flatten the key into scalar arguments, spell an absent value `.optional()` not `t.nullable(...)`, or declare an action() if it needs a JSON body',
    });
  }
}

/**
 * A `cache.ttlMs` no tier will accept, refused at `query()` — so the file that wrote it fails, and
 * not every read of that query for the life of the process.
 *
 * Every `CacheTier` refuses a non-positive or non-finite lease (`assertTtl`, `X_CACHE_TTL_INVALID`)
 * and the read path's only catch absorbs `X_CACHE_TOO_LARGE`, so `ttlMs: Infinity` used to make a
 * working read fail permanently with a cause naming a cache key. The value is a number the author
 * typed, so it is echoed: it is the one fact that repairs the line.
 *
 * The query has no name yet — `query()` runs before `registerQueries()` stamps one — which is why
 * the cause describes the declaration, exactly as `X_QUERY_INPUT_UNENCODABLE` does.
 */
export class QueryCacheTtlInvalidError extends UltimateError {
  constructor(ttlMs: number, field: 'ttlMs' | 'negativeTtlMs' = 'ttlMs') {
    super({
      code: 'X_QUERY_CACHE_TTL_INVALID',
      cause: `a query declares cache.${field} as ${ttlMs}, and every cache tier refuses a lease that is not positive and finite`,
      fix: `cache: { ${field}: ${field === 'ttlMs' ? '60_000' : '1_000'} }   // a positive whole number of milliseconds — or drop ${field} to take the default`,
      meta: { ttlMs, field },
    });
  }
}

export class QueryDuplicateError extends UltimateError {
  constructor(name: string) {
    super({
      code: 'X_QUERY_DUPLICATE',
      cause: `two queries are registered under the name "${name}"`,
      fix: 'x queries list --json   # query names are globally unique: rename one of the two exports',
    });
  }
}

/**
 * The `fix` pastes a PERMISSION and the `cause` names the query, and the two are not
 * interchangeable: `can()` takes `resource:verb` (`Permission` is `` `${string}:${string}` ``), so
 * the `can('${name}')` this used to emit did not compile, and `assertPermission` would refuse it
 * the moment the app declared its own set. The reader needs the query's name to find the file and
 * the permission's SHAPE to fill the argument — the same split `@ultimat3/policy`'s own
 * `policyMissing()` already makes. The public choice is `allow('public')`: `allow()` takes a label.
 */
export class QueryPolicyMissingError extends UltimateError {
  constructor(name: string) {
    super({
      code: 'X_QUERY_POLICY_MISSING',
      cause: `query "${name}" was registered without a policy`,
      fix: `policy: can('<resource>:<verb>')   // on the query() that exports "${name}" — a permission your definePermissions() call declares, never the query's own name — or policy: allow('public') to state that the read is public (allow() takes a label, never a permission)`,
    });
  }
}

/**
 * A `deprecated:` block whose dates cannot become the headers it promises. Refused where the
 * declaration is converted, so every projection that reads it refuses the same value — the mirror
 * of `@ultimat3/action`'s `X_ACTION_DEPRECATION_INVALID`, and for the same reason: a `Sunset`
 * header rendering `Invalid Date` is a contract statement no client can act on.
 */
export class QueryDeprecationInvalidError extends UltimateError {
  constructor(name: string, field: string, value: string) {
    super({
      code: 'X_QUERY_DEPRECATION_INVALID',
      cause: `query "${name}" declares deprecated.${field} as "${value}", which is not a date`,
      fix: `deprecated: { ${field}: '2026-12-31T23:59:59Z' }   // on ${name}: an ISO-8601 instant`,
      meta: { query: name, field, value },
    });
  }
}

/**
 * Thrown when a paged or live read hands back a row with no `id`. The id is the tiebreak that
 * makes the sort order total, so without one the position a cursor names is ambiguous — and the
 * old behaviour, `String(undefined)`, signed `"undefined"` into every cursor the read issued.
 */
export class QueryNotPageableError extends UltimateError {
  constructor(entity: string | undefined) {
    const subject = entity === undefined ? 'this read' : `"${entity}"`;
    super({
      code: 'X_QUERY_NOT_PAGEABLE',
      cause: `a row from ${subject} has no "id", so a cursor cannot name its position`,
      fix: `select({ id: true, … })   // return the primary key from the query's sql: db.${entity ?? 'rows'}.select(…)`,
    });
  }
}

/**
 * A sort key the cursor codec cannot carry, refused where the cursor is MINTED.
 *
 * Deliberately not `X_CURSOR_INVALID`: that code means "the cursor you sent is not one of ours",
 * and its fix — request the first page again — repairs nothing here. This is the read's own
 * `orderBy` naming a column whose values are objects, `NaN` or `±Infinity`, so the repair is one
 * edit to the declaration and no retry will ever help. `Date` and `bigint` are NOT in this set:
 * `cursor-value.ts` tags both and revives them, which is the whole reason it exists.
 *
 * The description says the SHAPE and never the value — a cursor's key is row data, and a `cause`
 * reaches the log index and the problem document alike.
 */
export class CursorValueUnsupportedError extends UltimateError {
  constructor(description: string) {
    super({
      code: 'X_CURSOR_VALUE_UNSUPPORTED',
      cause: `a sort key holds ${description}, which no cursor can carry`,
      fix: "orderBy('createdAt')   // or orderBy('id'): a scalar column — and project the composite value into the row instead",
    });
  }
}

/**
 * A `where()`, `compare()` or `orderBy()` on a column the provider's rows do not carry. Absent is
 * not "not equal": every row failed the filter and the read answered `[]` — a loader that selected
 * `slug` and `updatedAt` and filtered on `status` built a blog with no article in it, under a
 * green gate. Refused by name, because the repair is one edit to the loader's `select`.
 */
export class QueryColumnUnselectedError extends UltimateError {
  constructor(entity: string, column: string) {
    super({
      code: 'X_QUERY_COLUMN_UNSELECTED',
      cause: `the rows of "${entity}" carry no "${column}" column, so filtering or sorting on it matches nothing`,
      fix: 'db.posts.select({ slug: true, status: true, publishedAt: true })   // select it in the loader — or drop the filter the loader already applied',
      meta: { entity, column },
    });
  }
}

/** The honest fallback: the matcher refuses to guess rather than patch wrongly. */
export class MatcherUnsupportedError extends UltimateError {
  constructor(name: string, feature: string) {
    super({
      code: 'X_MATCHER_UNSUPPORTED',
      cause: `live query "${name}" uses ${feature}, which the incremental matcher cannot patch`,
      fix: 'live: false   // and poll — or reshape the query to equality filters + orderBy + limit',
    });
  }
}

/**
 * A `subscribes:` declaration that cannot mean anything, refused at `query()` so the file that
 * wrote it is the file that fails — the rule `assertCacheTtl` follows one field over.
 *
 * `problem` is a closed union rather than two classes: both are the same author mistake in the
 * same declaration, and a caller catching one wants the other too.
 */
export class QuerySubscribesInvalidError extends UltimateError {
  constructor(problem: 'empty' | 'not-live') {
    super({
      code: 'X_QUERY_SUBSCRIBES_INVALID',
      cause:
        problem === 'empty'
          ? 'subscribes: [] names no relation, so no table can be granted REPLICA IDENTITY FULL'
          : 'subscribes: names relations on a read that is not live, and only a live read subscribes',
      fix:
        problem === 'empty'
          ? "subscribes: ['posts']   // the relation the read selects from — or drop the field"
          : 'live: true   // beside subscribes: — or delete `subscribes:`, nothing reads it on a plain read',
    });
  }
}

/**
 * The declaration and the read disagreed. Thrown at the first subscribe, where the resolved shape
 * is the first thing in the framework that can answer which relation the read really names.
 *
 * A refusal and not a warning, for the reason `assertMatchable` refuses one line above it: a live
 * query whose old row never arrives cannot be patched, so what a warning would preserve is a
 * subscription that silently stops updating. `x db gen` reads this declaration, so a stale one has
 * already granted REPLICA IDENTITY FULL to the wrong table and left this one without it.
 */
export class QuerySubscribesDriftError extends UltimateError {
  constructor(name: string, declared: readonly string[], entity: string) {
    super({
      code: 'X_QUERY_SUBSCRIBES_DRIFT',
      cause:
        `live query "${name}" declares subscribes: [${declared.join(', ')}], ` +
        `and its sql reads "${entity}", which is not among them`,
      fix: `subscribes: [${[...declared, entity].map((relation) => `'${relation}'`).join(', ')}]   // then run x db gen — the migration granting REPLICA IDENTITY FULL is keyed on the declared names`,
    });
  }
}

export class QueryInputInvalidError extends UltimateError {
  /** The rejections, addressed by path — `undefined` for a refusal judged before the schema ran. */
  readonly issues: readonly ValidationIssue[] | undefined;
  /** `true` when validation stopped at `MAX_ISSUES`: `issues` is a prefix. Also on `meta`. */
  readonly issuesTruncated: boolean;

  /**
   * `detail` is `formatIssues(issues).join('; ')` when both are passed (`validate.ts`). `rename` is
   * the first undeclared key a declared one is near (#1281): the fix line says which to send, or
   * which to remove when the object already carries the near name.
   */
  constructor(
    name: string,
    detail: string,
    issues?: readonly ValidationIssue[],
    issuesTruncated = false,
    rename?: { readonly path: string; readonly nearest: string; readonly taken?: boolean },
  ) {
    // `taken`: the object already carries the near name, so the extra key goes — a rename would
    // send it twice.
    const renamed =
      rename === undefined
        ? ''
        : rename.taken === true
          ? `; remove ${renderCauseValue(rename.path)} in the caller — ${renderCauseValue(rename.nearest)} is already sent`
          : `; rename ${renderCauseValue(rename.path)} to ${renderCauseValue(rename.nearest)} in the caller`;
    super({
      code: 'X_INPUT_INVALID',
      cause: `input for query "${name}" failed validation: ${detail}`,
      fix: `x queries show ${renderFixShellArg(name, '<query-name>')} --json  # prints the expected input schema${renamed}`,
      // Action's shape (`InputInvalidError`): http lifts `meta.issues` to the problem's `issues`.
      ...(issues === undefined
        ? {}
        : { meta: issuesTruncated ? { issues, issuesTruncated: true } : { issues } }),
    });
    this.issues = issues;
    this.issuesTruncated = issuesTruncated;
  }
}

/**
 * A `single: true` read matched no row. The HTTP route's answer only — every in-process caller of
 * the same read gets `[]`, as it always has. `@ultimat3/entity`'s code, so the status (404) and the
 * title are the ones a repo's `findById` miss already answers, not a second "not found".
 */
export class QueryRowNotFoundError extends UltimateError {
  constructor(name: string) {
    super({
      code: 'X_NOT_FOUND',
      cause: `query "${name}" is declared single: true and its sql matched no row for this input`,
      fix: `x queries show ${renderFixShellArg(name, '<query-name>')} --json  # prints the SQL — a stale id, another tenant's row or a soft-deleted one matches nothing`,
    });
  }
}

export class QuerySingleInvalidError extends UltimateError {
  constructor(value: unknown) {
    super({
      code: 'X_QUERY_SINGLE_INVALID',
      cause: `a query declares single: as ${typeof value}, and only a boolean says whether it reads one object`,
      fix: 'single: true   // for a read of one object — or drop the key for a list read',
    });
  }
}

/**
 * A `scoped()` policy's scope has nowhere to go, refused rather than served unscoped: the page would
 * be cut BEFORE the rule drops the rows the scope was there to keep out, which is the short page
 * `scope` exists to end. `source`: `sql` answered a hand-written `SqlSource`, which cannot take a
 * predicate. `live`: an `or`/`via` scope on a live read, whose matcher patches from a flat shape.
 * `rows`: a `via` scope over `from()` given a list of rows, which has no statement to push it into.
 * `unread`: the same over a function that returned its rows and never looked into the scope.
 * `compound`: a condition on `column`, a whole money or an array, asked of a row of a live window.
 * `unsettled`: the scope, the rule or `from()` changed the actor's facts each time it was asked.
 */
export class QueryScopeUncomposableError extends UltimateError {
  constructor(
    name: string,
    reason: 'source' | 'live' | 'rows' | 'unread' | 'compound' | 'unsettled' = 'source',
    column = 'a column',
  ) {
    const cause = {
      source: `query "${name}" has a scoped policy and its sql returns a source that is not from(), so the scope has nowhere to go`,
      live: `query "${name}" is read live and its scoped policy hands down an or/via tree, which the live matcher's flat shape cannot patch — a paged read serves it in one statement`,
      rows: `query "${name}" has a scope with a via hop and its sql reads from() over a list of rows, which has no statement to run the hop in`,
      unread: `query "${name}" has a scope with a via hop, which only the statement can answer, and the function its sql hands to from() never looked into window.nodes: no row it returned was narrowed by that scope`,
      compound: `query "${name}" is read live and its scope compares ${column}, which holds several values (a money, an array): each row of a live window is judged in memory, where no comparison answers that as the database does`,
      unsettled: `query "${name}" was tried again and again, and each time the actor's facts had changed by the end: its scope, its rule or its from() function writes to them. Or they hold more than ${MAX_FOLLOWED} values, past which nobody can say. No answer of it is about who the actor is by then`,
    }[reason];
    super({
      code: 'X_QUERY_SCOPE_UNCOMPOSABLE',
      cause,
      fix:
        reason === 'live'
          ? `${name}.page(input, { first })   # read it paged, not live — or scope its policy with conditions only: an or/via tree is served by a statement, never by the matcher`
          : reason === 'compound'
            ? `policy: scoped(rule, (actor) => [{ column: 'ownerId', op: 'eq', value: actor?.id }])   // in query "${name}": a column that holds one value in place of ${column} — or, for an array, read it paged: ${name}.page(input, { first })`
            : reason === 'unsettled'
              ? `grep -rnE '[.](add|delete|set|clear|push|splice)[(]' apps packages --include='*.ts'   # of these, look for what writes to the actor's facts in the scope, the rule or the from() function of query "${name}", and in the helpers they call: move it to before the read, and leave the rest as it is. Where nothing writes to them, the facts are too many to follow: hold the one id the others are looked up by, and let the scope reach them with a via hop, in a query that is read paged. A live one takes conditions only: give the row a column with one value to compare, such as its org or its team`
              : `sql: (input) => from<Row>('<table>', (window) => repo.window(window))  # in query "${name}": the provider applies window.nodes with .andWhereNode(node); one that does and is refused all the same says so with { appliesNodes: true } as from()'s third argument — or, where sql itself keeps out every row this scope does, answer [] from the scope: the rule is still asked per row`,
    });
  }
}
