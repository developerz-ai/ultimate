// Single responsibility: `openAiProvider()` — a `Provider` speaking the OpenAI chat-completions
// wire FORMAT, against whatever endpoint is configured.
//
// The format matters more than the vendor: Azure OpenAI, vLLM, Ollama, LiteLLM, OpenRouter,
// Together and most self-hosted company gateways serve it, so one provider plus a `baseUrl` is the
// difference between "Ultimate talks to models" and "Ultimate talks to OUR models". The request
// half is ./openai-body, the response half is ./openai-wire; this file owns the socket, the
// credential and the errors.

import type { Secret } from '@ultimat3/core';
import { isSecret, revealSecret, trimTrailingSlashes } from '@ultimat3/core';
import { ambientProxyFor } from '@ultimat3/core/outbound';
import { readAnswerBody } from './answer-body';
import { billedCall } from './billed';
import { providerFailure } from './context-overflow';
import { costOf, exactCostOf } from './cost';
import { type DetailScreen, detailOf, detailScreen } from './error-body';
import { AiKeyMissingError, AiRequestInvalidError, AiTransportError } from './errors';
import type { AiFetch } from './fetch-seam';
import { resolveModel } from './model-resolve';
import type { ModelId } from './models';
import { chatCompletionBody, sessionHeaders } from './openai-body';
import type { ChatAnswer } from './openai-wire';
import { parseChatCompletion } from './openai-wire';
import { ChatCompletionStream } from './openai-wire-stream';
import type { ProviderCacheRow, ProviderPromptCache } from './prompt-cache';
import { promptCacheRule } from './prompt-cache';
import { screenCacheRows } from './prompt-cache-rows';
import type {
  GenerateRequest,
  GenerateResult,
  Provider,
  StreamChunk,
  TokenUsage,
} from './provider';
import { estimateInputTokens, estimateTextTokens, requiresStreaming } from './provider';
import { readSse } from './sse';
import { trackSent, trackStreamBill } from './stream-bill';
import { estimatedCounts } from './token-usage';
import { assertToolArguments } from './tool-arguments';
import type { LlmToolCall } from './tools';

const API_KEY_ENV = 'OPENAI_API_KEY';
const DEFAULT_BASE_URL = 'https://api.openai.com/v1';

export interface OpenAiProviderInput {
  /**
   * A `Secret` for preference — it redacts by value, so the same key is safe in a log line, an
   * error `meta` and a snapshot. A plain string is accepted because an env var already is one.
   * Reads `OPENAI_API_KEY` when omitted; absent at call time is a labelled throw.
   */
  readonly apiKey?: Secret | string;
  /**
   * The endpoint, minus `/chat/completions`. THIS is what makes the provider vendor-neutral —
   * `http://localhost:11434/v1` is Ollama, `http://vllm:8000/v1` is vLLM, and an Azure deployment
   * URL with its `?api-version=` query works as written: a query on the base is carried onto the
   * request rather than swallowed by the path.
   */
  readonly baseUrl?: string;
  /**
   * The ids this endpoint serves. Required, and the provider's OWN list rather than the registry's,
   * for the reason `AnthropicProvider.models` is: an app's internal model must not be routed
   * somewhere that has never heard of it. On Azure these are DEPLOYMENT names, not model names.
   */
  readonly models: readonly ModelId[];
  /** Extra headers — OpenRouter's attribution pair, a gateway's tenant header. Merged last. */
  readonly headers?: Readonly<Record<string, string>>;
  /**
   * Which header carries the key. `bearer` is `Authorization: Bearer …`, the format's default;
   * `api-key` is Azure's. One knob rather than two ways to pass a credential, so the key stays
   * boxed in a `Secret` until the header is built.
   */
  readonly auth?: 'bearer' | 'api-key';
  /**
   * What this provider is called on a span and in a failure list. Default `openai`. Worth setting
   * when two endpoints speaking this format serve one model — `provider` on the result is the only
   * thing that says which of them answered.
   */
  readonly name?: string;
  /**
   * What this endpoint does with a cache hint, when `PROMPT_CACHE_RULES` does not name its host —
   * a company gateway fronting a marking family:
   * `{ rules: [{ model: 'anthropic/', marks: 'parts', session: 'x-session-id' }] }`. Read before the
   * table, first match by model prefix. This wire speaks `parts` or `none`, and carries a session as
   * `x-session-id`, `prompt_cache_key` or `none`; anything else is `X_AI_REQUEST_INVALID` here.
   */
  readonly promptCache?: ProviderPromptCache;
  /** Injectable so a test can assert the request body without a network. Defaults to `fetch`. */
  readonly fetch?: AiFetch;
}

/**
 * A provider for any endpoint speaking the OpenAI chat-completions format.
 *
 * ```ts
 * // OpenAI
 * openAiProvider({ apiKey: openAiKey, models: [appModel] })   // ids your app registerModel-ed
 * // a company gateway, vLLM, Ollama — same class, one different field
 * openAiProvider({ apiKey: gatewayKey, baseUrl: 'https://llm.acme.internal/v1', models: ['acme-70b'] })
 * ```
 */
