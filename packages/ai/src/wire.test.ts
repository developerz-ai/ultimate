import { describe, expect, test } from 'bun:test';
import { isRetryable } from './gateway';
import type { StreamChunk } from './provider';
import { isTruncated } from './provider';
import type { SseFrame } from './sse';
import { MessageStream, parsePartialUsage, parseStopReason, parseUsage } from './wire';

/** One SSE frame, as the API sends it: the event name is mirrored by the payload's `type`. */
function frame(payload: Record<string, unknown>): SseFrame {
  return { event: String(payload['type']), data: JSON.stringify(payload) };
}

function drive(
  message: MessageStream,
  payloads: readonly Record<string, unknown>[],
): StreamChunk[] {
  return payloads.flatMap((payload) => [...message.push(frame(payload))]);
}

const START = {
  type: 'message_start',
  message: {
    id: 'msg_1',
    model: 'claude-opus-5',
    usage: { input_tokens: 100, cache_read_input_tokens: 40 },
  },
};

describe('usage and stop reason', () => {
  test('parseUsage zero-fills every counter the payload omits', () => {
    expect(parseUsage({ input_tokens: 7 })).toEqual({
      inputTokens: 7,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      unreported: ['cacheReadTokens', 'cacheWriteTokens'],
    });
    expect(parseUsage(undefined).inputTokens).toBe(0);
  });

  test('parsePartialUsage reports only what arrived', () => {
    expect(parsePartialUsage({ output_tokens: 3, unrelated: 9 })).toEqual({ outputTokens: 3 });
    expect(parsePartialUsage({ input_tokens: 'lots' })).toEqual({});
  });

  // Fail CLOSED: an unknown reason read as `end_turn` parsed a truncated answer as complete. The
  // one reason a context-window overflow reports is a member now, and every other unknown value is
  // read as the truncation it may well be.
  test('an unknown stop reason is read as a truncation, never as a finished answer', () => {
    expect(parseStopReason('refusal')).toBe('refusal');
    expect(parseStopReason('model_context_window_exceeded')).toBe('model_context_window_exceeded');
    expect(parseStopReason('something_new')).toBe('max_tokens');
    expect(isTruncated(parseStopReason('something_new'))).toBe(true);
    expect(isTruncated('model_context_window_exceeded')).toBe(true);
    expect(isTruncated('end_turn')).toBe(false);
  });

  test('a negative or non-finite token count is floored, never credited to the ledger', () => {
    // `MemoryBudgetStore.add` reads a negative debit as a CREDIT on purpose (that is how an
    // unspent reservation is released), so a provider — or a proxy in front of one — reporting
    // `-1` here would TOP UP the ceiling it was supposed to consume.
    expect(parsePartialUsage({ input_tokens: -5, output_tokens: -1 })).toEqual({
      inputTokens: 0,
      outputTokens: 0,
    });
    expect(parsePartialUsage({ input_tokens: Number.NaN })).toEqual({});
    expect(parseUsage({ input_tokens: -100 }).inputTokens).toBe(0);
  });
});

