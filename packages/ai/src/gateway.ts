// The LLM gateway: one entry point for every model call in an Ultimate app.
//
// Provider-agnostic (routes by model id), streaming, retrying with backoff on rate limits,
// budgeted, and cost-accounted in integer minor units. Everything an app does with a model
// goes through here, so budgets and accounting cannot be bypassed by a stray fetch.

import type { Breaker, Random, RetryPolicy } from '@ultimat3/core';
import { finiteCount, finiteOption, logger, renderThrowable } from '@ultimat3/core';
import { systemClock } from '@ultimat3/core/adapter';
import type { Money } from '@ultimat3/money';
import type { BudgetKeys, BudgetLimits, BudgetReservation, BudgetStore } from './budget';
import {
  assertFiniteLimits,
  BudgetLedger,
  currentBudget,
  estimateSpend,
  withBudget,
} from './budget';
import type { GatewayBreakerOption } from './gateway-providers';
import {
  admittedProvider,
  attemptProviders,
  DEFAULT_STATED_WAIT_MS,
  providerBreakers,
  streamVerdict,
} from './gateway-providers';
import {
  attemptBills,
  ceilingOf,
  failedBill,
  freeOf,
  isCacheable,
  promptCacheKey,
  settleFailure,
} from './gateway-settle';
import { generateOverModels, modelChain, streamOverModels } from './model-fallback';
import { resolveModel } from './model-resolve';
import type { ModelId } from './models';
import type { GenerateRequest, GenerateResult, Provider, StreamChunk } from './provider';
import { screenProviderOptions } from './provider-options';
import type { SamplingWire } from './sampling';
import { sentBillOf, streamBillOf } from './stream-bill';

/**
 * Response cache. Structurally satisfied by `@ultimat3/cache`'s memo/LRU tiers; declared as
 * an interface so the gateway is testable with a `Map` and so caching stays optional.
 */
export interface GatewayCache {
  get(key: string): Promise<string | undefined> | string | undefined;
  set(key: string, value: string): Promise<void> | void;
}

/**
 * The gateway's retry when `providerGateway({ retry })` names none. Core's `RetryPolicy`, the one
 * retry shape in the framework since 31.0.0: full jitter, because N workers backing off a rate limit
 * in step reproduce it.
 */
export const DEFAULT_GATEWAY_RETRY: RetryPolicy = {
  attempts: 3,
  base: 500,
  max: 8_000,
  jitter: 'full',
};

export type { GatewayBreakerOption } from './gateway-providers';
export { backoffMs, DEFAULT_GATEWAY_BREAKER, isRetryable } from './gateway-providers';
export { promptCacheKey } from './gateway-settle';

export interface ProviderGatewayInput {
  /** Tried in order for a given model. First provider that lists the model wins. */
  readonly providers: readonly Provider[];
  readonly budget?: BudgetLimits;
  readonly budgetStore?: BudgetStore;
  readonly cache?: GatewayCache;
  /**
   * Core's `RetryPolicy`, read per provider: `attempts` each, `base`/`max`/`curve`/`factor`/`jitter`
   * for the wait, and `timeBudgetMs` across the whole call, every provider included. A host's own
   * `Retry-After` is waited instead of the curve, up to `max` (a minute under the default policy)
   * and inside the caller's deadline; one that asks for longer is not asked again in this call.
   */
  readonly retry?: RetryPolicy;
  readonly defaultModel?: ModelId;
  /** Overridable so a test can run backoff without waiting. */
  sleep?(ms: number): Promise<void>;
  /**
   * The roll behind the backoff's jitter. Injectable for the same reason `sleep` is, and it was the
   * half that was missing: `Math.random()` read inline made this gateway's retry SCHEDULE provable
   * only by observing a range, so nothing asserted it and a jitter bug here would have shipped
   * green. Production never passes one.
   */
  readonly random?: Random | undefined;
  /**
   * One breaker per provider, on by default (`{ failures: 5, cooldownMs: 30_000 }`): a provider
   * whose retries ran out five passes running is skipped — no call, no sleep — until one probe
   * after the cooldown answers. Per process. `(provider) => breaker({ … })` to choose your own, `'off'` declines.
   */
  readonly breaker?: GatewayBreakerOption | undefined;
  /**
   * The clock `retry.timeBudgetMs` is read from. Injectable for the reason `sleep` and `random`
   * are: a budget that only real time can spend is a rule no unit test can hold. Production
   * passes none (`systemClock`).
   */
  readonly clock?: { monotonic(): number } | undefined;
}

