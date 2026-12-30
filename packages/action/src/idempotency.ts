/**
 * Idempotency for actions marked `idempotent`: the store seam, where the deployment declares
 * what it needs of one, and the replay-or-run gate. A retried key replays the first OUTCOME —
 * a value or a failure — and a concurrent duplicate is refused rather than run twice, because a
 * double charge is worse than a 409.
 */

import {
  finiteCount,
  isUltimateError,
  jsonbRefusal,
  logger,
  timingSafeEqual,
} from '@ultimat3/core';
import { adapterSlot } from '@ultimat3/core/adapter';
import { isRefusedForNow } from '@ultimat3/http';
import {
  IdempotencyConflictError,
  IdempotencyNotSharedError,
  IdempotencyOutputUnserializableError,
  IdempotencyReplayedFailureError,
  IdempotencyRunCeilingError,
  IdempotentReplayRedactedError,
} from './errors';
import { endLostRun, leaseFor, recordEnd, runWithinCeiling } from './idempotency-lease';
import { memoryIdempotencyStore } from './idempotency-memory';
import { restingAnswer } from './idempotency-redact';
import { type KeyedRequest, requestFingerprint, sameRequest } from './idempotency-request';
import { requestDeadlineMs } from './request-deadline';
import { answersForAWrite, carrySettleOnCommit } from './tx-scope';

/**
 * Where a store's records live. Declared by the driver, never inferred — the same rule
 * `@ultimat3/http`'s `RateLimitStore.scope` follows, and for a worse failure: N replicas each
 * holding their own records means the retry that lands on replica B has never seen the key, so
 * the handler runs a second time and the card is charged twice. Silently, with `x verify` green.
 */
export type IdempotencyScope = 'process' | 'shared';

/**
 * What a failed attempt left behind, flat enough to survive a database round trip. An `Error`
 * object cannot: the record outlives the process that produced it, so the replay is rebuilt from
 * the four fields `UltimateError` already promises rather than from a serialized stack.
 */
export interface IdempotencyFailure {
  readonly code: string;
  readonly cause: string;
  readonly fix: string;
  readonly docs?: string | undefined;
}

/**
 * The closed list, in the order a record moves through it — and the ONE declaration. The type is
 * derived from it below rather than restated beside it, so a fourth status cannot be added to one
 * and missed by the other, which is exactly how `isIdempotencyStatus` would start refusing a word
 * this build writes itself.
 */
export const IDEMPOTENCY_STATUSES = Object.freeze(['in-flight', 'settled', 'failed'] as const);

export type IdempotencyStatus = (typeof IDEMPOTENCY_STATUSES)[number];

/**
 * The one narrowing for the status column, and never a cast. A record crosses a process boundary —
 * the row under this key was written by whatever build was deployed when the first attempt ran,
 * which on a rolling deploy is not this one — so `row.status as IdempotencyStatus` made an unknown
 * word answer `{ value: null, replayed: true }` in `withIdempotency`: the caller was told "this
 * already ran, here is its result" for a row nobody could read. The rule `@ultimat3/jobs`'
 * `statusIn` already writes out for the same column in the same situation.
 */
export function isIdempotencyStatus(value: string): value is IdempotencyStatus {
  return (IDEMPOTENCY_STATUSES as readonly string[]).includes(value);
}

