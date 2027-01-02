// A server that leaves its event stream open after the answer, over a real socket: the answer is there
// once the message with the request's id is, and the stream is given back. And what must not be taken
// for the answer on the way to it.

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { markListening } from '@ultimat3/core';
import { mcpClient } from './remote-client';

type Message = Readonly<Record<string, unknown>>;
type Asked = { readonly id: number; readonly method: string };

const bytes = new TextEncoder();
const frame = (message: Message): string => `event: message\ndata: ${JSON.stringify(message)}\n\n`;
const answerTo = (id: number, text = 'done'): Message => ({
  jsonrpc: '2.0',
  id,
  result: { tools: [], content: [{ type: 'text', text }] },
});

/** What the server writes for a request, in these pieces; the stream stays open after the last. */
let pieces: (asked: Asked) => readonly (string | Uint8Array)[] = ({ id }) => [frame(answerTo(id))];
let gaveBack = Promise.withResolvers<void>();
let ran = 0;
beforeEach(() => {
  pieces = ({ id }) => [frame(answerTo(id))];
  gaveBack = Promise.withResolvers();
  ran = 0;
});

const server = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  idleTimeout: 0,
  async fetch(request) {
    const asked = (await request.json()) as Asked;
    ran += 1;
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        for (const piece of pieces(asked)) {
          controller.enqueue(typeof piece === 'string' ? bytes.encode(piece) : piece);
          // A turn for each, so that they arrive as they were cut.
          await new Promise((resolve) => setImmediate(resolve));
        }
      },
      cancel: () => gaveBack.resolve(),
    });
    return new Response(body, { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
  },
});
// This test's own server, which the sealed network lets through as it does an app's.
const origin = `http://127.0.0.1:${String(server.port)}`;
const release = markListening(origin);
afterAll(async () => {
  release();
  await server.stop(true);
});

const client = (more: Partial<Parameters<typeof mcpClient>[0]> = {}) =>
  mcpClient({
    name: 'open',
    url: `${origin}/mcp`,
    dial: 'named',
    deadlineMs: 4_000,
    ...more,
  });

describe('an event stream left open after the answer', () => {
  test('the call is answered, once, and the stream given back', async () => {
    expect(await client().callTool('write', {})).toEqual({ isError: false, text: 'done' });
    await gaveBack.promise;
    expect(ran).toBe(1);
  });

  test.each([
    ['LF', '\n'],
    ['CR', '\r'],
    ['CR LF', '\r\n'],
  ])('cut anywhere, in the middle of a letter too, its lines ended by %s', async (_, end) => {
    const text = 'größer – ✓';
    // Not over the socket, which may join what was written apart.
    const everyByte = async (_url: string, init: { readonly body?: unknown }) => {
      const { id } = JSON.parse(String(init.body)) as Asked;
      const whole = bytes.encode(frame(answerTo(id, text)).replaceAll('\n', end));
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const byte of whole) controller.enqueue(Uint8Array.of(byte));
        },
      });
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    };
    expect((await client({ fetch: everyByte }).callTool('write', {})).text).toBe(text);
  });

  test('what the server wrote after the answer is not counted, in one piece with it or not', async () => {
    const more = `: ${'x'.repeat(4_000)}\n\n`;
    for (const cut of [[more], ['', more]]) {
      pieces = ({ id }) => [`${frame(answerTo(id))}${cut[0] ?? ''}`, ...cut.slice(1)];
      expect((await client({ maxBytes: 2_000 }).callTool('write', {})).text).toBe('done');
    }
  });

  test.each([
    ['CR', '\r'],
    ['CR LF', '\r\n'],
  ])(
    'lines that end in %s are lines, cut between the two or not, and nothing after is counted',
    async (_, end) => {
      const ended = (text: string) => text.replaceAll('\n', end);
      const more = ended(`: ${'x'.repeat(4_000)}\n\n`);
      for (const cut of [(whole: string) => [whole], (whole: string) => whole.split(/(?<=\r)/)]) {
        pieces = ({ id }) =>
          cut(`${ended(': keep-alive\n\n')}${ended(frame(answerTo(id)))}${more}`);
        expect((await client({ maxBytes: 2_000 }).callTool('write', {})).text).toBe('done');
      }
    },
  );

  test('what comes before the answer is heard, and is not taken for it', async () => {
    let changed = 0;
    pieces = ({ id }) => [
      ': keep-alive\n\n',
      frame({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }),
      // The server counts its own requests, and may be at the same number.
      frame({ jsonrpc: '2.0', id, method: 'ping' }),
      frame(answerTo(id + 1, 'somebody else’s')),
      frame(answerTo(id)),
    ];
    const peer = client({ onToolsChanged: () => (changed += 1) });
    expect((await peer.callTool('write', {})).text).toBe('done');
    expect(changed).toBe(1);
  });

  test('a refusal ends it as well', async () => {
    pieces = ({ id }) => [frame({ jsonrpc: '2.0', id, error: { code: -32603, message: 'no' } })];
    const refused = await client()
      .callTool('write', {})
      .catch((error: unknown) => error);
    expect(refused).toMatchObject({ meta: { failure: 'rpc', rpcCode: -32603 } });
    await gaveBack.promise;
  });

  test('with no answer in it, it is waited for until the deadline', async () => {
    pieces = () => [': keep-alive\n\n'];
    const late = await client({ deadlineMs: 300 })
      .callTool('write', {})
      .catch((error: unknown) => error);
    expect(late).toMatchObject({ code: 'X_MCP_REMOTE_REFUSED', meta: { failure: 'transport' } });
    expect(String(late)).toContain('gave no answer in time');
    expect(String(late)).toContain('may have run');
  });

  test('past the size cap it is refused, answer or not', async () => {
    pieces = ({ id }) => [`: ${'x'.repeat(4_000)}\n\n`, frame(answerTo(id))];
    const over = await client({ maxBytes: 2_000 })
      .callTool('write', {})
      .catch((error: unknown) => error);
    expect(over).toMatchObject({ code: 'X_MCP_REMOTE_REFUSED', meta: { failure: 'transport' } });
    // A deadline is refused with the same code and the same `failure`.
    expect(String(over)).toContain('X_OUTBOUND_TOO_LARGE');
  });

  test('the cap counts what the server sent: a line that ends in CR LF has both', async () => {
    // 1,800 characters with one end each, 2,700 as they are sent.
    pieces = ({ id }) => [':\r\n'.repeat(900), frame(answerTo(id)).replaceAll('\n', '\r\n')];
    const over = await client({ maxBytes: 2_500 })
      .callTool('write', {})
      .catch((error: unknown) => error);
    expect(String(over)).toContain('X_OUTBOUND_TOO_LARGE');
  });

  test('the line that completes the answer counts whole, its LF too', async () => {
    const sent = (id: number) => frame(answerTo(id)).replaceAll('\n', '\r\n');
    pieces = ({ id }) => [sent(id)];
    const call = (maxBytes: number) =>
      client({ maxBytes })
        .callTool('write', {})
        .then(({ text }) => text, String);
    // The id of the first call of a client is 1.
    expect(await call(sent(1).length)).toBe('done');
    expect(await call(sent(1).length - 1)).toContain('X_OUTBOUND_TOO_LARGE');
  });
});
