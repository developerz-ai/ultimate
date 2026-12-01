// The era a fresh client settles on its first call (#1574). A modern server answers an unknown
// tool with `-32602`: that is the tool's refusal, `rpc`, never a sign the server speaks the legacy
// era. A legacy server that answers the same code still gets the legacy handshake.

import { describe, expect, test } from 'bun:test';
import { mcpClient } from './remote-client';

const URL = 'http://remote.test/mcp';

const failureOf = (promise: Promise<unknown>) =>
  promise.then(
    () => expect.unreachable('the call must refuse'),
    (error: unknown) => error as { code: string; meta?: Record<string, unknown> },
  );

type Body = { readonly id?: number; readonly method: string };

/** A server whose answer to each request `answer` decides; every method asked is recorded. */
const peer = (answer: (body: Body, init: RequestInit) => Response) => {
  const asked: string[] = [];
  const fetch = async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Body;
    asked.push(body.method);
    return answer(body, init);
  };
  return { client: mcpClient({ name: 'peer', url: URL, dial: 'named', fetch }), asked };
};

const error = (id: number | undefined, code: number) =>
  Response.json({ jsonrpc: '2.0', id, error: { code, message: 'no' } });

describe('a fresh client whose first call names a tool the server lacks', () => {
  test('a modern server: the refusal is rpc -32602, and no legacy handshake is tried', async () => {
    const { client, asked } = peer((body) => {
      if (body.method === 'server/discover') {
        return Response.json({ jsonrpc: '2.0', id: body.id, result: { supportedVersions: [] } });
      }
      if (body.method === 'initialize') return error(body.id, -32601);
      return error(body.id, -32602);
    });
    const refused = await failureOf(client.callTool('search', {}));
    expect(refused.code).toBe('X_MCP_REMOTE_REFUSED');
    expect(refused.meta).toMatchObject({ failure: 'rpc', rpcCode: -32602 });
    expect(asked).not.toContain('initialize');
    // The era is settled: the next call is sent once, as modern.
    asked.length = 0;
    await failureOf(client.callTool('search', {}));
    expect(asked).toEqual(['tools/call']);
  });

  test('a legacy server that answers -32602 without a session still gets the handshake', async () => {
    const { client, asked } = peer((body, init) => {
      if (body.method === 'initialize') {
        return Response.json(
          { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18' } },
          { headers: { 'mcp-session-id': 'sess-1' } },
        );
      }
      if (body.id === undefined) return new Response(null, { status: 202 });
      if (new Headers(init.headers).get('mcp-session-id') === null) return error(body.id, -32602);
      return Response.json({ jsonrpc: '2.0', id: body.id, result: { content: [] } });
    });
    expect(await client.callTool('search', {})).toMatchObject({ isError: false });
    expect(asked).toContain('initialize');
  });
});
