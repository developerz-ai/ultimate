/**
 * Every failure @ultimat3/action can produce, one subclass per stable code so
 * callers `instanceof` a specific failure instead of string-matching a message.
 * The idempotency failures live in `errors-idempotency.ts` — this file reached the line ceiling —
 * and are re-exported here, so `./errors` stays the one import path for all of them.
 */
import {
  deniedCallerFix,
  renderFixShellArg,
  retryForStatus,
  UltimateError,
  withRequestId,
  withStatedDelay,
} from '@ultimat3/core/page';
import type { PrimitiveDenial, SurfaceDenial } from '@ultimat3/policy';
import type { ValidationIssue } from '@ultimat3/schema';
// The titles are `error-titles.ts`, imported bare: this module is then side-effect-free and the
// array does not list it, so a chunk keeps only the classes it constructs, and a chunk that
// constructs one still registers every title first — anchored by use. The barrel imports it bare
// too, for the browser that rebuilds a SERVER's refusal by code and constructs nothing from here.
import './error-titles';

// Re-exported, not re-declared: the idempotency failures moved to their own file when this
// one reached the line ceiling, and every importer still reads them from `./errors`.
export type { IdempotencyConflictReason, IdempotencyKeyProblem } from './errors-idempotency';
export {
  IdempotencyConflictError,
  IdempotencyKeyInvalidError,
  IdempotencyNotSharedError,
  IdempotencyOutputUnserializableError,
  IdempotencyReplayedFailureError,
  IdempotencyReservationLostError,
  IdempotencyRunCeilingError,
  IdempotencyStatusUnknownError,
  IdempotentReplayRedactedError,
  MutatorNotIdempotentError,
} from './errors-idempotency';

/** Thrown when a projection needs a name the action does not have yet. */
export class ActionUnregisteredError extends UltimateError {
  constructor() {
    super({
      code: 'X_ACTION_UNREGISTERED',
      cause: 'an action was projected before it was registered, so it has no name',
      fix: "defineApi({ actions })   // list the action's module in it, in apps/<app>/api/index.ts — the boot names it before mounting routes",
    });
  }
}

/**
 * Thrown when a projection is handed something that never came out of `action()`.
 * The declaration is private to `invoke.ts`, so an object that merely looks like
 * an action has no handler to run and no policy to evaluate — refusing it here is
 * how "there is one execution path" stays true at runtime, not just in the types.
 */
export class ActionForeignError extends UltimateError {
  constructor(name: string) {
    super({
      code: 'X_ACTION_FOREIGN',
      cause: `"${name === '' ? 'anonymous' : name}" is not an action built by action()`,
      fix: "export const name = action({ input, output, policy, handle })   // action() from '@ultimat3/action'",
    });
  }
}

/**
 * An authz denial, thrown by `guardAction()`. The code and reason come from the policy
 * decision — this package never invents an authz code — and the surface-shaped
 * denial rides along for projections that render it themselves.
 */
export class ActionDeniedError extends UltimateError {
  readonly denial: SurfaceDenial;

  /**
   * Built from `guardPrimitive`'s answer, which already read the code and the reason out of the
   * surface shape — a type-only import, so the browser-reachable error module pulls in no policy.
   */
  constructor(refused: PrimitiveDenial<'action'>) {
    super({
      code: refused.code,
      cause: `${refused.name} denied: ${refused.reason}`,
      fix: `x policy explain ${renderFixShellArg(refused.name, '<permission>')} --input '<the request input as JSON>' --json   # shows which clause decided and why; --input decides a predicate that reads the request`,
      callerFix: deniedCallerFix(),
    });
    this.denial = refused.denial;
  }
}

export class ActionDuplicateError extends UltimateError {
  constructor(name: string) {
    super({
      code: 'X_ACTION_DUPLICATE',
      cause: `two actions are registered under the name "${name}"`,
      fix: 'x actions list --json   # action names are globally unique: rename one of the two exports',
    });
  }
}

/**
 * Two distinct action names, one derived route. `X_ACTION_DUPLICATE` guards the NAME; nothing
 * guarded the path, so `archiveOrder` and `archiveOrders` both registered, both projected to
 * `POST /api/orders/archive`, and whichever the router seated last silently shadowed the other —
 * while the shadowed action's OpenAPI operation and MCP tool went on advertising it.
 */
