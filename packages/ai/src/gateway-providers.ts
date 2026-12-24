// Single responsibility: which provider the gateway asks, how often, and when it stops asking one
// that is down. The retry loop across providers, the backoff mapping, the retryable test, and one
// core `breaker()` per provider: a provider down for an hour cost `attempts` calls plus backoff on
// EVERY call; behind its breaker it costs `attempts × failures` per cooldown, then none.

import type { Breaker, BreakerTicket, Random, RetryPolicy } from '@ultimat3/core';
import {
  backoffDelay,
  breaker,
  isRetryableStatus,
  isUltimateError,
  jitterStatedDelay,
  renderThrowable,
  settleWith,
  statedDelayMs,
  stringField,
  systemClock,
  tryUseContext,
} from '@ultimat3/core';
import { AiProviderUnavailableError } from './errors';
import type { ModelFallbackClass } from './model-fallback';
import { transportFallbackClass } from './model-fallback';
import type { ModelId } from './models';
import type { GenerateResult, Provider } from './provider';
import {
  isIdleTimeout,
  TIMEOUT_TRANSPORT_CODE,
  UNAVAILABLE_TRANSPORT_CODES,
} from './transport-codes';

/**
 * `providerGateway({ breaker })`: the breaker each provider sits behind, by a function of the
 * provider (one spelling: build it with core's `breaker()`); `'off'` declines. Absent, one per
 * provider name at `DEFAULT_GATEWAY_BREAKER`.
 */
export type GatewayBreakerOption = ((provider: Provider) => Breaker) | 'off';

/** Five consecutive exhausted passes open a provider for thirty seconds. */
export const DEFAULT_GATEWAY_BREAKER = Object.freeze({ failures: 5, cooldownMs: 30_000 });

/**
 * The longest `Retry-After` the default policy waits out. A minute covers the refill a rate limit
 * names; `DEFAULT_GATEWAY_RETRY.max` caps a computed backoff, and read as this one it would refuse
 * most of them. An app's own `retry.max` is the cap it declared, for a stated wait too.
 */
export const DEFAULT_STATED_WAIT_MS = 60_000;

/** The one code `attempt` may collect into. Every other coded refusal is the caller's answer. */
const PROVIDER_UNAVAILABLE = 'X_AI_PROVIDER_UNAVAILABLE';

/**
 * The wait before `attempt + 1`: core's `backoffDelay` over core's `RetryPolicy`, every curve field
 * the policy's own (`DEFAULT_GATEWAY_RETRY` is full jitter). `gateway-backoff.test.ts` pins the
 * refusal of a non-finite bound and the clamped negative base.
 */
export function backoffMs(policy: RetryPolicy, attempt: number, random?: Random): number {
  return backoffDelay({
    attempt,
    base: policy.base,
    max: policy.max,
    factor: policy.factor,
    curve: policy.curve,
    jitter: policy.jitter,
    random,
  });
}

/** The wait a host named, by core's one rule: a floor, its spread on top — bare under `jitter: 'none'`. */
const statedWaitMs = (policy: RetryPolicy, askedMs: number, random?: Random): number =>
  policy.jitter === 'none' ? askedMs : jitterStatedDelay(askedMs, policy.max, random);

/**
 * Retryable = the request was well formed and the provider was momentarily unable. A 400 is
 * never retried: the same body produces the same rejection and only burns the budget. The status
 * half is core's `isRetryableStatus`; the `code` half has no equivalent in core (a socket that
 * timed out never produced a status).
 */
export function isRetryable(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  // A `Provider` is the APP's object: `e.status` is a getter call and, on a `Proxy`, a trap. A
  // value that fights being read cannot be SHOWN to be retryable, so it fails closed.
  try {
    const e = error as { status?: unknown; code?: unknown };
    if (typeof e.status === 'number') return isRetryableStatus(e.status);
    return (
      typeof e.code === 'string' &&
      (e.code === TIMEOUT_TRANSPORT_CODE || UNAVAILABLE_TRANSPORT_CODES.has(e.code))
    );
  } catch {
    return false;
  }
}

/** One breaker per provider name, made on first use. `undefined` under `'off'`. */
export function providerBreakers(
  option: GatewayBreakerOption | undefined,
): (provider: Provider) => Breaker | undefined {
  if (option === 'off') return () => undefined;
  if (option !== undefined) return option;
  const gates = new Map<string, Breaker>();
  return (provider) => {
    let gate = gates.get(provider.name);
    if (gate === undefined) {
      gate = breaker({ name: `ai.${provider.name}`, ...DEFAULT_GATEWAY_BREAKER });
      gates.set(provider.name, gate);
    }
    return gate;
  };
}

