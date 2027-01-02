// An answer that comes as an event stream, taken as soon as the message with the request's id is in it.
// A server may leave the stream open after that one. Read to its end, such an answer was given up at
// the deadline as "not reachable", and a caller was told that a call failed which had run.

import { sseFrameReader } from '@ultimat3/core/internal/sse-frames';
import type { OutboundFetch } from '@ultimat3/core/outbound';
import { isAnswerTo, isEventStream, parseJson } from './remote-wire';

/** The platform's own, looked up at the call: a sealed test network replaces it. */
const platformFetch: OutboundFetch = (url, init) =>
  fetch(url, { ...init, signal: init.signal ?? null });

/** `body` up to the piece that completes the answer to `id`; the rest is cancelled at the server. */
function untilAnswered(body: ReadableStream<Uint8Array>, id: number): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  // No cap of its own: whoever reads what comes out of here holds all of it to `maxBytes`.
  const reader = sseFrameReader(Number.MAX_SAFE_INTEGER);
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(piece, controller) {
        controller.enqueue(piece);
        const frames = reader.push(decoder.decode(piece, { stream: true }));
        if (frames.some(({ data }) => isAnswerTo(parseJson(data), id))) controller.terminate();
      },
    }),
  );
}

/**
 * `send`, whose event stream ends with the answer to `id`. Any other answer is handed on as it came:
 * a redirect `send` followed itself is refused by what `outbound()` reads off that very response.
 */
export const fetchUntilAnswered =
  (send: OutboundFetch | undefined, id: unknown): OutboundFetch =>
  async (url, init) => {
    const response = await (send ?? platformFetch)(url, init);
    const { body, headers, ok, redirected, status } = response;
    if (typeof id !== 'number' || body === null || !ok || redirected) return response;
    if (!isEventStream(headers.get('content-type'))) return response;
    return new Response(untilAnswered(body, id), { status, headers });
  };
