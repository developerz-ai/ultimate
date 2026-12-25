// The refusals the typed client constructs, and no other: an island with one typed call carries this
// module and the titles it registers, never the codes that only a server can raise (#1891).

import {
  renderCauseValue,
  retryForStatus,
  UltimateError,
  withRequestId,
  withStatedDelay,
} from '@ultimat3/core/page';
import type { ValidationIssue } from '@ultimat3/schema';
import './error-titles';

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

export class ActionHttpPathInvalidError extends UltimateError {
  constructor(input: { name: string; path: unknown; reason: string; fix?: string }) {
    super({
      code: 'X_ACTION_HTTP_PATH_INVALID',
      cause: `action "${input.name}" pins http.path ${renderCauseValue(input.path)}, which ${input.reason}`,
      fix:
        input.fix ??
        "http: { path: '/orders/:id/refund', method: 'POST' } with input: t.object({ id: t.string }) — every :param a required t.string key of input:; segments of a-z 0-9 . _ ~ -, no *wildcard, no trailing slash, never under /_x; method POST, PUT, PATCH or DELETE",
      meta: { action: input.name },
    });
  }
}

export class ContractDriftError extends UltimateError {
  constructor(cause: string, fix: string) {
    super({ code: 'X_CONTRACT_DRIFT', cause, fix });
  }
}
