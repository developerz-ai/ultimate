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
const peer = (answer: (body: Body, init: RequestInit) => Response | Promise<Response>) => {
  const asked: string[] = [];
  /** Each `tools/call`'s protocol-version header: the era it was sent in. */
  const versions: (string | null)[] = [];
  const fetch = async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Body;
    asked.push(body.method);
    if (body.method === 'tools/call') {
      versions.push(new Headers(init.headers).get('mcp-protocol-version'));
    }
    return answer(body, init);
  };
  return { client: mcpClient({ name: 'peer', url: URL, dial: 'named', fetch }), asked, versions };
};

const error = (id: number | undefined, code: number) =>
  Response.json({ jsonrpc: '2.0', id, error: { code, message: 'no' } });

describe('a fresh client whose first call names a tool the server lacks', () => {
  test('a modern server: the refusal is rpc -32602, and no legacy handshake is tried', async () => {
    const { client, asked, versions } = peer((body) => {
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
    // Both sent as modern: the same version header, and never the legacy era's.
    expect(versions).toHaveLength(2);
    expect(versions[1]).toBe(versions[0]);
    expect(versions[0]).not.toBe('2025-06-18');
  });

  // A sibling `listTools` settles the era as modern while this call's probe is still out.
  test('a probe that fails after a sibling settled the era modern returns the refusal, never a resend', async () => {
    let releaseDiscover!: () => void;
    const held = new Promise<void>((resolve) => {
      releaseDiscover = resolve;
    });
    const { client, asked } = peer(async (body) => {
      if (body.method === 'server/discover') {
        await held;
        return error(body.id, -32603);
      }
      if (body.method === 'tools/list') {
        return Response.json({ jsonrpc: '2.0', id: body.id, result: { tools: [] } });
      }
      return error(body.id, -32602);
    });
    const call = failureOf(client.callTool('search', {}));
    await Promise.resolve();
    await Promise.resolve();
    await client.listTools();
    releaseDiscover();
    const refused = await call;
    expect(refused.meta).toMatchObject({ failure: 'rpc', rpcCode: -32602 });
    expect(asked.filter((method) => method === 'tools/call')).toHaveLength(1);
    expect(asked).not.toContain('initialize');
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
