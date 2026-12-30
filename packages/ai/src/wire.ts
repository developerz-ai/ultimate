// Single responsibility: reading what the Anthropic Messages API sends back — the `usage` and
// `stop_reason` shapes both transports share, and the assembler that turns one SSE stream into
// `StreamChunk`s.
//
// Split from provider.ts so the request half (what we send) and the response half (what we
// read) stay separately readable, and so the assembler can be driven frame by frame in a test
// with no socket, which is the only way to cover a stream that arrives out of order or stops
// half way. Imports from provider.ts are types only — the dependency runs one way.

import { renderThrowable } from '@ultimat3/core';
import type { DetailScreen, InBandError } from './error-body';
import { inBandErrorOf, unkeyedDetail } from './error-body';
import { AiTransportError } from './errors';
import type { CacheCounter, StopDetails, StopReason, StreamChunk, TokenUsage } from './provider';
import type { SseFrame } from './sse';
import { streamedTokens } from './stream-bill';
import type { TokenCounts } from './token-usage';
import { usageStating } from './token-usage';
import type { MalformedToolCall } from './tool-arguments';
import { parseToolArguments } from './tool-arguments';
import type { LlmToolCall } from './tools';

export const ZERO_USAGE: TokenUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
};

const USAGE_FIELDS: Readonly<Record<keyof TokenCounts, string>> = {
  inputTokens: 'input_tokens',
  outputTokens: 'output_tokens',
  cacheReadTokens: 'cache_read_input_tokens',
  cacheWriteTokens: 'cache_creation_input_tokens',
};

/** Every counter, zero filled — what a completed non-streaming response reports. */
export function parseUsage(raw: unknown): TokenUsage {
  const reported = parsePartialUsage(raw);
  return usageStating({ ...ZERO_USAGE, ...reported }, statedIn(reported));
}

const statedIn = (reported: Partial<TokenCounts>): ReadonlySet<CacheCounter> =>
  new Set(
    (['cacheReadTokens', 'cacheWriteTokens'] as const).filter((key) => reported[key] !== undefined),
  );

/**
 * Only the counters the payload actually carries. A stream reports usage twice — an opening
 * `message_start` and a closing `message_delta` — and zero filling the second would erase the
 * cache counters the first one carried, silently under-reporting spend.
 */
export function parsePartialUsage(raw: unknown): Partial<TokenCounts> {
  const record = asRecord(raw);
  if (record === undefined) return {};
  const usage: Partial<Record<keyof TokenCounts, number>> = {};
  for (const [field, wire] of Object.entries(USAGE_FIELDS) as [keyof TokenCounts, string][]) {
    const value = record[wire];
    // Floored at zero, and finite: usage is the provider's number, a negative one becomes a
    // negative `cost`, and `MemoryBudgetStore.add` reads a negative debit as a CREDIT — releasing
    // an unspent reservation is one — so an unclamped `-1` tops the ledger up instead of
    // under-reporting it. `NaN` propagates the same way through every later sum.
    if (typeof value === 'number' && Number.isFinite(value)) usage[field] = Math.max(0, value);
  }
  return usage;
}

const STOP_REASONS: readonly StopReason[] = [
  'end_turn',
  'max_tokens',
  'stop_sequence',
  'tool_use',
  'pause_turn',
  'refusal',
  'model_context_window_exceeded',
];

/**
 * FAILS CLOSED: a reason this list does not know is read as `max_tokens`. It fell back to
 * `end_turn`, so `model_context_window_exceeded` — a cut-off answer — was parsed as a complete
 * one. A provider's new reason is far likelier to be a way of stopping early than of finishing.
 */
export function parseStopReason(raw: unknown): StopReason {
  return STOP_REASONS.find((reason) => reason === raw) ?? 'max_tokens';
}

/**
 * The model wrote a strict call (or answer) that does not match its schema, and the API ended the
 * turn: billed, nothing in it to use, and the same request may well succeed when sent again. Not a
 * `StopReason` — nobody downstream may read such a turn — but a failure the provider raises, with
 * its bill (`assertSchemaKept`). Sent by models later than Claude 5.5 (read 2026-12-29).
 */
export const SCHEMA_MISS = 'schema_enforcement_failed';

/**
 * The refusal detail, when the payload carries one. Populated ONLY on a refusal — every other
 * stop reason leaves it null — so a caller reading it unguarded reads null on the happy path.
 * `category` is passed through as written rather than matched against a union: it is an open
 * set, and a new category is information, not a parse failure.
 */
export function parseStopDetails(raw: unknown): StopDetails | undefined {
  const record = asRecord(raw);
  if (record === undefined || record['type'] !== 'refusal') return undefined;
  return {
    type: 'refusal',
    category: typeof record['category'] === 'string' ? record['category'] : undefined,
    explanation: typeof record['explanation'] === 'string' ? record['explanation'] : undefined,
  };
}

