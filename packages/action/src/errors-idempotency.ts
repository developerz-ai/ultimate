/**
 * The idempotency failures, split out of `errors.ts` at its line ceiling. One subclass per
 * stable code, exactly as there — the codes and their titles stay in `error-titles-server.ts`'s one
 * `registerErrorCodes` call, because a second registration is how two modules end up deciding a
 * title by load order. Imported bare, so constructing one of these registers its title first.
 */
import { renderCauseValue, UltimateError } from '@ultimat3/core/page';
import './error-titles-server';
// Type-only: `idempotency.ts` imports the classes below, and a runtime edge here would close the
// cycle. `verbatimModuleSyntax` is what makes that guarantee mechanical.
import type { IdempotencyFailure } from './idempotency';

export type IdempotencyConflictReason = 'payload-mismatch' | 'in-flight';

export class IdempotencyConflictError extends UltimateError {
  constructor(key: string, reason: IdempotencyConflictReason) {
    super({
      code: 'X_IDEMPOTENCY_CONFLICT',
      cause:
        reason === 'payload-mismatch'
          ? `idempotency key "${key}" was already used with a different payload`
          : `idempotency key "${key}" is still in flight from an earlier request`,
      // A paste-able call, the spelling `IdempotencyKeyInvalidError` already uses: both failures
      // are the CLIENT's to act on, and one header built two ways is two ways to get it wrong.
      fix:
        reason === 'payload-mismatch'
          ? '{ idempotencyKey: crypto.randomUUID() }   // a fresh Idempotency-Key per payload: this one already names a different request'
          : '{ idempotencyKey }   // resend with the SAME Idempotency-Key once the first one settles — a fresh crypto.randomUUID() here would run the mutation twice',
      // On the wire too (`problem-meta-framework.ts`): one of the two clears by itself.
      meta: { reason },
    });
  }
}

export type IdempotencyKeyProblem = 'empty' | 'too-long';

/**
 * The header arrived and cannot name one request. Refused, never read as absent: `Headers.get()`
 * answers `''` for `Idempotency-Key:` rather than `null`, so a blank value became a live key that
 * every caller sending a blank header shared — and reading it as "no key" is the quieter failure,
 * because a client whose key interpolation produced nothing would lose the protection silently
 * and double-charge on its own retry. `@ultimat3/jobs` refuses an empty key at the enqueue for the
 * same reason; it uses `assert` because the empty key there is the app's own declaration, while
 * this one is a caller's header and therefore a 4xx.
 *
 * The length bound is the one the OpenAPI operation has always published (`maxLength: 255`).
 * A contract that disagrees with the runtime is worse than no contract.
 */
export class IdempotencyKeyInvalidError extends UltimateError {
  constructor(action: string, problem: IdempotencyKeyProblem, length: number) {
    super({
      code: 'X_IDEMPOTENCY_KEY_INVALID',
      cause:
        problem === 'empty'
          ? `action "${action}" was called with an empty Idempotency-Key, which every caller sending a blank header would share`
          : `action "${action}" was called with an Idempotency-Key of ${length} characters, past the 255 its OpenAPI operation publishes`,
      fix: '{ idempotencyKey: crypto.randomUUID() }   // on the client, one Idempotency-Key per request — or omit the header entirely to run this call without idempotency',
      meta: { action, problem, length },
    });
  }
}

/**
 * The deployment declared `scope: 'shared'` and the installed store cannot keep it. Refused at
 * registration, before a socket opens, because the failure it replaces is silent and expensive:
 * a per-process store under `replicas: 3` means the retry that lands on another replica finds no
 * record, re-runs the handler, and charges the card again — with nothing anywhere saying it did.
 * An UNDECLARED scope is refused the same way: what cannot be shown to be shared is not assumed
 * to be, the rule `assertRouteBuckets` already applies to a limiter that publishes no table.
 */