describe('MessageStream', () => {
  test('yields text as it lands and assembles the final result', () => {
    const message = new MessageStream();
    const chunks = drive(message, [
      START,
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: ' world' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 25 } },
      { type: 'message_stop' },
    ]);

    expect(chunks).toEqual([
      { type: 'text', text: 'Hello' },
      { type: 'text', text: ' world' },
    ]);
    expect(message.isComplete()).toBe(true);
    expect(message.state()).toEqual({
      text: 'Hello world',
      toolCalls: [],
      malformed: [],
      stopReason: 'end_turn',
      // Required by `StreamState`, and asserted rather than omitted: an `end_turn` that carried
      // refusal details would be a parse bug this assertion is the only thing positioned to see.
      stopDetails: undefined,
      // The closing usage must not erase the cache counters the opening one carried.
      usage: {
        inputTokens: 100,
        outputTokens: 25,
        cacheReadTokens: 40,
        cacheWriteTokens: 0,
        unreported: ['cacheWriteTokens'],
      },
    });
  });

  test('thinking is streamed but never joins the answer text', () => {
    const message = new MessageStream();
    const chunks = drive(message, [
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hmm' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'x' } },
      { type: 'content_block_stop', index: 0 },
    ]);
    expect(chunks).toEqual([{ type: 'thinking', text: 'hmm' }]);
    expect(message.state().text).toBe('');
  });

  test('a tool call is emitted whole, once the turn it belongs to is known to stand', () => {
    const message = new MessageStream();
    const closed = drive(message, [
      {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'tool_use', id: 'toolu_1', name: 'publishPost' },
      },
      {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'input_json_delta', partial_json: '{"postId":' },
      },
      {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'input_json_delta', partial_json: '"p1"}' },
      },
      { type: 'content_block_stop', index: 1 },
    ]);

    const call = { id: 'toolu_1', name: 'publishPost', input: { postId: 'p1' } };
    // Nothing is emitted mid-fragment: half of `{"postId":` is not arguments, it is a substring. Nor
    // at the block's end: the stop reason after it may say the turn is to be discarded.
    expect(closed).toEqual([]);
    expect(message.state().toolCalls).toEqual([call]);
    const stop = { type: 'message_delta', delta: { stop_reason: 'tool_use' } };
    expect(drive(message, [stop, { type: 'message_stop' }])).toEqual([{ type: 'tool-call', call }]);
  });

  test('a tool with no arguments streams no fragments, which is {} and not a fault', () => {
    const message = new MessageStream();
    const chunks = drive(message, [
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'toolu_2', name: 'ping' },
      },
      { type: 'content_block_stop', index: 0 },
      // No `message_delta`: a turn that ends without a reason still hands its calls over.
      { type: 'message_stop' },
    ]);
    expect(chunks).toEqual([
      { type: 'tool-call', call: { id: 'toolu_2', name: 'ping', input: {} } },
    ]);
  });

  test('ping and future event types yield nothing instead of failing', () => {
    const message = new MessageStream();
    expect(drive(message, [{ type: 'ping' }, { type: 'message_thing_from_2027' }])).toEqual([]);
    expect(message.isComplete()).toBe(false);
  });

  // A `message_stop` with a tool_use block still open is a truncation, not a finish: the call's
  // arguments never closed, so the call is dropped — and `isComplete()` answering true resolved an
  // `llm()` answer without the `respond` call that IS the answer. The OpenAI twin refuses this too.
  test('a message_stop while a tool_use block is still open is not a complete answer', () => {
    const message = new MessageStream();
    const chunks = drive(message, [
      START,
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'toolu_1', name: 'respond', input: {} },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{"ok":' },
      },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } },
      { type: 'message_stop' },
    ]);
    expect(chunks.filter((chunk) => chunk.type === 'tool-call')).toEqual([]);
    expect(message.isComplete()).toBe(false);
  });

  test('an in-band error becomes a retryable transport failure', () => {
    const message = new MessageStream();
    let thrown: unknown;
    try {
      message.push(frame({ type: 'error', error: { type: 'overloaded_error', message: 'busy' } }));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ code: 'X_AI_PROVIDER_UNAVAILABLE', status: 529 });
    // The gateway must treat "overloaded mid-stream" exactly like a 529 on the handshake.
    expect(isRetryable(thrown)).toBe(true);
  });

  test('an invalid_request_error is not retryable', () => {
    const message = new MessageStream();
    let thrown: unknown;
    try {
      message.push(
        frame({ type: 'error', error: { type: 'invalid_request_error', message: 'no' } }),
      );
    } catch (error) {
      thrown = error;
    }
    expect(isRetryable(thrown)).toBe(false);
  });

  test('a frame whose data is not JSON is a transport failure, never a silent skip', () => {
    const message = new MessageStream();
    expect(() => message.push({ event: 'message_delta', data: '{"delta":' })).toThrow(
      /unreadable "message_delta" frame/,
    );
  });

  // The OTHER unreadable frame: `JSON.parse` SUCCEEDS and the payload is still not an
  // object, so the catch above never runs — only the `asRecord` refusal stands in the way.
  // Deleting it does not make the frame read as an empty one: `payloadOf` would hand back
  // `undefined`, and `push` reads `payload['type']` off it — an UNCODED `TypeError`, where
  // the gateway's retry rule reads a code. The refusal is what keeps this frame the coded
  // transport failure it belongs to.
  test('a frame whose data is JSON but not an object is a transport failure', () => {
    const message = new MessageStream();
    for (const data of ['"a string"', '[]']) {
      let thrown: unknown;
      try {
        message.push({ event: 'message_delta', data });
      } catch (error) {
        thrown = error;
      }
      // The coded refusal, not some other error: a `TypeError` from reading an absent
      // payload carries no code, and the gateway's retry rule reads the code.
      expect(thrown).toMatchObject({ code: 'X_AI_PROVIDER_UNAVAILABLE' });
      expect(String((thrown as { cause: unknown }).cause)).toContain(
        'unreadable "message_delta" frame: frame data is not an object',
      );
    }
  });

  test('an in-band error type off the prototype chain maps to no status, never a function', () => {
    // `ERROR_STATUS['constructor']` on an object literal answers the `Object` FUNCTION, where
    // `AiTransportError.status` is declared `number | undefined` — `isRetryable` then answers
    // false for what may be a 429, and the function's source lands in the operator-facing cause.
    const message = new MessageStream();
    let thrown: unknown;
    try {
      message.push(frame({ type: 'error', error: { type: 'constructor', message: 'nope' } }));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ code: 'X_AI_PROVIDER_UNAVAILABLE' });
    expect(typeof (thrown as { status: unknown }).status).not.toBe('function');
    expect((thrown as { status: unknown }).status).toBeUndefined();
    expect(String((thrown as { cause: unknown }).cause)).not.toContain('function');
  });

  // Recorded, never thrown at the block: the stop reason that tells a cut-off call from broken
  // JSON arrives AFTER the block closes, and so does the usage a failure has to carry.
  test('tool arguments that never parse are not a call, and are reported as malformed', () => {
    const message = new MessageStream();
    message.push(
      frame({
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 't', name: 'broken' },
      }),
    );
    message.push(
      frame({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{"a":' },
      }),
    );
    expect(message.push(frame({ type: 'content_block_stop', index: 0 }))).toEqual([]);
    expect(message.state().toolCalls).toEqual([]);
    expect(message.state().malformed).toEqual([{ name: 'broken', chars: 5 }]);
  });
});

