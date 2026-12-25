// Every code of @ultimat3/action that only a server raises, with its title, registered at import: a
// declaration refused at boot, an answer that cannot be built, a store that cannot be trusted. Kept
// out of `error-titles.ts`, which every island with a typed call carries. Imported bare by the
// classes that throw them, and listed in `sideEffects`.

import { registerErrorCodes, registerErrorRetry } from '@ultimat3/core/page';

/**
 * `X_RPC_FAILED` is here though the typed client speaks in a page: nothing throws it since 21.0.0, and
 * an answer with no problem document is core's `X_CLIENT_TRANSPORT_FAILED` (`toUltimateError`).
 * Authz codes are absent on purpose — `ActionDeniedError` re-uses the policy decision's code.
 */
export const ACTION_SERVER_ERROR_TITLES: Readonly<Record<string, string>> = {
  X_ACTION_DUPLICATE: 'two actions are registered under one name',
  X_AUDIT_SINK_FAILED: 'an audited action ran and the audit sink refused its record',
  X_AUDIT_SINK_MISSING: 'an action declares audit: true and no audit sink is installed',
  X_ACTION_DEPRECATION_INVALID: 'an action declares a deprecation whose dates cannot be rendered',
  X_ACTION_PATH_DUPLICATE: 'two actions derive one HTTP path',
  X_ACTION_FOREIGN: 'a value that is not an action was projected as one',
  X_ACTION_POLICY_MISSING: 'an action was registered without a policy',
  X_ACTION_UNREGISTERED: 'an action was projected before it was registered',
  X_IDEMPOTENCY_CONFLICT: 'idempotency key reused with a different payload or still in flight',
  X_IDEMPOTENCY_KEY_INVALID: 'an Idempotency-Key was sent that cannot identify one request',
  X_IDEMPOTENCY_NOT_SHARED:
    'idempotency is declared fleet-wide and the installed store is per-process',
  X_IDEMPOTENCY_REPLAYED_FAILURE:
    'a retried Idempotency-Key replays a first attempt that failed after it may have committed',
  X_IDEMPOTENCY_STATUS_UNKNOWN: 'an idempotency record holds a status this build cannot read',
  X_MUTATOR_CLOCK_MISSING:
    "a mutator declares conflict: 'last-write-wins' and its entity has no number clock column",
  X_OUTPUT_INVALID: 'a handler returned a value its output schema rejects',
  X_RPC_FAILED: 'an RPC call failed without a problem+json body',
  X_ACTION_PATH_STYLE_INVALID: "defineApi's http.pathStyle is not a known style",
  X_OPENAPI_CONFIG_INVALID: "defineApi's openapi block cannot produce a valid document",
  X_ACTION_PATH_DERIVED_EARLY: 'a path was derived before pathStyle changed',
  X_MUTATOR_NOT_IDEMPOTENT: 'a mutator is declared without idempotent: true',
  X_IDEMPOTENCY_RESERVATION_LOST:
    "an idempotent action's reservation was taken over before its transaction could settle it",
  X_IDEMPOTENT_REPLAY_REDACTED: 'an idempotent replay would return a field redacted at rest',
  X_IDEMPOTENCY_OUTPUT_UNSERIALIZABLE:
    "an idempotent action's answer cannot be stored as JSON, so no retry could replay it",
  X_IDEMPOTENCY_RUN_CEILING: 'a keyed run passed its hard ceiling',
  X_CONTRACT_DEFECT: 'a generated legal input made a handler fail',
  X_CONTRACT_EXERCISE_UNREACHED: 'no generated run reached the handler',
  X_CONTRACT_EXERCISE_UNDECLARED: '.contract() on a non-public action names no exercise',
  X_ACTION_STREAM_INVALID: 'a streaming action broke its stream contract',
  X_METER_EXCEEDED: 'a usage meter is spent for this period',
  X_METER_INVALID: 'a usage meter cannot be counted against',
  X_REPLAY_PRINCIPAL_MISMATCH:
    'a queued offline write was replayed under a session that did not queue it',
  X_ACTION_DOWNLOAD_INVALID: 'a native download answered a file the framework will not send',
};

registerErrorCodes(
  Object.fromEntries(
    Object.entries(ACTION_SERVER_ERROR_TITLES).map(([code, title]) => [code, { title }]),
  ),
  { owner: 'framework' },
);

/**
 * The one code this package throws that a caller is SUPPOSED to come back from, and it says when:
 * `meta.retryAfterSeconds` is the period's end, rendered onto `Retry-After`, and a job's retry
 * waits for it instead of spending its attempts on an allowance that cannot refill sooner.
 */
registerErrorRetry({ X_METER_EXCEEDED: 'retry-after' });