export class IdempotencyNotSharedError extends UltimateError {
  constructor(storeScope: string | undefined) {
    super({
      code: 'X_IDEMPOTENCY_NOT_SHARED',
      cause:
        storeScope === undefined
          ? "configureIdempotency({ scope: 'shared' }) is declared and the installed idempotency store declares no scope"
          : `configureIdempotency({ scope: 'shared' }) is declared and the installed idempotency store is ${storeScope}`,
      // NOT `executor: Bun.sql` — `Bun.sql.query` is `undefined` (it is a tagged template whose
      // positional form is `unsafe`), so that line compiled and would have thrown on the first
      // reservation. The framework's own boot already installs this store; a host booting the
      // framework itself wraps the client it opened.
      fix: "postgresIdempotencyStore({ executor: { query: (text, values) => client.query({ text, values }) }, origin: () => client, reclaimAfterMs: requestDeadlineMs })   # idempotencyStore: in apps/<app>/runtime.ts, or drop that field and the boot builds a shared one over DATABASE_URL — or declare configureIdempotency({ scope: 'process' })",
      meta: { storeScope: storeScope ?? null },
    });
  }
}

/**
 * The replay of a first attempt that FAILED. It is a replay and not a re-run on purpose: `guardAction()`
 * and the input parse both run before the idempotency gate, so everything the gate can see throw
 * is post-authorization and possibly post-commit — a handler that took the money and then failed
 * its own `output:` schema is the case this exists for. Releasing the reservation there let the
 * client's automatic retry charge a second time, which made idempotency the cause of the double
 * charge it exists to prevent.
 *
 * The first attempt's code is re-used verbatim, the way `RemoteActionError` re-uses the server's:
 * the caller is owed the failure it would have got, not a new one. `X_IDEMPOTENCY_REPLAYED_FAILURE`
 * is the code only when the original throw carried none of its own.
 */
export class IdempotencyReplayedFailureError extends UltimateError {
  /** The recorded first attempt, so a caller reads the original code without parsing a message. */
  readonly failure: IdempotencyFailure;

  constructor(key: string, failure: IdempotencyFailure | undefined) {
    const recorded: IdempotencyFailure = failure ?? {
      code: 'X_IDEMPOTENCY_REPLAYED_FAILURE',
      cause: 'the first attempt under this key failed and the store kept no detail of it',
      fix: 'x logs tail --json   # in dev; elsewhere your log index: find the first attempt, fix its cause, then send a fresh Idempotency-Key',
    };
    super({
      code: recorded.code,
      cause: `${recorded.cause} — replayed from the first attempt under Idempotency-Key "${key}", which may have committed before it failed`,
      fix: recorded.fix,
      ...(recorded.docs === undefined ? {} : { docs: recorded.docs }),
      // `replayed` is what tells an operator this is not a second execution: nothing ran here.
      meta: { origin: 'idempotent-replay', key, replayed: true, code: recorded.code },
    });
    this.failure = recorded;
  }
}

/**
 * The stored record holds a status word this build has no branch for. Refused, never cast: with
 * `row.status as IdempotencyStatus`, an unknown word fell through every branch of
 * `withIdempotency` and answered `{ value: null, replayed: true }` — "this already ran, here is
 * its result" — for a record nobody could read, which is the silent wrong answer idempotency
 * exists to prevent. The mirror of `@ultimat3/jobs`' `X_JOB_ROW_STATUS_UNKNOWN`, for the same
 * column shape and the same cause: the record was written by whatever build was deployed when the
 * first attempt ran, which on a rolling deploy is not this one.
 */
export class IdempotencyStatusUnknownError extends UltimateError {
  constructor(input: { key: string; value: unknown; known: readonly string[] }) {
    super({
      code: 'X_IDEMPOTENCY_STATUS_UNKNOWN',
      cause:
        `x_idempotency.status holds ${renderCauseValue(input.value)} for key "${input.key}", ` +
        `which this build does not know — it reads ${input.known.join(', ')}`,
      fix: `psql "$DATABASE_URL" -c "select key, status from x_idempotency where status not in ('in-flight', 'settled', 'failed')" # then drain the older processes: a status this build cannot read was written by a newer deploy`,
      meta: { key: input.key, value: renderCauseValue(input.value), known: [...input.known] },
    });
  }
}

/**
 * A mutator declared without `idempotent: true`. Refused at declaration: the client replays a
 * mutator's write under one `Idempotency-Key` (a retry, an offline queue draining after a lost
 * response), and `toRoute` reads that key only for an idempotent action — so the alternative is a
 * toggle that flips back, with nothing in any log to say the handler ran twice.
 */
