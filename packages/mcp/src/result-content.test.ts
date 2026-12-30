/**
 * A tool's content blocks as the wire carries them. The failure first: `ContentBlock`'s `resource`
 * went out as written, `{ type: 'resource', uri }`, a shape no MCP revision has — an embedded
 * resource nests its contents under `resource` — so a client that validates a result refused the
 * whole answer. What the block says, a URI with no contents, is a `resource_link`.
 */

import { expect, test } from 'bun:test';
import { agentActor, frozenClock } from '@ultimat3/core';
import { memoryRateLimitStore } from '@ultimat3/http';
import type { AnyMcpTool, McpCaller } from './registry';
import { resultText } from './remote-wire';
import { mcpServer } from './server';
import { mcpHttpRoute } from './transport-http';
import { serveStdio } from './transport-stdio';

const caller: McpCaller = { actor: agentActor({ id: 'agent-1' }), scopes: new Set<string>() };

const report: AnyMcpTool = {
  name: 'report',
  description: 'Answers a report and where its file is.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  handle: async () => ({
    content: [
      { type: 'text', text: 'Done.' },
      { type: 'resource', uri: 'https://app.test/r/1.pdf', mimeType: 'application/pdf' },
      { type: 'resource', uri: 'ultimate://manifest' },
    ],
  }),
};

test('a `resource` block goes out as the `resource_link` it is; the text beside it as written', async () => {
  const answer = await mcpServer({ tools: [report] }).handle(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'report', arguments: {} } },
    caller,
  );
  const result = answer !== null && 'result' in answer ? answer.result : undefined;
  expect(result).toEqual({
    content: [
      { type: 'text', text: 'Done.' },
      {
        type: 'resource_link',
        uri: 'https://app.test/r/1.pdf',
        name: 'https://app.test/r/1.pdf',
        mimeType: 'application/pdf',
      },
      { type: 'resource_link', uri: 'ultimate://manifest', name: 'ultimate://manifest' },
    ],
  });
  // Our own client reads back where the file is, once.
  expect(resultText(result as Record<string, unknown>)).toBe(
    'Done.\n[resource_link https://app.test/r/1.pdf (application/pdf)]\n[resource_link ultimate://manifest]',
  );
});

// `resource_link` came with 2025-06-18. A 2025-03-26 client that checks a result refused the answer,
// so it is told the address as text; a request with no version header is one of those, by the spec.
const call = {
  jsonrpc: '2.0',
  id: 2,
  method: 'tools/call',
  params: { name: 'report', arguments: {} },
};
const typesIn = (frame: unknown): readonly unknown[] =>
  (frame as { result: { content: { type: string; text?: string }[] } }).result.content.map(
    (block) => (block.type === 'text' ? block.text : block.type),
  );
const LINKED = ['Done.', 'resource_link', 'resource_link'];
const TEXT = ['Done.', 'https://app.test/r/1.pdf', 'ultimate://manifest'];

/** `call`, naming its own revision: what a request says of itself stands before the connection's. */
const naming = (version: string) => ({
  ...call,
  params: {
    ...call.params,
    _meta: {
      'io.modelcontextprotocol/protocolVersion': version,
      'io.modelcontextprotocol/clientCapabilities': {},
    },
  },
});

test.each([
  [undefined, TEXT],
  ['2025-03-26', TEXT],
  ['2025-06-18', LINKED],
  ['2025-11-25', LINKED],
])('over HTTP, a client whose version header is %p', async (version, wanted) => {
  const route = mcpHttpRoute({
    server: mcpServer({ tools: [report] }),
    clock: frozenClock(1_700_000_000_000),
    rateLimitStore: memoryRateLimitStore(),
    resolveToken: () => ({ actor: agentActor({ id: 'agent-1' }), scopes: new Set<string>() }),
  });
  const answer = await route.handle(
    new Request('http://app.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer t',
        'content-type': 'application/json',
        ...(version === undefined ? {} : { 'mcp-protocol-version': version }),
      },
      body: JSON.stringify(call),
    }),
  );
  expect(typesIn(await answer.json())).toEqual(wanted);
});

test.each([
  ['2025-03-26', call, TEXT],
  ['2025-06-18', call, LINKED],
  ['2025-03-26', naming('2026-07-28'), LINKED],
  ['2025-06-18', naming('2025-03-26'), TEXT],
])('over stdio, after `initialize` settled on %s', async (protocolVersion, request, wanted) => {
  const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion } };
  const out: string[] = [];
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const line = (frame: object) => new TextEncoder().encode(`${JSON.stringify(frame)}\n`);
  const served = serveStdio({
    server: mcpServer({ tools: [report] }),
    caller,
    input: readable,
    write: (chunk) => {
      out.push(chunk);
      // The client waits for the handshake before it calls, as it has to.
      if (out.length === 1) void writer.write(line(request)).then(() => writer.close());
    },
  });
  await writer.write(line(init));
  await served;
  expect(typesIn(JSON.parse(out[1] ?? expect.unreachable('one answer')))).toEqual(wanted);
});