export interface Gateway {
  /** The wire formats of the providers serving `model` — what `ultimate.llm.sampling.ignored` is read from. */
  samplingWires?(model: ModelId): readonly SamplingWire[];
  /**
   * Whether a provider serving `model` would send a hinted request with a cache mark — so its
   * worst-case estimate prices the prompt at the write rate. Read by `agent()`'s `costPerRun`
   * check to estimate a turn exactly as the gateway's own reservation does; absent reads as no.
   */
  marksPromptCache?(model: ModelId): boolean;
  /**
   * The model a call with none declared runs on — `providerGateway({ defaultModel })`. Read by
   * `llm()` and `agent()` after the declaration and its prompt, so the app's choice is the one
   * fallback; absent, a call naming no model is refused (`X_AI_MODEL_UNRESOLVED`) — never routed to
   * a vendor the framework picked.
   */
  readonly defaultModel?: ModelId | undefined;
  generate(request: GenerateRequest): Promise<GenerateResult>;
  stream(request: GenerateRequest): AsyncIterable<StreamChunk>;
  /** Open a budget scope. Nested gateway calls inside `fn` share one ledger. */
  scope<T>(input: { actorKey?: string; orgKey?: string }, fn: () => Promise<T>): Promise<T>;
  /** Accumulated cost of the ambient scope, or zero outside one. */
  spent(): Promise<Money>;
  /**
   * A ledger over this gateway's own `budget`, for a call made with no `scope()` open — which is
   * every call `llm()`, `agent()` and `hive()` make, each passing `budgetKeysFor(ctx.actor)` so the
   * `actor` and `org` ceilings count the caller. Required: a gateway without it ran every such call
   * under no gateway ceiling at all.
   */
  callLedger(keys: BudgetKeys): BudgetLedger;
}

export function providerGateway(input: ProviderGatewayInput): Gateway {
  return new GatewayImpl(input);
}

class GatewayImpl implements Gateway {
  private readonly config: ProviderGatewayInput;
  private readonly retry: RetryPolicy;
  private readonly sleep: (ms: number, signal?: AbortSignal | undefined) => Promise<void>;
  /** Left `undefined` rather than defaulted, so `backoffDelay` owns the one fallback to `Math.random`. */
  private readonly random: Random | undefined;
  private readonly gateOf: (provider: Provider) => Breaker | undefined;
  private readonly monotonic: () => number;

  get defaultModel(): ModelId | undefined {
    return this.config.defaultModel;
  }

  constructor(config: ProviderGatewayInput) {
    this.config = config;
    this.retry = config.retry ?? DEFAULT_GATEWAY_RETRY;
    // `attempts` is the retry loop's only exit condition and nothing screened it: `attempt <= NaN`
    // is false on the first comparison, so `attempt()` calls no provider at all and raises
    // `X_AI_PROVIDER_UNAVAILABLE` with an EMPTY attempt list — measured, "no provider could serve
    // model <id> ()" for a provider that was never asked. A floor of 1 because the field
    // is documented as total attempts INCLUDING the first, so zero of them is not a policy.
    // `base` and `max` are deliberately not screened here: `backoffDelay` refuses a non-finite one
    // already, and a NEGATIVE base is clamped to a zero wait on purpose (`gateway-backoff.test.ts`
    // pins it), which a count check here would start refusing. The budget IS screened: a NaN one
    // compares false against every elapsed time, so it would never stop anything.
    finiteCount('gateway', 'retry.attempts', this.retry.attempts, 1);
    if (this.retry.timeBudgetMs !== undefined) {
      finiteOption('gateway', 'retry.timeBudgetMs', this.retry.timeBudgetMs);
    }
    // Screened here, under the config's own key, rather than by the ledger `callLedger` builds:
    // that refused on the first CALL and named `the AI budget`, not the `gateway` to edit.
    if (config.budget !== undefined) assertFiniteLimits(config.budget, 'gateway', 'budget.');
    this.sleep = config.sleep ?? ((ms, signal) => systemClock.sleep(ms, signal));
    this.random = config.random;
    this.gateOf = providerBreakers(config.breaker);
    const clock = config.clock;
    this.monotonic = clock === undefined ? () => systemClock.monotonic() : () => clock.monotonic();
  }