export interface IdempotencyRecord {
  readonly id: string;
  readonly key: string;
  /**
   * KEYED fingerprint of the request (`idempotency-request.ts`, HMAC under the app's signing
   * secret) — a reused key with a new payload is a bug. Never a bare hash: the record outlives the
   * request by a day, and an unkeyed hash of an input holding a short account number is an
   * offline oracle for that number to anyone who can read the table. Opaque to a store: 60
   * characters at most, kept and handed back as given.
   */
  readonly requestHash: string;
  readonly status: IdempotencyStatus;
  readonly value: unknown;
  /** Present exactly when `status === 'failed'` — what the replay re-throws. */
  readonly failure?: IdempotencyFailure | undefined;
  /**
   * True when `value` had a field redacted at rest (`idempotency-redact.ts`). Its replay is
   * `X_IDEMPOTENT_REPLAY_REDACTED`, decided by this flag — never by scanning the value for
   * `[redacted]`, a string a legitimate answer may hold. Absent or false: replayed as stored.
   */
  readonly redacted?: boolean | undefined;
  /** Epoch milliseconds. The store's own dedupe window is measured from here. */
  readonly createdAt: number;
  /**
   * `true` once the lease the record was reserved with is over and nothing has ended it: whoever ran
   * it is gone. By the store's OWN clock, never a process's. Optional, as `endLost` is: a store
   * written before them never says so, and its record stands for the window.
   */
  readonly lapsed?: boolean | undefined;
  /** How long ago the record settled, in ms, by the store's own clock. Optional likewise. */
  readonly settledMs?: number | undefined;
}

export interface IdempotencyReservation {
  readonly record: IdempotencyRecord;
  /** True only for the caller that won the race and must therefore run the handler. */
  readonly created: boolean;
}

export interface IdempotencyStore {
  /**
   * Where these records live. Optional only so an existing external implementation still
   * type-checks; an absent scope cannot be checked, so `assertIdempotencyScope` refuses it
   * exactly as it refuses a wrong one — the same rule `RateLimiter.buckets` follows.
   */
  readonly scope?: IdempotencyScope | undefined;
  /**
   * How long a key is remembered. Outside it a record answers as a missing one, which is the
   * only thing that keeps the store bounded: a key is caller-supplied, so an unbounded store
   * is one immortal entry per write, forever.
   */
  readonly windowMs?: number | undefined;
  /**
   * The store's declaration that it keeps `settle`'s `redacted` flag and hands it back as
   * `IdempotencyRecord.redacted` (#591). REQUIRED, and a literal: a store written before answers
   * were redacted at rest drops the flag and would replay `[redacted]` as the answer, and a
   * required parameter alone cannot refuse it — TypeScript accepts an implementation with fewer
   * parameters. Without this member, such a store is a build error (`type-pins.ts`).
   */
  readonly keepsRedaction: true;
  /**
   * Atomically create-or-fetch the record for `key`. The atomicity is the point. `leaseMs` is the
   * longest THIS run can go on: kept in the record it creates, so that no other process's ceiling
   * ever judges it. Without one the record never reads as `lapsed`.
   */
  reserve(key: string, requestHash: string, leaseMs?: number): Promise<IdempotencyReservation>;
  /**
   * Settle the record `reservationId` owns — `IdempotencyReservation.record.id`, never the key
   * alone. Fenced on the id AND the status, the way `@ultimat3/jobs`' `SQL_ACK` fences on
   * `id = $1 and state = 'running'`.
   *
   * The status alone was not enough, and the gap it left is silent: a reservation whose window
   * lapsed is reclaimed by the next caller, so the record under that key is `in-flight` AGAIN and
   * belongs to someone else. A straggler from the first attempt satisfied the status fence
   * exactly, overwrote a live reservation, and the replacement's own settle was then fenced out —
   * so the retry replayed a value produced for a different request. A settlement that matches no
   * record is logged, never thrown: it lands after the handler has committed.
   *
   * `value` is already the RESTING copy — `withIdempotency` redacts before it calls, so no store
   * ever receives a credential. `redacted` says it did, and a store MUST keep it and hand it back
   * as `IdempotencyRecord.redacted`: one that drops it replays `[redacted]` as the answer. Required
   * of every caller, so a store that wraps another cannot drop it on the way through.
   */
  settle(key: string, value: unknown, reservationId: string, redacted: boolean): Promise<void>;
  /**
   * Settle a FAILURE, so the retry replays it instead of re-running a handler that may already
   * have committed. Fenced on the same reservation id as `settle`, for the same case — a
   * straggler's failure marking a live reservation `failed` is the worse half of it.
   *
   * Optional so an existing store still type-checks — and when it is absent the gate leaves the
   * reservation standing rather than releasing it, because refusing the retry is the safe answer
   * and re-running it is the double charge.
   */
  fail?(key: string, failure: IdempotencyFailure, reservationId: string): Promise<void>;
  /**
   * `fail`, of a run that is LOST: only if the record is still `reservationId`'s, in flight, AND its
   * lease is over, all in one statement on the store's own clock. Answers whether it did. A store
   * that wraps another has to pass it on. Absent, a killed process holds its key for the window, and
   * a form's key (`useFormKey`) is not honoured.
   */
  endLost?(key: string, failure: IdempotencyFailure, reservationId: string): Promise<boolean>;
  /**
   * Drop the reservation `reservationId` owns, so a retry can run. Only ever correct where nothing
   * was done: before the handler starts, or on its own word (`isRefusedForNow`). Fenced like `settle`
   * and `fail`: a straggler whose reservation was reclaimed past the deadline deleted the
   * REPLACEMENT's record by key — settled, the next retry re-ran a handler that had committed. A
   * release that matches nothing is a no-op.
   */
  release(key: string, reservationId: string): Promise<void>;
  get(key: string): Promise<IdempotencyRecord | undefined>;
}