export class ActionPathDuplicateError extends UltimateError {
  constructor(input: { name: string; existing: string; path: string }) {
    super({
      code: 'X_ACTION_PATH_DUPLICATE',
      cause: `actions "${input.name}" and "${input.existing}" both derive ${input.path}`,
      fix: 'x actions list --json   # prints every derived route: rename one export so the two differ',
    });
  }
}

/**
 * The action's NAME goes in the cause and the permission's SHAPE goes in the fix — the two are not
 * interchangeable. `can()` takes `resource:verb` (`Permission` is `` `${string}:${string}` ``), so
 * the `can('<the action name>')` this used to emit was a snippet that could not compile, and
 * `assertPermission` would refuse it once the app declared its own set. Same split
 * `@ultimat3/policy`'s own `policyMissing()` makes, and the same repair `X_QUERY_POLICY_MISSING` took.
 * The public choice is `allow('public')`: `allow()` takes a label, never a permission.
 */
export class ActionPolicyMissingError extends UltimateError {
  constructor(name: string) {
    super({
      code: 'X_ACTION_POLICY_MISSING',
      cause: `action "${name}" was registered without a policy`,
      fix: `policy: can('<resource>:<verb>')   // in the action() that exports "${name}": a permission your definePermissions() call declares, never the action's own name — or policy: allow('public') when the operation is genuinely public (allow() takes a label, never a permission)`,
    });
  }
}

export class InputInvalidError extends UltimateError {
  /**
   * The rejections, addressed by path — `undefined` where the caller had only text.
   *
   * A `cause` is one line for a human and an agent to read; a client that renders a form needs to
   * know WHICH field each rejection belongs to, and splitting the line back apart is guesswork the
   * moment a message contains the separator. Both travel: the line is unchanged, and this is a
   * structured channel beside it.
   */
  readonly issues: readonly ValidationIssue[] | undefined;
  /**
   * `true` when validation stopped at its issue cap (`MAX_ISSUES`, `@ultimat3/schema`): `issues`
   * is a prefix, and correcting all of it may surface more. Also on `meta` for an HTTP surface.
   */
  readonly issuesTruncated: boolean;

  /**
   * `detail` is the rendered form of `issues` and must stay so — `formatIssues(issues).join('; ')`,
   * which is what `validate.ts` (the one caller that passes both) does, and what `validate.test.ts`
   * pins. The rendering is NOT done here on purpose: this module is reachable from `client.ts`,
   * which is browser-safe, and `@ultimat3/schema` declares no `sideEffects`, so a value import of
   * `formatIssues` here would pull that package's whole barrel into every browser bundle holding
   * the typed client.
   */
  constructor(
    name: string,
    detail: string,
    issues?: readonly ValidationIssue[],
    /**
     * What `name` names, in the cause: `'action'` (the default), or `'tool'` when `@ultimat3/mcp`
     * refuses arguments against a tool's published schema — a query's or a meta tool's, not only an
     * action's.
     */
    subject: 'action' | 'tool' = 'action',
    issuesTruncated = false,
    /**
     * The first undeclared key a declared one is near (#1281). Spliced AFTER the `#`, as JSON: a
     * shell comment, one line, so the caller's own text in it never runs. `taken`: the object
     * already carries the near name, so the extra key is removed — a rename would send it twice.
     */
    rename?: { readonly path: string; readonly nearest: string; readonly taken?: boolean },
  ) {
    const renamed =
      rename === undefined
        ? ''
        : rename.taken === true
          ? `; remove ${JSON.stringify(rename.path)} in the caller — ${JSON.stringify(rename.nearest)} is already sent`
          : `; rename ${JSON.stringify(rename.path)} to ${JSON.stringify(rename.nearest)} in the caller`;
    super({
      code: 'X_INPUT_INVALID',
      cause: `input for ${subject} "${name}" failed validation: ${detail}`,
      // A tool's schema is the one `tools/list` publishes — `x actions show` knows actions alone,
      // so it answered a dev tool's refused arguments (`schema.describe {entity}`) with nothing.
      fix:
        subject === 'tool'
          ? `{"jsonrpc":"2.0","id":1,"method":"tools/list"}  # the inputSchema of ${renderFixShellArg(name, '<tool-name>')} names every field: correct the ones in cause, then call it again${renamed}`
          : `x actions show ${renderFixShellArg(name, '<action-name>')} --json  # prints the expected input schema${renamed}`,
      // A remote caller holds the published schema — the MCP `inputSchema`, the OpenAPI request
      // body — and cannot run `x actions show`.
      callerFix:
        'correct the fields named in cause to match the published input schema (the tool inputSchema, or the OpenAPI request body) and send again — the same input is refused the same way',
      ...(issues === undefined
        ? {}
        : { meta: issuesTruncated ? { issues, issuesTruncated: true } : { issues } }),
    });
    this.issues = issues;
    this.issuesTruncated = issuesTruncated;
  }
}