/**
 * In-band `error` events carry a type, not a status. Mapping them back to one keeps a single
 * retry rule in the gateway: an overloaded provider is retryable whether it says so with a
 * 529 on the handshake or with an `overloaded_error` frame ten tokens in.
 */
// A `Map`, not an object literal: `type` is the PROVIDER's string on the one read below, and
// `ERROR_STATUS['constructor']` on an object answers the `Object` FUNCTION where
// `AiTransportError.status` is declared `number | undefined`. Same fix, same reason, as
// `openai-wire.ts`'s twin and `core`'s `error-retry.ts`.
const ERROR_STATUS: ReadonlyMap<string, number> = new Map(
  Object.entries({
    invalid_request_error: 400,
    authentication_error: 401,
    billing_error: 402,
    permission_error: 403,
    not_found_error: 404,
    conflict_error: 409,
    request_too_large: 413,
    rate_limit_error: 429,
    api_error: 500,
    timeout_error: 504,
    overloaded_error: 529,
  }),
);

/**
 * A 200 whose body carries an `error` object instead of an answer, refused — how a gateway in
 * front of a model reports a fault it noticed after the headers were sent. Exported because the
 * non-streaming read needs the identical rule and the identical status table: the envelope arrives
 * on either transport, and one copy of the mapping is what keeps the gateway's retry decision the
 * same on both. The twin of `openai-wire.ts`'s.
 */
export function throwInBandError(
  payload: Record<string, unknown>,
  screen: DetailScreen = unkeyedDetail,
): void {
  const error = inBandErrorOf(payload);
  if (error === undefined) return;
  throw inBandFailure(error, screen);
}

/**
 * A tool call's arguments, or `{}`. Never a cast: `input` is untrusted, so a string or an array
 * arriving under `Record<string, unknown>` is a type lie every later reader indexes into.
 */
export function asToolInput(value: unknown): Record<string, unknown> {
  return asRecord(value) ?? {};
}

interface PendingTool {
  readonly id: string;
  readonly name: string;
  json: string;
}

/** The stop reasons that end a turn wherever it stands, a call's arguments included. */
const CUTS_A_CALL: ReadonlySet<StopReason> = new Set([
  'max_tokens',
  'model_context_window_exceeded',
  'refusal',
]);

/** What the stream has accumulated so far. `cost` is applied by the provider that owns prices. */
export interface StreamState {
  readonly text: string;
  readonly toolCalls: readonly LlmToolCall[];
  /** Calls whose arguments were not JSON — never among `toolCalls`; `openai-wire.ts`'s twin. */
  readonly malformed: readonly MalformedToolCall[];
  readonly stopReason: StopReason;
  readonly stopDetails: StopDetails | undefined;
  readonly usage: TokenUsage;
  /** The turn ended as `SCHEMA_MISS`: billed, and nothing in it may be used. */
  readonly schemaMiss?: boolean;
}

/**
 * One streamed message, assembled frame by frame. Text and thinking are yielded as they land;
 * a tool call is not — its arguments arrive as `input_json_delta` fragments that are only
 * parseable once the block closes, so the call is emitted whole or not at all.
 */
export class MessageStream {
  private text = '';
  private readonly toolCalls: LlmToolCall[] = [];
  private readonly malformed: MalformedToolCall[] = [];
  /** Whole calls not handed over yet: only the stop reason says whether the turn counts. */
  private held: StreamChunk[] = [];
  private stopReason: StopReason = 'end_turn';
  private stopDetails: StopDetails | undefined;
  private schemaMiss = false;
  private counts: TokenCounts = ZERO_USAGE;
  /** The cache counters some frame carried: the rest are 0 because nobody said. */
  private readonly stated = new Set<CacheCounter>();
  private readonly pending = new Map<number, PendingTool>();
  /** Each block by its index, grown delta by delta: what `content()` lists. */
  private readonly blocks = new Map<number, Record<string, unknown>>();
  private blocksWhole = true;
  private stopped = false;
  /** `message_start` arrived: the provider has billed the prompt from here on. */
  private started = false;
  /** Characters of text, thinking and tool arguments streamed — output `usage` has not counted yet. */
  private streamedChars = 0;
  private readonly screen: DetailScreen;

  constructor(screen: DetailScreen = unkeyedDetail) {
    this.screen = screen;
  }

  /** Chunks this frame produced, in order. Unknown events yield nothing — the API adds them. */
  push(frame: SseFrame): readonly StreamChunk[] {
    const payload = this.payloadOf(frame);
    const type = typeof payload['type'] === 'string' ? payload['type'] : frame.event;
    switch (type) {
      case 'message_start':
        return this.onMessageStart(payload);
      case 'content_block_start':
        return this.onBlockStart(payload);
      case 'content_block_delta':
        return this.onBlockDelta(payload);
      case 'content_block_stop':
        return this.onBlockStop(payload);
      case 'message_delta':
        return this.onMessageDelta(payload);
      case 'message_stop':
        this.stopped = true;
        return this.release();
      case 'error':
        return this.onError(payload);
      default:
        return [];
    }
  }