  /**
   * `budget` held with no scope open. It was enforced ONLY inside `scope()`, which nothing in the
   * framework calls — so `providerGateway({ budget: { request: 100 } })` capped no call any app made.
   * A raw `generate` / `stream` outside any scope passes no keys: it has no caller to count.
   */
  callLedger(keys: BudgetKeys): BudgetLedger {
    return new BudgetLedger({
      limits: this.config.budget ?? {},
      ...(keys.actorKey !== undefined ? { actorKey: keys.actorKey } : {}),
      ...(keys.orgKey !== undefined ? { orgKey: keys.orgKey } : {}),
      ...(this.config.budgetStore !== undefined ? { store: this.config.budgetStore } : {}),
    });
  }

  scope<T>(input: BudgetKeys, fn: () => Promise<T>): Promise<T> {
    return withBudget(this.callLedger(input), fn);
  }

  async spent(): Promise<Money> {
    const ledger = currentBudget();
    if (ledger === undefined) return { minor: 0, currency: 'USD' };
    return (await ledger.report()).cost;
  }

  /**
   * The request, screened before a reservation or a socket — the ceiling, the wire bag, every model
   * of the chain registered — with the primary model resolved, and the chain to walk.
   */
  private prepared(request: GenerateRequest): {
    readonly resolved: GenerateRequest;
    readonly chain: readonly ModelId[];
  } {
    const model = resolveModel('gateway', request.model, this.config.defaultModel);
    const maxTokens = ceilingOf(request);
    screenProviderOptions(request.providerOptions);
    return {
      resolved: { ...request, model, maxTokens },
      chain: modelChain(model, request.fallbackModels),
    };
  }

  async generate(request: GenerateRequest): Promise<GenerateResult> {
    const { resolved, chain } = this.prepared(request);
    // One clock for the chain: `retry.timeBudgetMs` bounds the call, every model included.
    const startedAt = this.monotonic();
    return generateOverModels(chain, (model, index) =>
      this.generateModel({ ...resolved, model }, startedAt, index > 0),
    );
  }