export function openAiProvider(input: OpenAiProviderInput): Provider {
  return new OpenAiProvider(input);
}

class OpenAiProvider implements Provider {
  readonly wire = 'openai' as const;
  readonly name: string;
  readonly models: readonly ModelId[];
  private readonly config: OpenAiProviderInput;
  private readonly cacheRows: readonly ProviderCacheRow[];

  // `| undefined` for the reason `AnthropicProvider`'s is: no argument at all, from plain JS or a
  // cast, is the empty-list boot mistake and gets its coded refusal, never a TypeError.
  constructor(config: OpenAiProviderInput | undefined) {
    if (config === undefined || (config.models ?? []).length === 0) {
      // A provider serving nothing can never be routed to, so it is a boot mistake that would
      // otherwise surface as "no provider serves <model>" — a true statement about the wrong thing.
      throw new AiRequestInvalidError({
        detail:
          'openAiProvider was given an empty models list, so the gateway can never route to it',
        fix: "openAiProvider({ …, models: ['<id>'] })   # the ids your endpoint serves, each one your app registerModel-ed",
      });
    }
    this.name = config.name ?? 'openai';
    this.models = config.models;
    this.config = config;
    this.cacheRows = screenCacheRows('openai', config.promptCache);
  }

  marksPromptCache(model: ModelId): boolean {
    return promptCacheRule('openai', this.config.baseUrl, model, this.cacheRows).marks === 'parts';
  }

  /**
   * Above `STREAM_ONLY_MAX_TOKENS` this runs the streaming transport and assembles the result,
   * for the reason the Anthropic provider does: a non-streaming request that large sits on an
   * open socket past the HTTP timeout and fails after the completion was generated and billed.
   */
  async generate(request: GenerateRequest): Promise<GenerateResult> {
    // Resolved BEFORE the socket: a direct call naming no model is refused here, never answered on
    // this provider's first listed model — the app's three places are the only ones.
    const model = resolveModel('provider', request.model);
    if (requiresStreaming({ ...request, model })) return this.assemble(request);
    const cache = { baseUrl: this.config.baseUrl, cacheRows: this.cacheRows };
    const cacheRule = promptCacheRule('openai', cache.baseUrl, model, cache.cacheRows);
    const { response, screen } = await this.send(
      model,
      chatCompletionBody({ request, model, stream: false, provider: this.name, ...cache }),
      false,
      request,
      sessionHeaders(request, cacheRule),
    );
    const body = await readAnswerBody(response, this.name, screen);
    const answer = parseChatCompletion(body, this.name, screen);
    return this.result(request, model, answer);
  }

  async *stream(request: GenerateRequest): AsyncIterable<StreamChunk> {
    const model = resolveModel('provider', request.model);
    const cache = { baseUrl: this.config.baseUrl, cacheRows: this.cacheRows };
    const cacheRule = promptCacheRule('openai', cache.baseUrl, model, cache.cacheRows);
    const { response, screen } = await this.send(
      model,
      chatCompletionBody({ request, model, stream: true, provider: this.name, ...cache }),
      true,
      request,
      sessionHeaders(request, cacheRule),
    );
    if (response.body === null) {
      throw new AiTransportError({
        provider: this.name,
        status: response.status,
        detail: 'a streaming response arrived with no body',
      });
    }
    const completion = new ChatCompletionStream(this.name, screen);
    // A stream that stops before `done` is billed what arrived; the prompt estimated only if read.
    trackStreamBill(request, () => {
      const usage = completion.partialUsage(estimateInputTokens(request));
      return usage === undefined ? undefined : billedCall(usage, exactCostOf(model, usage));
    });
    for await (const frame of readSse(response.body, this.name)) {
      for (const chunk of completion.push(frame)) yield chunk;
      // The answer is over when the wire says so: a proxy may hold the connection open after it.
      if (completion.sentinelSeen()) break;
    }
    // The socket closed: the calls of a finished turn, for a server that never sends `[DONE]`.
    for (const chunk of completion.end()) yield chunk;
    // A connection cut mid-answer must fail, not resolve: partial text reads as a complete answer,
    // and `end_turn` would be a lie the caller has no way to detect.
    if (!completion.isComplete()) {
      throw new AiTransportError({
        provider: this.name,
        detail: 'the stream ended before a finish reason — the answer is truncated',
      });
    }
    yield { type: 'done', result: this.result(request, model, completion.state()) };
  }

  /** Drive `stream()` to its `done` chunk. It throws on a cut stream, so a partial never lands. */
  private async assemble(request: GenerateRequest): Promise<GenerateResult> {
    for await (const chunk of this.stream(request)) {
      if (chunk.type === 'done') return chunk.result;
    }
    throw new AiTransportError({
      provider: this.name,
      detail: 'the stream completed without a result',
    });
  }