/**
 * What the DEPLOYMENT requires of a store, against what the store provides. Two halves checked
 * once at registration, exactly as `RateLimitConfig.scope` is checked against `RateLimitStore`.
 */
export interface IdempotencyConfig {
  readonly scope: IdempotencyScope;
  /** How long a keyed run may go on, in ms. Default `idempotencyCeilingMs()`. */
  readonly ceilingMs?: number | undefined;
}

/**
 * One process is the only thing a framework can promise without being told; an app that runs
 * more than one says so, and brings the store that makes it true.
 */
export const DEFAULT_IDEMPOTENCY_CONFIG: IdempotencyConfig = Object.freeze({ scope: 'process' });

let config: IdempotencyConfig = DEFAULT_IDEMPOTENCY_CONFIG;
let baseStore: IdempotencyStore = memoryIdempotencyStore();
/** The installed store: a stack over the process default, released in any order. */
const storeSlot = adapterSlot<IdempotencyStore>(() => baseStore);

/** Declared at boot, before `registerActions()`. Nothing infers a replica count. */
export function configureIdempotency(next: IdempotencyConfig): void {
  // At boot: unscreened, a bad value is refused by every keyed request instead.
  if (next.ceilingMs !== undefined) {
    finiteCount('configureIdempotency', 'ceilingMs', next.ceilingMs, 1);
  }
  config = next;
}

export function idempotencyConfig(): IdempotencyConfig {
  return config;
}

/** The ceiling when the request deadline is `0`, "no deadline": there is nothing to double. */
const CEILING_WITHOUT_DEADLINE_MS = 60_000;

/**
 * The hard ceiling on a keyed run: the declared one, else twice the request deadline (60 s by
 * default). A handler the deadline's own socket answer has given up on gets as long again to finish;
 * read per call because the app declares its deadline after the boot built its stores.
 */
export function idempotencyCeilingMs(): number {
  if (config.ceilingMs !== undefined) return config.ceilingMs;
  const deadline = requestDeadlineMs();
  // `ceil`: http's screen admits a fraction, and this one counts whole milliseconds.
  return deadline > 0 ? Math.ceil(2 * deadline) : CEILING_WITHOUT_DEADLINE_MS;
}

/**
 * The boot's installer (its release removes THIS install only, in any order — `adapterSlot`), on `@ultimat3/action/adapter` and never the `.` barrel: the boot installs
 * `postgresIdempotencyStore` over its pool, and an app swaps it with `idempotencyStore:` in
 * `apps/<app>/runtime.ts`.
 */
export function installIdempotencyStore(store: IdempotencyStore): () => void {
  return storeSlot.install(store);
}