  /** One model of the chain: cache, reservation, the provider loop, the record. */
  private async generateModel(
    resolved: GenerateRequest,
    startedAt: number,
    continuing: boolean,
  ): Promise<GenerateResult> {
    const model = resolveModel('gateway', resolved.model);
    const cacheKey = promptCacheKey(resolved);
    const cached = await this.recall(cacheKey);
    if (cached !== undefined) return cached;

    // Reserve against the ESTIMATE before spending anything — tokens AND money, since a
    // cheap-in-tokens call on an expensive model is still a cost cap the app declared.
    // `record` below replaces the estimate with the provider's real counts.
    const ledger = currentBudget() ?? this.callLedger({});
    // The estimate is DEBITED here, not merely checked: three concurrent calls under one ledger
    // all read the same `spent()` otherwise, all pass, and all three record against a ceiling
    // only one of them fitted.
    const reservation = await ledger?.reserve(
      estimateSpend(resolved, this.marksPromptCache(model)),
    );

    const bills = attemptBills();
    let result: GenerateResult;
    try {
      result = await attemptProviders({
        model,
        candidates: this.config.providers.filter((p) => p.models.includes(model)),
        retry: this.retry,
        sleep: this.sleep,
        random: this.random,
        gateOf: this.gateOf,
        call: (provider) => bills.run(resolved, (attempt) => provider.generate(attempt)),
        startedAt,
        monotonic: this.monotonic,
        // An app that wrote a policy chose its `max`; the default one never meant to refuse a wait
        // a host asked for.
        statedMaxMs: this.config.retry === undefined ? DEFAULT_STATED_WAIT_MS : this.retry.max,
        continuing,
        signal: resolved.signal,
      });
    } catch (error) {
      // A call that never landed must not go on holding its reservation — and one that DID land
      // and still failed (`billedOf`: the provider answered with something unusable) is recorded
      // as what it cost. Releasing it told the ledger a billed call was free. So is a long answer,
      // streamed underneath, that was cut: every attempt's bill is counted, not the last one's.
      await settleFailure(ledger, reservation, undefined, bills.failed());
      throw error;
    }
    // The provider was PAID by now. Nothing below may turn that answer into a failure: a ledger
    // that cannot book it gives the reservation back and says so, and the answer is returned.
    try {
      const { usage, cost } = bills.with(result);
      await ledger?.record(usage, cost, reservation);
    } catch (error) {
      await ledger?.release(reservation).catch(() => undefined);
      logger.warn('ai.budget.record_failed', {
        provider: result.provider ?? 'unknown',
        error: renderThrowable(error),
      });
    }
    // A refusal is not an answer, so it is not cached. Storing one would keep serving a decision
    // the classifier might not make twice, long after the prompt that provoked it was fixed. An
    // empty turn is the same case: cached, every later caller read a blank the model said once.
    if (isCacheable(result)) await this.remember(cacheKey, result);
    return result;
  }

  /**
   * The cached answer, or `undefined`. A cache that is away, or an entry nothing can read, is a
   * MISS, logged: caching is optional, so its outage costs a model call and never the answer.
   */
  private async recall(cacheKey: string): Promise<GenerateResult | undefined> {
    try {
      const cached = await this.config.cache?.get(cacheKey);
      // A hit costs nothing, so it is deliberately NOT debited from the budget, and says so:
      // carrying the stored figures, a meter summing the run billed it a second time.
      return cached === undefined ? undefined : freeOf(JSON.parse(cached) as GenerateResult);
    } catch (error) {
      logger.warn('ai.cache.read_failed', { cacheKey, error: renderThrowable(error) });
      return undefined;
    }
  }

  /**
   * The cache write, AFTER the call was paid for and recorded. A throw here must not turn that
   * answer into a failure: the caller would retry and pay for it twice. Logged, and the answer kept.
   */
  private async remember(cacheKey: string, result: GenerateResult): Promise<void> {
    try {
      await this.config.cache?.set(cacheKey, JSON.stringify(result));
    } catch (error) {
      logger.warn('ai.cache.write_failed', { cacheKey, error: renderThrowable(error) });
    }
  }

  async *stream(request: GenerateRequest): AsyncIterable<StreamChunk> {
    const { resolved, chain } = this.prepared(request);
    // A chain falls over only before the first chunk (`streamOverModels`); after it, never — nor
    // once `retry.timeBudgetMs` is spent: one clock for the call, as `generate` keeps it.
    const startedAt = this.monotonic();
    const budget = this.retry.timeBudgetMs;
    const spent = (): boolean => budget !== undefined && this.monotonic() - startedAt > budget;
    yield* streamOverModels(
      chain,
      (model) => this.streamModel({ ...resolved, model }),
      spent,
      resolved.signal,
    );
  }