  /** One parsed answer, priced. The only place `cost` is applied — the provider owns prices. */
  private result(request: GenerateRequest, model: ModelId, answer: ChatAnswer): GenerateResult {
    const usage = answer.usage ?? estimatedUsage(request, answer.text, answer.toolCalls);
    const cost = costOf(model, usage);
    // After usage is known, so a finished turn with unreadable arguments fails WITH its bill.
    assertToolArguments({ provider: this.name, model, ...answer, usage, cost });
    return {
      model,
      text: answer.text,
      toolCalls: answer.toolCalls,
      stopReason: answer.stopReason,
      stopDetails: answer.stopDetails,
      usage,
      cost,
      costExact: exactCostOf(model, usage),
    };
  }

  /**
   * The one place a request leaves the process. A non-2xx becomes an `AiTransportError` carrying
   * its status, because the gateway decides whether to retry from that status and a body parsed as
   * if it were a message would read as an empty, successful answer.
   */
  private async send(
    model: ModelId,
    body: Record<string, unknown>,
    streaming: boolean,
    request: GenerateRequest,
    extra: Readonly<Record<string, string>>,
  ): Promise<{ readonly response: Response; readonly screen: DetailScreen }> {
    const { signal } = request;
    const apiKey = this.apiKey();
    const screen = detailScreen(apiKey);
    const doFetch: AiFetch = this.config.fetch ?? fetch;
    const url = this.url();
    // The app-wide egress proxy, asked as `anthropic-provider.ts` asks it: this is not `outbound()`.
    const proxy = ambientProxyFor(url);
    // From here an abort costs the prompt (`stream-bill.ts`): the request is on its way.
    trackSent(request, model);
    const response = await doFetch(url, {
      method: 'POST',
      headers: {
        ...(this.config.auth === 'api-key'
          ? { 'api-key': apiKey }
          : { authorization: `Bearer ${apiKey}` }),
        'content-type': 'application/json',
        accept: streaming ? 'text/event-stream' : 'application/json',
        // The prompt-cache session, when the request carries one and this host routes by it.
        ...extra,
        // Last, so a caller can replace the credential header outright for a gateway that wants
        // its own scheme. Nothing here is ever logged.
        ...this.config.headers,
      },
      body: JSON.stringify(body),
      // Attached only when the caller has one — same rule, same reason, as the Anthropic half.
      ...(signal === undefined ? {} : { signal }),
      ...(proxy === undefined ? {} : { proxy }),
    });
    if (!response.ok) {
      // An overflow or the transport's code — `context-overflow.ts` decides, for both wires.
      throw providerFailure({
        provider: this.name,
        model,
        status: response.status,
        // The endpoint's own message, with the credential scrubbed out of it — `error-body.ts`
        // says why, and both providers call the same pair.
        detail: await detailOf(response, screen),
        envVar: API_KEY_ENV,
        headers: response.headers,
      });
    }
    return { response, screen };
  }

  /**
   * The credential, revealed as late as possible and never stored on the instance. Returned rather
   * than kept, so the only string that exists is the local one `send` puts in a header.
   */
  private apiKey(): string {
    const configured = this.config.apiKey;
    const value = isSecret(configured)
      ? revealSecret(configured)
      : (configured ?? Bun.env[API_KEY_ENV]);
    if (value === undefined || value === '') {
      throw new AiKeyMissingError({ provider: this.name, envVar: API_KEY_ENV });
    }
    return value;
  }

  /**
   * `<baseUrl>/chat/completions`, with any query on the base preserved. Azure's deployment URL
   * carries `?api-version=…`, and appending the path after it would send the version as part of a
   * path segment — a 404 whose cause reads like a wrong deployment name.
   */
  private url(): string {
    const base = this.config.baseUrl ?? DEFAULT_BASE_URL;
    const cut = base.indexOf('?');
    const path = trimTrailingSlashes(cut === -1 ? base : base.slice(0, cut));
    return `${path}/chat/completions${cut === -1 ? '' : base.slice(cut)}`;
  }
}

/**
 * What a call cost when the endpoint reported nothing.
 *
 * Every streamed request asks for usage (`stream_options.include_usage`), and every non-streamed
 * response carries it — but a compatible server that ignores the field leaves the budget
 * reconciling a real call against zero, which refunds the reservation in full and turns the ledger
 * into a decoration. An estimate is wrong by a few percent in the safe direction; zero is wrong by
 * all of it.
 *
 * The tool calls are output too, and for an `llm()` answer they are ALL of it: the answer is one
 * `respond` call with no text beside it, so counting `text` alone estimated it at zero.
 */
export function estimatedUsage(
  request: GenerateRequest,
  text: string,
  toolCalls: readonly LlmToolCall[],
): TokenUsage {
  let output = estimateTextTokens(text);
  for (const call of toolCalls) {
    output += estimateTextTokens(call.name) + estimateTextTokens(JSON.stringify(call.input));
  }
  return estimatedCounts({
    inputTokens: estimateInputTokens(request),
    outputTokens: output,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  });
}