/** A pass that ran out: a failure about the provider, unless the caller went away meanwhile. */
const exhausted = (gate: Breaker | undefined, ticket: BreakerTicket | undefined): void => {
  if (tryUseContext()?.signal.aborted === true) gate?.released(ticket);
  else gate?.failed(ticket);
};

export interface AttemptInput {
  readonly model: ModelId;
  readonly candidates: readonly Provider[];
  readonly retry: RetryPolicy;
  /** Handed the request's signal, so a caller that goes away ends the wait. */
  readonly sleep: (ms: number, signal?: AbortSignal | undefined) => Promise<void>;
  readonly random: Random | undefined;
  readonly gateOf: (provider: Provider) => Breaker | undefined;
  readonly call: (provider: Provider) => Promise<GenerateResult>;
  /** When the whole call began — a `fallbackModels` chain shares one `timeBudgetMs`. */
  readonly startedAt?: number;
  /** The clock `startedAt` was read from; `systemClock` absent. */
  readonly monotonic?: () => number;
  /** The longest `Retry-After` waited out on one host; `retry.max` absent. */
  readonly statedMaxMs?: number;
  /** A later model of a chain: the budget is checked before its FIRST call too. */
  readonly continuing?: boolean;
  /** The request's own signal: whose timeout a `TimeoutError` was (`isIdleTimeout`). */
  readonly signal?: AbortSignal | undefined;
}

/** What the ambient request has left, in ms: `Infinity` with no context or no deadline. */
function ambientLeftMs(): number {
  const ctx = tryUseContext();
  if (ctx === undefined || ctx.deadlineAt === null) return Number.POSITIVE_INFINITY;
  return ctx.deadlineAt - ctx.now().getTime();
}

/**
 * The delay every host asked named, in seconds, soonest first — or `undefined` when one of them
 * named none, and may answer sooner. What the exhausted error tells a job's retry and an HTTP client.
 */
function soonestStated(stated: readonly (number | undefined)[]): number | undefined {
  const named = stated.filter((ms): ms is number => ms !== undefined);
  if (named.length === 0 || named.length !== stated.length) return undefined;
  return Math.ceil(Math.min(...named) / 1_000);
}

/**
 * Try every provider that serves the model, retrying each on a retryable failure with full-jitter
 * backoff — or after the wait the host itself named — skipping one whose breaker is open: no call,
 * no sleep. This loop falls back across
 * PROVIDERS serving one model, never across models: a model swap is only ever the request's own
 * declared `fallbackModels` (`./model-fallback`), which this loop's thrown verdict feeds. The
 * provider that answered is stamped onto the result.
 */