/**
 * The mirror of `InputInvalidError`, and a server bug rather than a caller's:
 * the handler produced something its own `output` schema rejects, so the client,
 * the OpenAPI response and the MCP `outputSchema` would all have been lied to.
 */
export class OutputInvalidError extends UltimateError {
  constructor(name: string, detail: string) {
    super({
      code: 'X_OUTPUT_INVALID',
      cause: `action "${name}" returned a value its output schema rejects: ${detail}`,
      fix: `x actions show ${renderFixShellArg(name, '<action-name>')} --json  # compare the handler's return against \`output:\``,
    });
  }
}

/**
 * A `deprecated:` block whose dates cannot become the headers it promises. Refused where the
 * declaration is converted, so the route and the OpenAPI operation refuse the same value — the
 * same shape as `@ultimat3/http`'s `X_RATE_LIMIT_INVALID`, and for the same reason: a `Sunset` that
 * renders `Invalid Date` is a contract statement no client can act on.
 */
export class ActionDeprecationInvalidError extends UltimateError {
  constructor(action: string, field: string, value: string) {
    super({
      code: 'X_ACTION_DEPRECATION_INVALID',
      cause: `action "${action}" declares deprecated.${field} as "${value}", which is not a date`,
      fix: `deprecated: { ${field}: '2026-12-31T23:59:59Z' }   // on ${action}: an ISO-8601 instant`,
      meta: { action, field, value },
    });
  }
}

/** What the wire said, once `client.ts` has decided the body really is a problem document. */
export interface RemoteFailure {
  /** The action that was called — `meta` carries it, so a report names the call, not just a code. */
  readonly action: string;
  readonly status: number;
  /** The server's code, kept verbatim: matching on it is why problem+json carries one. */
  readonly code: string;
  readonly cause: string;
  readonly fix: string;
  /**
   * The links the server offered, most specific first. Never synthesized from the code, and
   * never trusted for being present — the first one that is an absolute HTTP(S) URL wins, so
   * a `javascript:` in the preferred slot cannot suppress a usable link behind it.
   */
  readonly docs?: readonly (string | undefined)[] | undefined;
  /**
   * The per-field rejections the document carried, already parsed — `issuesFromWire`'s answer,
   * never the raw member. `undefined` where the body had none or where it had one this build
   * refuses to read, and in both cases `cause` still holds every rejection.
   */
  readonly issues?: readonly ValidationIssue[] | undefined;
  /** The server cut `issues` at its cap (`MAX_ISSUES`): the list is a prefix. Only ever `true`. */
  readonly issuesTruncated?: true | undefined;
  /**
   * The document's `meta` member — the keys the server's `registerProblemMeta` declared for the
   * code, already read as a plain JSON object by `client.ts`. Carried onto the error's own `meta`
   * so an island reads `error.meta.sessionId` where it used to run a regex over `cause`.
   */
  readonly meta?: Readonly<Record<string, unknown>> | undefined;
  /**
   * The document's `title`, already read by core's `remoteTitleOf` — used only when this bundle
   * registered no title for `code`, which is every http refusal in an island.
   */
  readonly title?: string | undefined;
  /** The delay the answer's `Retry-After` named, in seconds (core's `retryAfterSecondsOf`). */
  readonly retryAfterSeconds?: number | undefined;
  /** The document's root `requestId`, as the wire had it: core's `withRequestId` judges it. */
  readonly requestId?: unknown;
}

/** A link, not a string the server happened to put in a field the overlay renders as an href. */
const ABSOLUTE_HTTP_URL = /^https?:\/\//;