export class MutatorNotIdempotentError extends UltimateError {
  constructor() {
    super({
      code: 'X_MUTATOR_NOT_IDEMPOTENT',
      cause:
        'a mutator is declared without idempotent: true, so a replay of its write under the same Idempotency-Key would run the server half a second time',
      fix: 'idempotent: true   // in the mutator definition',
    });
  }
}

/**
 * A settlement inside the handler's transaction matched no record: the attempt ran past the
 * request deadline, a retry reclaimed the key, and this one no longer owns it. THROWN, where the
 * autocommit path only logs — nothing here has committed, so the throw rolls this attempt's
 * writes back and the retry's are the only ones stored.
 */
export class IdempotencyReservationLostError extends UltimateError {
  constructor(key: string) {
    super({
      code: 'X_IDEMPOTENCY_RESERVATION_LOST',
      cause: `idempotency key "${key}" was reclaimed by a retry while this attempt was still in flight past the request deadline, so its transaction is rolled back rather than committed beside the retry's`,
      fix: '{ idempotencyKey }   // resend with the SAME Idempotency-Key — the attempt that took the key over answers it, and this one was rolled back',
      meta: { key },
    });
  }
}

/**
 * A keyed handler's answer that JSON has no form for: in practice a `bigint`, since
 * `restingAnswer` has already cut a cycle and everything else `JSON.stringify` could run app code
 * on. Refused by `withIdempotency`, before either store is asked: memory would keep the live value
 * and replay it while Postgres threw an uncoded `TypeError` from its settle and left the record in
 * flight, so the same handler answered differently per store. Settled as a failure and replayed:
 * the handler ran, and running it again is the double charge.
 */
export class IdempotencyOutputUnserializableError extends UltimateError {
  constructor(key: string) {
    super({
      code: 'X_IDEMPOTENCY_OUTPUT_UNSERIALIZABLE',
      cause: `the answer of the handler under idempotency key "${key}" holds a value JSON has no form for, so no retry could replay it. The handler has run`,
      fix: 'handle: ({ input }) => ({ id: String(input.id) })   # return JSON: String(id) for a bigint, text with no NUL and no lone surrogate (a NaN is not this refusal: it rests as null), then send a fresh Idempotency-Key once the handler is fixed',
      meta: { key },
    });
  }
}

/**
 * A keyed run still going at its ceiling. It outlives the request deadline on purpose, and nothing
 * else would end it: the request's in-flight count, the key's 409 and the drain would all wait. The
 * handler may have written, so the failure is SETTLED and replayed, never released.
 */
export class IdempotencyRunCeilingError extends UltimateError {
  constructor(key: string, ceilingMs: number) {
    super({
      code: 'X_IDEMPOTENCY_RUN_CEILING',
      cause: `the handler under idempotency key "${key}" was still running ${ceilingMs}ms after it started: it was aborted and the key settled as this failure. It may have written before that, so read its effect before sending a fresh key`,
      fix: 'configureIdempotency({ scope, ceilingMs: 300_000 })   # at boot, to raise the ceiling; or make the call that hung with outbound() from @ultimat3/core/outbound, which the ceiling aborts',
      meta: { key, ceilingMs },
    });
  }
}

/**
 * A replay of a settled answer that had a field redacted at rest. Refused, never served: the
 * stored copy holds `[redacted]` where the first caller got a credential, and handing that back
 * as "the answer" is a silent wrong value. The first attempt RAN — a fresh key runs it again, so
 * the fix names reading its effect as the way to recover the result.
 */
export class IdempotentReplayRedactedError extends UltimateError {
  constructor(key: string) {
    super({
      code: 'X_IDEMPOTENT_REPLAY_REDACTED',
      cause: `the answer stored for idempotency key "${key}" had a secret-named field redacted when it settled, so it cannot be replayed faithfully`,
      fix: "x actions show '<action>' --json   # the call already ran and showed its secret once — read its effect with a query; a new Idempotency-Key runs it again (a second credential)",
      meta: { key, replayed: true },
    });
  }
}