export function getIdempotencyStore(): IdempotencyStore {
  return storeSlot.current();
}

/** Test-only. A process configures its idempotency once at boot and never reconfigures it. */
export function resetIdempotency(): void {
  config = DEFAULT_IDEMPOTENCY_CONFIG;
  storeSlot.reset();
  baseStore = memoryIdempotencyStore();
}

/**
 * Boot, never the first request — `registerAction` calls it, which every registration path funnels
 * through and which necessarily runs before a route is mounted. A per-process store under a
 * `'shared'` declaration is not a smaller guarantee, it is no guarantee: the retry that lands on
 * another replica finds no record and re-runs the handler, so an `idempotent: true` action charges
 * twice with nothing in any log to say it did. A store that declares no scope is refused too —
 * what cannot be shown to be shared is not assumed to be.
 */
export function assertIdempotencyScope(
  declared: IdempotencyConfig = idempotencyConfig(),
  store: IdempotencyStore = getIdempotencyStore(),
): void {
  if (declared.scope !== 'shared') return;
  if (store.scope !== 'shared') throw new IdempotencyNotSharedError(store.scope);
}

export interface IdempotentOutcome<T> {
  readonly value: T;
  readonly replayed: boolean;
}

/**
 * Replay-or-run. Six outcomes: fresh run, replay of a settled record, replay of a FAILED record,
 * X_IDEMPOTENCY_CONFLICT for a payload mismatch, X_IDEMPOTENCY_CONFLICT for a duplicate still in
 * flight, and X_IDEMPOTENCY_REPLAYED_FAILURE for a run that was lost (`idempotency-lease.ts`).
 *
 * **Everything `run()` throws is treated as possibly-committed.** `guardAction()` and `parseActionInput`
 * both run before this gate is reached (`invoke.ts`), so by the time `run` is called the only
 * things left are the handler and `validateOutput` — and the second of those throws *after* the
 * first has committed. Releasing the reservation there is what turned a rounding change in an
 * output schema into a second charge: `X_OUTPUT_INVALID` dropped the record, and the client's
 * automatic retry re-ran a handler that had already taken the money. So the failure is SETTLED
 * and replayed, and `release` is reserved for a failure nothing was done before: `beforeRun`'s, and
 * one the app itself says so of, a `routineRefusal()` that names when to come back.
 */
export interface WithIdempotencyOptions {
  /**
   * Called only for a reservation this call CREATED, before `run` — `invoke`'s rate-limit spend
   * for a key its pre-parse peek took for a replay (a stale record reclaimed in between). A throw
   * here is a PRE-handler failure, so the reservation is released, never settled: a refusal is not
   * the key's outcome, and a retry once the bucket refills must still be able to run.
   */
  readonly beforeRun?: () => Promise<void>;
  /** This call's ceiling, in ms, over `idempotencyCeilingMs()`. Past it the failure is settled. */
  readonly ceilingMs?: number | undefined;
  /**
   * The input as the caller sent it, where `input` is what this build's schema made of it. A retry
   * repeats the one to the letter; the other changes with the schema, and a release that added a
   * field with a default answered the retry of a saved write `X_IDEMPOTENCY_CONFLICT`.
   */
  readonly sent?: unknown;
  /**
   * Forget a run that threw instead of settling its failure, so the next one runs. Only for a key a
   * PERSON sends again (`form-gate.ts`): a page left open replays its key at every press, and a
   * failure kept for the window would answer them all. A client's key keeps the default: its retry
   * is a machine's, and a run that threw may have charged.
   */
  readonly releaseFailure?: boolean | undefined;
}

