// The retry classification for this package's codes, apart from ./error-codes only because one
// file has one job. The codes, their titles and the single `registerErrorCodes` call stay in
// ./error-codes — one owner, one registration.

import type { ErrorRetry } from '@ultimat3/core';
import { registerErrorRetry } from '@ultimat3/core';
import type { AiErrorCode } from './error-codes';

/**
 * May a client run this model call again? Unclassified means `terminal` — core fails closed — and
 * until 2026-08-23 this package classified nothing, so `X_AI_PROVIDER_UNAVAILABLE` told every HTTP
 * client not to come back from the one failure the gateway's own backoff loop exists for.
 *
 * The rule, stated once: **retryable means the same call, made again, has a real chance of a
 * different answer, and costs nothing to be wrong about beyond one more attempt.** In this package
 * that is exactly one thing — a provider that could not answer. Everything else is a statement
 * about the request, the declaration, the catalogue or the money, and a second attempt buys the
 * same answer at full price.
 *
 * **Only the exception is listed.** Everything else keeps the fail-closed default rather than being
 * registered AS terminal, and the difference is not cosmetic: `@ultimat3/jobs` dead-letters a
 * registered `terminal` on attempt 1, where an unclassified code keeps the job's own attempt count.
 * That is very likely the right answer for `X_LLM_REFUSED` and `X_AI_BUDGET_EXCEEDED` — a refusal
 * re-run is a second identical bill — but it is a change to how every app's jobs fail, and it
 * belongs to whoever makes it deliberately rather than to a sweep that was fixing the retryable
 * half.
 */
export const AI_ERROR_RETRY = {
  // The transport code. A 503, a 429, a reset socket, every candidate exhausted — the request was
  // well formed and nobody could answer it yet. `retryable` and NOT `retry-after`: that spelling
  // means the responder NAMED a time, which most of these do not. The one that did — a retryable
  // status with a `Retry-After` header — says so per instance, with `meta.retryAfterSeconds` beside
  // it, the one field `statedDelayMs` reads (`providerFailure`, `AiProviderUnavailableError`).
  //
  // The half of this code that is NOT transient — "no configured provider serves this model" — is
  // an `app.config.ts` edit, and it carries a per-instance `terminal` at its two throw sites
  // instead of a second code. `UltimateError` supports that override precisely because one code can
  // be both, and registering the code here is what makes the override honoured: core reads an
  // instance `terminal` on an UNREGISTERED code as unclassified.
  X_AI_PROVIDER_UNAVAILABLE: 'retryable',
  // The two stops an unattended `agent()` run makes, REGISTERED terminal — the deliberate decision
  // the paragraph above leaves to whoever makes it. A run stopped for repeating itself repeats
  // itself again, and a run that outlived its declared deadline is the same run against the same
  // deadline: unclassified, an `agentJob` with `attempts: 3` paid for it three times.
  X_AGENT_TOOL_LOOP: 'terminal',
  X_AGENT_DEADLINE: 'terminal',
  // The four a job otherwise pays for once per attempt, for the same answer: the ceiling does not
  // move between attempts, a schema two answers failed is a prompt to edit, arguments a model
  // broke on this request are a schema to simplify, and a refused handle is refused again. The
  // caller changes the declaration or starts a new run; retrying only re-bills.
  X_LLM_TRUNCATED: 'terminal',
  X_LLM_OUTPUT_INVALID: 'terminal',
  X_LLM_TOOL_ARGUMENTS_INVALID: 'terminal',
  X_AGENT_TRANSCRIPT_INVALID: 'terminal',
  // A run whose `offerTools()` named an undeclared tool names it again on the next attempt: the
  // fix is the declaration or the app's own rule, never a retry.
  X_AGENT_TOOL_UNDECLARED: 'terminal',
  // A run whose transcript outgrew the window outgrows it again: the attempt starts from the same
  // input, takes the same turns and reaches the same size. The fix is `compact` or the model.
  X_AGENT_CONTEXT_EXHAUSTED: 'terminal',
  // A provider refused the request as over the window: the same request overflows on every
  // attempt and every provider. Was the transport code, `retryable`, until 2026-11 — an `agentJob`
  // re-bought every turn of the run to reach the same 400 three times.
  X_AI_CONTEXT_OVERFLOW: 'terminal',
  // A parked run waits for an answer from outside. An attempt that starts it over buys every turn
  // again and asks the person a second time; the job that ran it stores the handle and ends.
  X_AGENT_PARKED: 'terminal',
  // A strict call that broke its schema on the turn and on the resend: a schema to edit, and a job
  // that starts over buys every turn again to reach it. Registered `terminal`, so that a breaker,
  // which reads the CODE, never counts it against a provider that is up. The other half of the code,
  // a finish reason nobody knows, says `retryable` per instance and keeps a job's own attempts.
  X_AI_PROVIDER_UNEXPECTED: 'terminal',
} as const satisfies Readonly<Partial<Record<AiErrorCode, ErrorRetry>>>;

// `Partial`, so the table may be a subset — but every key is still checked against the declared set,
// so a typo or a renamed code is a build error rather than a classification nothing ever throws.
registerErrorRetry(AI_ERROR_RETRY);