/**
 * The docs link the SERVER offered. It never synthesizes a per-code URL:
 * a code the server owns — `X_SIGNUP_CLOSED`, declared by the app through `registerErrorStatus` —
 * is one this bundle never registered, and a `https://…/errors/X_SIGNUP_CLOSED` invented for it
 * would be a 404 printed under `docs:` as if the framework wrote the page.
 *
 * `sent` is ordered, not singular: a server that fills `docs` with a `javascript:` URI still
 * sent RFC-9457's `type`, and taking the first *resolvable* candidate means the unusable one
 * costs nothing. Testing only the preferred slot would have dropped a valid link on the floor.
 *
 * Nothing else is offered: `undefined` lets the constructor resolve the REGISTERED descriptor, which
 * links a framework code to its docs-site page, and answers nothing for a code this bundle never
 * registered — an app's, whose page the docs site does not serve.
 */
function remoteDocs(sent: readonly (string | undefined)[] = []): string | undefined {
  return sent.find((value) => value !== undefined && ABSOLUTE_HTTP_URL.test(value));
}

/**
 * A failure the SERVER raised, rebuilt from `application/problem+json` in the browser. The code
 * is the server's — this package invents none, the same rule `ActionDeniedError` follows for a
 * policy decision — but a code the server owns is one this bundle may never have registered, so
 * the error says where it came from rather than passing as locally declared: `name` marks it in
 * a stack trace and `meta.origin` marks it in `--json`, the dev overlay and the error reporter.
 * A body naming no framework code is core's `X_CLIENT_TRANSPORT_FAILED`, as it is for a query.
 */
export class RemoteActionError extends UltimateError {
  override readonly name = 'RemoteActionError';
  /** The status that carried it — typed, so a caller never digs it back out of `meta`. */
  readonly status: number;

  constructor(failure: RemoteFailure) {
    super({
      code: failure.code,
      cause: failure.cause,
      fix: failure.fix,
      docs: remoteDocs(failure.docs),
      // The status is what says "send it again", and only where nobody has classified the code
      // this build may never have heard of. `UltimateError` otherwise fills `retry` from
      // `retryFor(code)`, which fails closed — so a 503 out of a typed call announced itself as
      // `terminal` on the one field the framework promises a client never has to infer.
      // A 429 or 503 that stated a delay is `retry-after` whoever registered the code, and the
      // delay rides on `meta.retryAfterSeconds`, the one key core's `statedDelayMs` reads.
      retry: retryForStatus(failure.code, failure.status, failure.retryAfterSeconds),
      remoteTitle: failure.title,
      // Core's `withStatedDelay`, the rule `problemError` applies too: a `retryAfterSeconds` off the
      // body is dropped and only the header's is carried — the server never writes one there.
      meta: withStatedDelay(
        withRequestId(
          {
            // The server's declared keys FIRST, so the four this class owns win a collision: a
            // server meta naming `status` would otherwise overwrite the one a report reads the HTTP
            // status from, and `origin: 'remote'` marks the code as one this bundle never declared.
            ...failure.meta,
            origin: 'remote',
            action: failure.action,
            status: failure.status,
            // Absent rather than `undefined`: `meta` is rendered into `--json` and the error
            // reporter, and a null member reads as "the server sent an empty list".
            ...(failure.issues === undefined ? {} : { issues: failure.issues }),
            ...(failure.issuesTruncated === true ? { issuesTruncated: true } : {}),
          },
          failure.requestId,
        ),
        failure.retryAfterSeconds,
      ),
    });
    this.status = failure.status;
  }
}

/**
 * A non-`problem+json` failure — a proxy, not our server, answered. **No framework code throws this
 * since 21.0.0**: the typed client answers that failure with core's `X_CLIENT_TRANSPORT_FAILED`, the
 * code a query gets. Kept exported and `X_RPC_FAILED` kept registered because a shipped code never
 * changes and an app may still construct or match it.
 */
export class RpcFailedError extends UltimateError {
  constructor(name: string, status: number) {
    super({
      code: 'X_RPC_FAILED',
      cause: `${name} returned HTTP ${status} without a problem+json body`,
      fix: "isUltimateError(e) && e.code === 'X_CLIENT_TRANSPORT_FAILED'   // match this instead; isUltimateError from @ultimat3/core",
      retry: retryForStatus('X_RPC_FAILED', status),
    });
  }
}