/**
 * A `message_delta` carrying only `usage` is an ordinary frame — the API sends running output
 * counts, and a stop reason lands once. `!== null` admitted the ABSENT case as well as the
 * present one, so the usage-only frame ran `parseStopReason(undefined)`, which answers
 * `end_turn`: a refusal that had already been reported was rewritten as a clean finish and its
 * `stopDetails` erased. `openai-wire.ts`'s `onFinish` returns early on `undefined` for exactly
 * this reason; this path is the copy that did not.
 */
describe('a message_delta that reports usage and nothing else', () => {
  const REFUSAL = {
    type: 'message_delta',
    delta: {
      stop_reason: 'refusal',
      stop_details: { type: 'refusal', category: 'safety', explanation: 'no' },
    },
    usage: { output_tokens: 10 },
  };

  test('leaves the stop reason and its details exactly as they were', () => {
    const message = new MessageStream();
    drive(message, [
      START,
      REFUSAL,
      // A `delta` object that reports no stop reason — the frame carries the running output
      // count and nothing else. The absent key is the case `!== null` admitted.
      { type: 'message_delta', delta: { stop_sequence: null }, usage: { output_tokens: 25 } },
      { type: 'message_stop' },
    ]);

    const state = message.state();
    expect(state.stopReason).toBe('refusal');
    expect(state.stopDetails).toEqual({
      type: 'refusal',
      category: 'safety',
      explanation: 'no',
    });
    // The usage half of the same frame still lands: skipping the frame outright would lose it.
    expect(state.usage.outputTokens).toBe(25);
  });

  test('an explicit null stop_reason is still no report', () => {
    const message = new MessageStream();
    drive(message, [
      START,
      REFUSAL,
      { type: 'message_delta', delta: { stop_reason: null }, usage: { output_tokens: 25 } },
      { type: 'message_stop' },
    ]);

    expect(message.state().stopReason).toBe('refusal');
  });
});