export async function withIdempotency<T>(
  store: IdempotencyStore,
  key: string,
  input: unknown,
  run: () => Promise<T>,
  options: WithIdempotencyOptions = {},
): Promise<IdempotentOutcome<T>> {
  const ceilingMs = finiteCount(
    'withIdempotency',
    'ceilingMs',
    options.ceilingMs ?? idempotencyCeilingMs(),
    1,
  );
  const request = 'sent' in options ? { input, sent: { value: options.sent } } : { input };
  const requestHash = requestFingerprint(request);
  const reservation = await store.reserve(key, requestHash, leaseFor(ceilingMs));
  const { created } = reservation;
  const reserved = reservation.record;
  // Keyed fingerprints, and the request side is the caller's to vary: compared in constant time.
  if (!timingSafeEqual(reserved.requestHash, requestHash))
    assertSamePayload(key, reserved.requestHash, request);
  const record = created ? reserved : await endLostRun(store, reserved);
  if (!created) {
    if (record.status === 'in-flight') throw new IdempotencyConflictError(key, 'in-flight');
    // The write this answers for was another request's. Without this one's position on the answer, the
    // page it sends the caller to may be read from a replica that has not replayed it: a 404.
    answersForAWrite();
    if (record.status === 'failed') throw new IdempotencyReplayedFailureError(key, record.failure);
    // The stored value lost a credential at rest: serving it would hand `[redacted]` back as the
    // answer, so the replay is refused — and, like any replay, spends and runs nothing.
    if (record.redacted === true) throw new IdempotentReplayRedactedError(key);
    // The stored value is the previous return of this very handler.
    return { value: record.value as T, replayed: true };
  }
  if (options.beforeRun !== undefined) {
    try {
      await options.beforeRun();
    } catch (error) {
      // A refusal is not the key's outcome: a retry inside the window may still run.
      await dropReservation(store, key, record.id);
      throw error;
    }
  }
  // A run under a key is OWED its end: the orphan finishing is what makes the replay answer success.
  // An aborted `ctx.signal` would fail its vendor call, `settleFailure` would run, and the key would
  // replay a failure. The COMMIT of a transaction around this gate sits outside the scope below, so
  // that root is marked too, and the settle rides it. A reclaimed reservation still fences its own.
  // The escape removes every bound the request had, so the ceiling below is the one it has.
  carrySettleOnCommit();
  let value: T;
  try {
    value = await runWithinCeiling(key, ceilingMs, run);
  } catch (error) {
    // A refusal that says when to come back is the app's word that nothing was done: kept, the retry
    // sent exactly then would be answered with it for the whole window.
    const forget = options.releaseFailure === true || isRefusedForNow(error);
    if (!forget) await settleFailure(store, key, record.id, error);
    // Past its ceiling the handler may still be going, and freeing the key would start a second one
    // beside it. The record stays until the lease ends; whoever asks then finds the run lost.
    else if (!(error instanceof IdempotencyRunCeilingError))
      await dropReservation(store, key, record.id);
    throw error;
  }
  // Outside the `try` on purpose: a `settle` that refuses is itself post-commit, and the record
  // stays in flight rather than being released — a retry then gets a 409 it can act on instead of
  // re-running a handler that has already committed.
  //
  // `record.id` is THIS reservation's, so a straggler from an attempt whose window has since
  // lapsed cannot land on the replacement that reclaimed the key.
  //
  // Inside a transaction the shared store settles on that transaction's connection, so "settled"
  // and "the write is durable" are one COMMIT — and a settle that lost its reservation THROWS
  // (`X_IDEMPOTENCY_RESERVATION_LOST`), which is the rollback of an attempt a retry replaced.
  //
  // The CALLER gets `value` whole; the store gets the resting copy, so an answer carrying a
  // credential is never written down in plaintext for the window (#591).
  const resting = restingAnswer(value);
  if (!jsonRepresentable(resting.value)) {
    const refusal = new IdempotencyOutputUnserializableError(key);
    await settleFailure(store, key, record.id, refusal);
    throw refusal;
  }
  await recordEnd(() => store.settle(key, resting.value, record.id, resting.redacted));
  return { value, replayed: false };
}