/**
 * `audit: true` with no sink installed. Raised before the input parse, so an action nobody can
 * record has made no write to be inconsistent about — the one audit failure that costs nothing.
 * There is deliberately no logger-backed default sink to fall back on: a line nobody stores
 * satisfies the declaration while recording nothing, which is the silent pass this code exists
 * to turn into a stop.
 */
export class AuditSinkMissingError extends UltimateError {
  constructor(action: string) {
    super({
      code: 'X_AUDIT_SINK_MISSING',
      cause: `action "${action}" declares \`audit: true\` and no audit sink is installed`,
      fix: 'auditSink: postgresAuditSink({ executor })   # in export const runtime = { … }, apps/<app>/runtime.ts',
    });
  }
}

/**
 * The sink refused a record for an attempt that SUCCEEDED. The opposite call to the cache tier's
 * `bestEffort`, and for the opposite reason: a dropped cache entry expires by TTL and the stack
 * self-heals, while nothing ever re-derives an audit row that was never written. So the caller is
 * told rather than left believing the operation was recorded.
 *
 * The cause says what the fix cannot undo: the handler already committed.
 *
 * **The fix branches, because only one of the two is true.** "Retry with the same
 * Idempotency-Key" is safe exactly when this invocation went through the idempotency store —
 * the settled record is then replayed and the record is re-attempted without re-running the
 * handler. It did not when the action is not `idempotent`, and it did not when the action IS
 * `idempotent` and the caller sent no key: `invoke` reads
 * `def.idempotent === true ? (options.idempotencyKey ?? null) : null`, so both collapse to the
 * same `null`. Telling either one to retry instructs a caller to apply a committed write twice
 * — the worst possible advice for a mutator, and an axiom-4 violation dressed as a fix line.
 * `replayable` is therefore the invocation's own fact (`record.idempotencyKey !== null`), never
 * the declaration's: requiring `idempotent: true` at declaration would not have made the
 * original message true, since a caller may still omit the header.
 */
export class AuditSinkFailedError extends UltimateError {
  constructor(action: string, sourceError: unknown, replayable: boolean) {
    super({
      code: 'X_AUDIT_SINK_FAILED',
      cause: `"${action}" ran and its audit sink refused the record, so the change is unrecorded — the handler had already committed`,
      fix: replayable
        ? `export const runtime = { auditSink }   // apps/<app>/runtime.ts: fix the sink it installs, then retry with the same Idempotency-Key — the replay re-records without re-running the handler`
        : `export const runtime = { auditSink }   // apps/<app>/runtime.ts: fix the sink it installs, then reconcile this one change by hand — do NOT retry: ${action} ran with no Idempotency-Key, so a second call runs the committed handler again. Add \`idempotent: true\` and send the header to make retries safe`,
      // Read by `--json` and the error reporter: whether a retry is safe is the one decision an
      // operator makes here, so it is a field and not only a sentence.
      meta: { action, replayable },
      sourceError,
    });
  }
}

/**
 * `conflict: 'last-write-wins'` with nothing to compare. Refused at declaration, because the
 * alternative is a policy that reads as "newest wins" and resolves to the server row every time.
 */
export class MutatorClockMissingError extends UltimateError {
  constructor(entity: string | undefined, clock: string) {
    super(
      entity === undefined
        ? {
            code: 'X_MUTATOR_CLOCK_MISSING',
            cause: `a mutator declares conflict: 'last-write-wins' and its output carries no entity row, so there is no ${clock} to compare`,
            fix: "conflict: 'server-wins'   // or return the entity row from the mutator's output",
            meta: { clock },
          }
        : {
            code: 'X_MUTATOR_CLOCK_MISSING',
            cause: `a mutator declares conflict: 'last-write-wins' and entity ${entity} has no number ${clock} column the server writes, so the server row would win every time`,
            fix: `conflict: 'server-wins'   // or add ${clock} (a number, epoch ms, written by the server) to ${renderFixShellArg(entity, '<entity>')}`,
            meta: { entity, clock },
          },
    );
  }
}

export class ContractDriftError extends UltimateError {
  constructor(cause: string, fix: string) {
    super({ code: 'X_CONTRACT_DRIFT', cause, fix });
  }
}