  private async *streamModel(resolved: GenerateRequest): AsyncIterable<StreamChunk> {
    const model = resolveModel('gateway', resolved.model);

    // Routed BEFORE the reservation, not after it. `providerFor` throws for a registered model no
    // configured provider serves — an ordinary boot misconfiguration — and a debit taken first has
    // nothing to credit it back: the throw is outside the `finally` below, and the estimate has
    // already landed on the `BudgetStore`, which is per process and never expires. Five refused
    // streams and the org's ceiling is gone for the life of the process, with nothing ever sent.
    //
    // The streaming path does not retry AT ALL — not mid-flight, and not on the handshake either.
    // Mid-flight is the obvious one: the consumer has already been handed tokens, and replaying
    // from the top would duplicate them. The handshake is not separable from it here, because
    // `provider.stream()` is one call that yields — there is no point at which the connection is
    // open and no chunk has been delivered for a retry to hide behind. So `providerFor` picks the
    // single provider serving this model and that call stands or throws; `attempt`'s backoff and
    // its fallback across providers belong to `generate` alone. A caller that wants either uses
    // `generate`, or reconnects itself and knows what it has already shown. A declared
    // `fallbackModels` chain is the one exception, and only before the first chunk is delivered
    // (`streamOverModels`): a throw from the first pull handed the consumer nothing to duplicate.
    const { provider, ticket } = admittedProvider(model, this.config.providers, this.gateOf);
    const gate = this.gateOf(provider);
    let answered = false;

    const ledger = currentBudget() ?? this.callLedger({});
    let reservation: BudgetReservation | undefined;
    try {
      reservation = await ledger?.reserve(estimateSpend(resolved, this.marksPromptCache(model)));
    } catch (error) {
      // A refused reservation sent nothing: the half-open probe `admittedProvider` took goes back,
      // or the next healthy call would wait out a whole extra cooldown.
      gate?.released(ticket);
      throw error;
    }
    let settled = false;
    // Set BEFORE the `done` record is awaited: a store that throws there may have booked part of
    // it, and settling again from the running bill would charge the call twice.
    let recordAttempted = false;
    try {
      for await (const chunk of provider.stream(resolved)) {
        // The first chunk is the provider's verdict for its breaker: it answered.
        if (!answered) {
          answered = true;
          streamVerdict(gate, ticket, undefined);
        }
        if (chunk.type !== 'done') {
          yield chunk;
          continue;
        }
        // Settled only once `record` has LANDED. Marking it first left a store that threw here
        // holding the reservation and half the record — the `finally` saw a settled stream.
        const { usage, cost, costExact } = chunk.result;
        recordAttempted = true;
        await ledger?.record(usage, costExact ?? cost, reservation);
        settled = true;
        yield { type: 'done', result: { ...chunk.result, provider: provider.name } };
      }
    } catch (error) {
      if (!answered) {
        answered = true;
        streamVerdict(gate, ticket, error);
      }
      // Thrown after the provider reported usage: the bill is recorded, exactly as `generate` does.
      // Only when nothing settled yet — a provider that throws AFTER its `done` chunk was already
      // recorded, and releasing again would credit the ledger a second time.
      // A throw with no bill of its own — a cut socket, an abort — is billed what the wire reported.
      // An abort before the first frame, once the request was sent, is billed its prompt.
      if (!settled) {
        settled = true;
        const running = recordAttempted ? undefined : failedBill(resolved, error);
        await settleFailure(ledger, reservation, error, running);
      }
      throw error;
    } finally {
      // A stream its consumer abandoned never reached `done`. Its prompt, and every token it
      // streamed, were billed all the same: recorded from the provider's running usage, and
      // released only when no provider byte arrived (or the provider reports none).
      // Abandoned before its first frame, after the request was sent: the prompt.
      if (!settled) {
        const running = streamBillOf(resolved) ?? sentBillOf(resolved);
        await settleFailure(ledger, reservation, undefined, running);
      }
      // Abandoned before a chunk: the probe goes back, counting nothing.
      if (!answered) gate?.released(ticket);
    }
  }

  samplingWires(model: ModelId): readonly SamplingWire[] {
    return this.config.providers
      .filter((p) => p.models.includes(model))
      .flatMap((p) => (p.wire === undefined ? [] : [p.wire]));
  }

  /** Whether any provider serving `model` would send a hinted request with a cache mark. */
  marksPromptCache(model: ModelId): boolean {
    return this.config.providers.some(
      (p) => p.models.includes(model) && p.marksPromptCache?.(model) === true,
    );
  }
}
