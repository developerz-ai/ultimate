/**
 * A tool's content blocks as the wire carries them. The failure first: `ContentBlock`'s `resource`
 * went out as written, `{ type: 'resource', uri }`, a shape no MCP revision has — an embedded
 * resource nests its contents under `resource` — so a client that validates a result refused the
 * whole answer. What the block says, a URI with no contents, is a `resource_link`.
 */

import { expect, test } from 'bun:test';
import { agentActor } from '@ultimat3/core';
import type { AnyMcpTool, McpCaller } from './registry';
import { resultText } from './remote-wire';
import { mcpServer } from './server';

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