  /** True once `message_stop` arrived: nothing follows it, whether or not the socket closes. */
  stopSeen(): boolean {
    return this.stopped;
  }

  /**
   * True once `message_stop` arrived with every tool_use block closed. False means the connection
   * died mid-answer — or the stream ended with a call's arguments still open, which drops the call
   * (it is emitted whole or not at all), and for `llm()` that call IS the answer. `openai-wire.ts`
   * refuses the same case.
   *
   * One open block is not a cut stream: a STRICT call the turn stopped in the middle of. The API
   * never closes it, and says why in the stop reason — the ceiling, a refusal, a schema miss — which
   * is then what the caller has to hear, not that the connection died.
   */
  isComplete(): boolean {
    return this.stopped && (this.pending.size === 0 || this.stoppedEarly());
  }

  private stoppedEarly(): boolean {
    return this.schemaMiss || this.stopDetails !== undefined || CUTS_A_CALL.has(this.stopReason);
  }

  /**
   * What the provider has billed so far, for a stream that stops before `message_stop` — or
   * `undefined` before `message_start`, when nothing was. The output count is the larger of the
   * wire's own running figure and an estimate from the characters streamed: the wire states its
   * output once, at the end, and a ceiling is not held by an undercount.
   */
  partialUsage(): TokenUsage | undefined {
    if (!this.started) return undefined;
    const streamed = streamedTokens(this.streamedChars);
    return { ...this.usage(), outputTokens: Math.max(this.counts.outputTokens, streamed) };
  }

  private usage(): TokenUsage {
    return usageStating(this.counts, this.stated);
  }

  private report(raw: unknown): void {
    const reported = parsePartialUsage(raw);
    this.counts = { ...this.counts, ...reported };
    for (const counter of statedIn(reported)) this.stated.add(counter);
  }

  state(): StreamState {
    return {
      text: this.text,
      toolCalls: [...this.toolCalls],
      malformed: [...this.malformed],
      // A refusal detail is a refusal whatever the stop reason says. `parseStopReason` answers
      // `max_tokens` for a spelling this build has never seen, and every consumer branches on the
      // REASON, so the pair would read as a cut-off answer to continue rather than a refusal.
      stopReason: this.stopDetails === undefined ? this.stopReason : 'refusal',
      stopDetails: this.stopDetails,
      usage: this.usage(),
      ...(this.schemaMiss ? { schemaMiss: true } : {}),
    };
  }

  /**
   * Every block as a non-streamed response would have listed it, thinking and its signature
   * included — or `undefined` when a frame named no block, so the list cannot be known whole.
   */
  content(): readonly unknown[] | undefined {
    if (!this.blocksWhole) return undefined;
    return [...this.blocks].sort(([a], [b]) => a - b).map(([, block]) => block);
  }

