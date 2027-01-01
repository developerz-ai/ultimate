// The listener's reading of a hostile stream: an event that never ends is cut at a cap and the
// stream is given back, and a notification split anywhere is still heard once.

import { describe, expect, test } from 'bun:test';
import { MAX_LISTEN_EVENT_CHARS, openListener } from './remote-listen';

/** A listener on a stream of `pieces`; `left` says the client gave the body back. */
function listenTo(pieces: Iterable<string>) {
  const heard: string[] = [];
  const seen = { sent: 0, left: false };
  const source = pieces[Symbol.iterator]();
  const encoder = new TextEncoder();
  const listener = openListener({
    name: 'peer',
    url: 'http://remote.test/mcp',
    dial: 'named',
    listenMs: 60_000,
    headers: async () => ({}),
    heard: (method) => heard.push(method),
    fetch: async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            const next = source.next();
            if (next.done === true) return controller.close();
            seen.sent += next.value.length;
            controller.enqueue(encoder.encode(next.value));
          },
          cancel() {
            seen.left = true;
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      ),
  });
  return { listener, heard, seen };
}

function* endless(piece: string, upTo: number): Generator<string> {
  for (let sent = 0; sent < upTo; sent += piece.length) yield piece;
}

const CHANGED = `event: message\r\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })}\r\n\r\n`;

describe('openListener', () => {
  test('an event that never ends is left at the cap, not read to the end of the stream', async () => {
    const piece = 'x'.repeat(16 * 1024);
    const { listener, heard, seen } = listenTo(endless(piece, 8 * MAX_LISTEN_EVENT_CHARS));
    expect(await listener.ended).toBe('ended');
    expect(heard).toEqual([]);
    expect(seen.left).toBe(true);
    // The cap, and the few pieces a stream buffers ahead of its reader.
    expect(seen.sent).toBeLessThan(MAX_LISTEN_EVENT_CHARS + 8 * piece.length);
  });

  test('a notification is heard once, wherever the pieces are cut', async () => {
    const { listener, heard } = listenTo([': ping\n\n', ...`${CHANGED}${CHANGED}`]);
    expect(await listener.ended).toBe('ended');
    expect(heard).toEqual(['notifications/tools/list_changed', 'notifications/tools/list_changed']);
  });
});