export async function attemptProviders(input: AttemptInput): Promise<GenerateResult> {
  const { model, retry } = input;
  const failures: string[] = [];
  // The model chain's verdict (`./model-fallback`): the first declared class seen, and whether
  // EVERY failure had one — a single deterministic answer means the next model is not asked.
  let fallback: ModelFallbackClass | undefined;
  let classed = true;
  const classify = (reason: ModelFallbackClass | undefined): void => {
    if (reason === undefined) classed = false;
    else fallback ??= reason;
  };
  /** The wait each provider asked for in its last failure, in the order they were tried. */
  const stated: (number | undefined)[] = [];
  const unavailable = (): AiProviderUnavailableError =>
    new AiProviderUnavailableError({
      model,
      attempts: failures,
      fallback: classed ? fallback : undefined,
      retryAfterSeconds: soonestStated(stated),
    });
  // Read once, and only compared when a budget is set: core's `retryLoop` rule — a wait that would
  // end past `timeBudgetMs` is never started, across every provider (and model) of this call.
  const monotonic = input.monotonic ?? (() => systemClock.monotonic());
  const startedAt = input.startedAt ?? monotonic();
  const overruns = (delayMs: number): boolean =>
    retry.timeBudgetMs !== undefined && monotonic() - startedAt + delayMs > retry.timeBudgetMs;
  /** The caller's own time: what is left of the budget, or of the request it runs under. */
  const leftMs = (): number =>
    Math.min(
      retry.timeBudgetMs === undefined
        ? Number.POSITIVE_INFINITY
        : startedAt + retry.timeBudgetMs - monotonic(),
      ambientLeftMs(),
    );
  const statedMaxMs = input.statedMaxMs ?? retry.max;
  // Calls this loop made. The very first call of a whole call always goes out; every later one —
  // the next provider, the next model's first — is checked against the budget first, exactly as a
  // wait is: a budget spent by the last attempt is spent, whoever would be asked next.
  let made = 0;
  if (input.candidates.length === 0) {
    throw new AiProviderUnavailableError({
      model,
      attempts: [`no provider serves ${model}`],
      unserved: true,
    });
  }
  for (const provider of input.candidates) {
    const gate = input.gateOf(provider);
    const ticket = gate?.admit();
    stated.push(undefined);
    if (gate !== undefined && ticket === undefined) {
      failures.push(`${provider.name}: breaker open`);
      classify('unavailable');
      continue;
    }
    for (let attempt = 1; attempt <= retry.attempts; attempt += 1) {
      if ((made > 0 || input.continuing === true) && overruns(0)) {
        // Nothing was sent: the probe goes back, and the next model is not asked either.
        gate?.released(ticket);
        failures.push(`${provider.name}: retry.timeBudgetMs spent before this call`);
        classed = false;
        throw unavailable();
      }
      made += 1;
      try {
        const answer = { ...(await input.call(provider)), provider: provider.name };
        gate?.succeeded(ticket);
        return answer;
      } catch (error) {
        // A coded refusal that is NOT `X_AI_PROVIDER_UNAVAILABLE` reaches the caller verbatim: it
        // was raised before the socket opened, and the same rejection waits on every provider. The
        // provider did not fail, so its breaker hears an answer. `stringField`, never `error.code`:
        // the value came from an app's `Provider`, and a property read on it can trap.
        if (isUltimateError(error) && stringField(error, 'code') !== PROVIDER_UNAVAILABLE) {
          // The breaker's own verdict: a caller's abort (`X_ABORTED`, `X_DRAINING`) gives the probe
          // back and closes nothing; a local refusal is the provider answering.
          if (gate !== undefined) settleWith(gate, gate.judge(error), ticket);
          throw error;
        }
        // `renderThrowable`: this line becomes a `cause`, and a renderer that throws would replace
        // the coded refusal with a `TypeError`. It bounds a provider's 1 MB body too.
        failures.push(`${provider.name}#${attempt}: ${renderThrowable(error)}`);
        if (isIdleTimeout(error, input.signal)) {
          classify('timeout');
          exhausted(gate, ticket);
          break;
        }
        classify(transportFallbackClass(error));
        if (!isRetryable(error)) {
          // A 400 is the provider answering: it is up, and a 400 never opens its breaker.
          gate?.succeeded(ticket);
          break;
        }
        if (attempt === retry.attempts) {
          exhausted(gate, ticket);
          break;
        }
        const asked = statedDelayMs(error);
        stated[stated.length - 1] = asked;
        const left = leftMs();
        if (asked !== undefined && asked > Math.min(statedMaxMs, left)) {
          // Asked sooner it refuses again, and the caller has no time for later: this host is left
          // at once, its class kept. No time was spent, so the next provider, and model, is asked.
          exhausted(gate, ticket);
          break;
        }
        const delayMs =
          asked === undefined
            ? backoffMs(retry, attempt, input.random)
            : Math.min(left, statedWaitMs(retry, asked, input.random));
        if (asked === undefined && overruns(delayMs)) {
          exhausted(gate, ticket);
          // The call's time is spent: the next model would only spend more of it.
          classed = false;
          throw unavailable();
        }
        await input.sleep(delayMs, input.signal).catch((stopped: unknown) => {
          // The caller went away mid-wait: the next call is refused by the same signal, and reported
          // as every aborted call is. Any other rejection is the injected sleep's own.
          if (input.signal?.aborted !== true) throw stopped;
        });
      }
    }
  }
  throw unavailable();
}

/**
 * The provider a STREAM goes to: the first serving the model whose breaker admits it, with its
 * ticket. A stream never retries (tokens already handed over cannot be replayed).
 */
export function admittedProvider(
  model: ModelId,
  providers: readonly Provider[],
  gateOf: (provider: Provider) => Breaker | undefined,
): { readonly provider: Provider; readonly ticket: BreakerTicket | undefined } {
  const candidates = providers.filter((p) => p.models.includes(model));
  if (candidates.length === 0) {
    throw new AiProviderUnavailableError({
      model,
      attempts: providers.map((p) => `${p.name}: does not serve ${model}`),
      unserved: true,
    });
  }
  for (const provider of candidates) {
    const gate = gateOf(provider);
    if (gate === undefined) return { provider, ticket: undefined };
    const ticket = gate.admit();
    if (ticket !== undefined) return { provider, ticket };
  }
  throw new AiProviderUnavailableError({
    model,
    attempts: candidates.map((p) => `${p.name}: breaker open`),
    fallback: 'unavailable',
  });
}

/** A stream's first chunk or first throw is the provider's verdict; an abandoned one says nothing. */
export function streamVerdict(
  gate: Breaker | undefined,
  ticket: BreakerTicket | undefined,
  error: unknown,
): void {
  if (gate === undefined) return;
  if (error === undefined) gate.succeeded(ticket);
  else if (tryUseContext()?.signal.aborted === true) gate.released(ticket);
  else if (isRetryable(error) || stringField(error, 'code') === PROVIDER_UNAVAILABLE) {
    gate.failed(ticket);
  } else settleWith(gate, gate.judge(error), ticket);
}