  private payloadOf(frame: SseFrame): Record<string, unknown> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(frame.data);
    } catch (error) {
      throw new AiTransportError({
        provider: 'anthropic',
        detail: this.screen(`unreadable "${frame.event}" frame: ${renderThrowable(error)}`),
      });
    }
    const record = asRecord(parsed);
    if (record === undefined) {
      // The same coded refusal the catch above produces, thrown where the frame is known: a bare
      // `SyntaxError` in shipped source carries no code, no cause and no fix.
      throw new AiTransportError({
        provider: 'anthropic',
        detail: this.screen(`unreadable "${frame.event}" frame: frame data is not an object`),
      });
    }
    return record;
  }

  private onMessageStart(payload: Record<string, unknown>): readonly StreamChunk[] {
    const message = asRecord(payload['message']);
    this.started = true;
    this.report(message?.['usage']);
    return [];
  }

  private onBlockStart(payload: Record<string, unknown>): readonly StreamChunk[] {
    const block = asRecord(payload['content_block']);
    const index = asIndex(payload['index']);
    if (block === undefined || index === undefined) {
      this.blocksWhole = false;
      return [];
    }
    this.blocks.set(index, { ...block });
    if (block['type'] !== 'tool_use') return [];
    const id = typeof block['id'] === 'string' ? block['id'] : '';
    const name = typeof block['name'] === 'string' ? block['name'] : '';
    this.pending.set(index, { id, name, json: '' });
    return [];
  }

  /** Write one delta's field onto its block: text grows, a signature arrives whole. */
  private grow(at: unknown, field: 'text' | 'thinking' | 'signature', part: string): void {
    const index = asIndex(at);
    const block = index === undefined ? undefined : this.blocks.get(index);
    if (block === undefined) {
      this.blocksWhole = false;
      return;
    }
    const before = field === 'signature' ? undefined : block[field];
    block[field] = typeof before === 'string' ? before + part : part;
  }

  private onBlockDelta(payload: Record<string, unknown>): readonly StreamChunk[] {
    const delta = asRecord(payload['delta']);
    if (delta === undefined) return [];
    const text = delta['text'];
    if (delta['type'] === 'text_delta' && typeof text === 'string') {
      this.text += text;
      this.grow(payload['index'], 'text', text);
      this.streamedChars += text.length;
      return [{ type: 'text', text }];
    }
    const thinking = delta['thinking'];
    if (delta['type'] === 'thinking_delta' && typeof thinking === 'string') {
      // Deliberately NOT appended to `text`: thinking is not the answer, and a caller that
      // concatenated every chunk would otherwise ship the reasoning to the user.
      this.streamedChars += thinking.length;
      this.grow(payload['index'], 'thinking', thinking);
      return [{ type: 'thinking', text: thinking }];
    }
    const signature = delta['signature'];
    if (delta['type'] === 'signature_delta' && typeof signature === 'string') {
      this.grow(payload['index'], 'signature', signature);
      return [];
    }
    const partial = delta['partial_json'];
    const index = asIndex(payload['index']);
    if (
      delta['type'] === 'input_json_delta' &&
      typeof partial === 'string' &&
      index !== undefined
    ) {
      const tool = this.pending.get(index);
      if (tool !== undefined) tool.json += partial;
      this.streamedChars += partial.length;
    }
    return [];
  }

  private onBlockStop(payload: Record<string, unknown>): readonly StreamChunk[] {
    const index = asIndex(payload['index']);
    if (index === undefined) return [];
    const tool = this.pending.get(index);
    if (tool === undefined) return [];
    this.pending.delete(index);
    // A tool with no arguments streams no `input_json_delta` at all, which is `{}`, not a fault.
    const input = parseToolArguments(tool.json);
    if (input === undefined) {
      // Not thrown here: the block closes BEFORE `message_delta` says why the turn stopped, and
      // that reason is what tells a cut-off call from broken JSON. The provider decides, at the end.
      this.malformed.push({ name: tool.name, chars: tool.json.length });
      return [];
    }
    const call: LlmToolCall = { id: tool.id, name: tool.name, input };
    this.toolCalls.push(call);
    this.blocks.set(index, { type: 'tool_use', ...call });
    this.held.push({ type: 'tool-call', call });
    return [];
  }

  private onMessageDelta(payload: Record<string, unknown>): readonly StreamChunk[] {
    const delta = asRecord(payload['delta']);
    // ABSENT is not a report, and neither is `null`. `!== null` alone admitted the absent key, so
    // a `message_delta` carrying only running usage ran `parseStopReason(undefined)` — which
    // answers `end_turn` — and rewrote a refusal already reported as a clean finish, erasing its
    // `stopDetails` with it. `openai-wire.ts`'s `onFinish` returns early on `undefined` for the
    // same reason; this was the copy that did not.
    const reported = delta?.['stop_reason'];
    if (delta !== undefined && reported !== null && reported !== undefined) {
      this.stopReason = parseStopReason(reported);
      this.schemaMiss = reported === SCHEMA_MISS;
      // A refusal mid-stream keeps whatever was already streamed, so the reason alone reads as
      // a complete answer that simply stopped. The detail is what says it is not one.
      this.stopDetails = parseStopDetails(delta['stop_details']);
      this.report(payload['usage']);
      return this.release();
    }
    this.report(payload['usage']);
    return [];
  }

  /**
   * The calls of a turn that stands, once its end is known — where the chat-completions reader hands
   * its own over. At block close they went out before a `SCHEMA_MISS` could take them back, so a
   * consumer acting on each chunk ran a call the provider said to discard.
   */
  private release(): readonly StreamChunk[] {
    if (this.schemaMiss) return [];
    const { held } = this;
    this.held = [];
    return held;
  }

  /**
   * An `error` EVENT is a failure whether or not it carried a detail — the event type is itself
   * the report. A body has no such signal, which is why `throwInBandError` reads the object first.
   */
  private onError(payload: Record<string, unknown>): never {
    throw inBandFailure(inBandErrorOf(payload), this.screen);
  }
}

function inBandFailure(error: InBandError | undefined, screen: DetailScreen): AiTransportError {
  const named = error?.fields['type'];
  const type = typeof named === 'string' ? named : 'api_error';
  return new AiTransportError({
    provider: 'anthropic',
    // The status it states, as `openai-wire.ts` reads it, else the one its type implies.
    status: error?.status ?? ERROR_STATUS.get(type),
    detail: screen(error?.message ?? type),
  });
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function asIndex(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}