/**
 * Release THIS reservation's id: one reclaimed meanwhile is no longer ours to drop. A release the
 * store refuses never replaces the refusal: the caller is owed the 429, not a driver error. The
 * reservation then stays in flight until the window lapses (an autocommit one is never reclaimed
 * early), so a retry inside it is a 409 — logged, so it is findable.
 */
async function dropReservation(store: IdempotencyStore, key: string, id: string): Promise<void> {
  try {
    await recordEnd(() => store.release(key, id));
  } catch (storeError) {
    logger.error('action.idempotency.release-refused', { key, error: storeError });
  }
}

/**
 * Whether a store can write this down. Tested HERE so both stores answer alike: memory holds any
 * value, and Postgres throws from its own `JSON.stringify`. A resting copy has no `toJSON` left to
 * run, so this calls no app code. `undefined` passes and rests as `null` (JSON has no `undefined`):
 * the replay goes through the action's `output` schema, and that schema answers for its shape.
 * Text `jsonb` refuses counts too: Postgres alone would raise it, after the handler ran.
 */
function jsonRepresentable(value: unknown): boolean {
  try {
    const text = JSON.stringify(value);
    return text === undefined || jsonbRefusal(text) === undefined;
  } catch {
    return false;
  }
}

/**
 * A stored fingerprint that is not this request's exact string. One keyed under a secret this
 * process does not hold — the signing secret rotated inside the window — or in no form this build
 * reads (a bare pre-v24 hash) cannot be checked either way, and is answered by its STATUS alone:
 * replay, never re-run. Refusing it would 409 every honest retry across a rotation; running it
 * would be the double charge. What is lost for that window only is the "same key, different body"
 * diagnosis, and a warning says so.
 */
function assertSamePayload(key: string, stored: string, request: KeyedRequest): void {
  const verdict = sameRequest(stored, request);
  if (verdict === 'mismatch') throw new IdempotencyConflictError(key, 'payload-mismatch');
  if (verdict === 'unverifiable')
    logger.warn('action.idempotency.fingerprint-unverifiable', { key });
}

/**
 * Record the failure, and never let recording it replace the failure itself. A store that refuses
 * here would otherwise surface as the caller's error, hiding the `X_OUTPUT_INVALID` or the
 * handler's own throw that is the thing worth reading — the same rule `auditThrew` follows.
 */
async function settleFailure(
  store: IdempotencyStore,
  key: string,
  reservationId: string,
  error: unknown,
): Promise<void> {
  const { fail } = store;
  if (fail === undefined) {
    // Deliberately NOT `release`. A store with no failure slot cannot say "this already ran", and
    // the retry-safe reading of that is "refuse the retry", not "run it again".
    logger.warn('action.idempotency.failure-unrecorded', { key });
    return;
  }
  try {
    await recordEnd(() => fail.call(store, key, failureOf(error), reservationId));
  } catch (sinkError) {
    // Never the error's own text: rendering an `unknown` into a message is the second throw this
    // branch exists to prevent. The logger takes it as a field and shapes it itself.
    logger.error('action.idempotency.fail-refused', { key, error: sinkError });
  }
}

/**
 * A throw, flattened to the four fields a replay is rebuilt from. A non-`UltimateError` — a `row:`
 * loader's `TypeError`, a driver's own error — carries no stable code, so the record takes
 * `X_IDEMPOTENCY_REPLAYED_FAILURE` and says exactly that rather than inventing a code an app
 * might match on.
 */
function failureOf(error: unknown): IdempotencyFailure {
  if (!isUltimateError(error)) {
    return {
      code: 'X_IDEMPOTENCY_REPLAYED_FAILURE',
      cause: 'the first attempt under this key threw a value that is not an UltimateError',
      fix: 'x logs tail --json   # in dev; elsewhere your log index: find the first attempt, fix its cause, then send a fresh Idempotency-Key',
    };
  }
  return {
    code: error.code,
    cause: error.cause,
    fix: error.fix,
    docs: error.docs,
  };
}
