/**
 * What a modern request owes a server that checks it (MCP 2026-07-28, read 2026-12-29): the REQUIRED
 * `_meta` fields (`basic/index#_meta`) and the headers a tool's `x-mcp-header` annotations ask for
 * (`streamable-http#custom-headers-from-tool-parameters`). The server below refuses as the revision
 * says it MUST. The failure first: `clientCapabilities` was never sent, so a conforming server
 * answered 400, the client took that for a legacy one, and a modern-only server was unreachable.
 */

import { describe, expect, test } from 'bun:test';
import { ctxOf, installLogSink, runWithContext, userActor } from '@ultimat3/core';
import { mcpClient } from './remote-client';
import { writeToolsLock } from './remote-lock';
import { mcpTools } from './remote-tools';

const META = 'io.modelcontextprotocol/';
type Body = {
  readonly id?: number;
  readonly method: string;
  readonly params?: Record<string, unknown>;
};

const REGION_TOOL = {
  name: 'execute_sql',
  description: 'Run SQL',
  inputSchema: {
    type: 'object',
    properties: {
      region: { type: 'string', 'x-mcp-header': 'Region' },
      limits: {
        type: 'object',
        properties: { rows: { type: 'integer', 'x-mcp-header': 'Max-Rows' } },
      },
      dry: { type: 'boolean', 'x-mcp-header': 'Dry' },
      query: { type: 'string' },
    },
  },
};

const decoded = (value: string | null): string | null => {
  const base64 = /^=\?base64\?(.*)\?=$/.exec(value ?? '')?.[1];
  return base64 === undefined ? value : new TextDecoder().decode(Uint8Array.fromBase64(base64));
};

/** A server of 2026-07-28 alone: no `initialize`, and every MUST it owes a malformed request. */
function modernOnly(
  tools: readonly { readonly name: string; readonly inputSchema: unknown }[] = [REGION_TOOL],
  mirrored: (
    args: Record<string, unknown>,
  ) => Readonly<Record<string, string | undefined>> = () => ({}),
  onToolsChanged?: () => void,
) {
  const asked: string[] = [];
  const calls: Headers[] = [];
  const refuse = (id: number | undefined, code: number, status: number) =>
    Response.json({ jsonrpc: '2.0', id: id ?? null, error: { code, message: 'no' } }, { status });
  const fetch = async (_url: string, init: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init.body)) as Body;
    const headers = new Headers(init.headers);
    asked.push(body.method);
    const answer = (result: object) =>
      Response.json({ jsonrpc: '2.0', id: body.id, result: { resultType: 'complete', ...result } });
    if (body.method === 'initialize') return refuse(body.id, -32601, 404);
    const meta = (body.params?.['_meta'] ?? {}) as Record<string, unknown>;
    if (typeof meta[`${META}clientCapabilities`] !== 'object') return refuse(body.id, -32602, 400);
    if (body.method === 'tools/list') return answer({ tools });
    calls.push(headers);
    const args = (body.params?.['arguments'] ?? {}) as Record<string, unknown>;
    for (const [name, value] of Object.entries(mirrored(args))) {
      if (decoded(headers.get(`mcp-param-${name}`)) !== (value ?? null)) {
        return refuse(body.id, -32020, 400);
      }
    }
    return answer({ content: [{ type: 'text', text: 'ran' }] });
  };
  const url = 'http://remote.test/mcp';
  const client = mcpClient({
    name: 'peer',
    url,
    dial: 'named',
    fetch,
    ...(onToolsChanged === undefined ? {} : { onToolsChanged }),
  });
  return { client, asked, calls, fetch };
}

const refusalOf = (promise: Promise<unknown>) =>
  promise.then(
    () => expect.unreachable('the call must refuse'),
    (error: unknown) => error as { code: string; fix: string; meta?: Record<string, unknown> },
  );

describe('the `_meta` a modern request must carry', () => {
  test('a modern-only server that checks it is reached, and never sent the legacy handshake', async () => {
    const { client, asked } = modernOnly();
    expect(await client.callTool('execute_sql', {})).toEqual({ isError: false, text: 'ran' });
    expect(asked).toEqual(['tools/call']);
  });
});

describe('x-mcp-header', () => {
  const region = (args: Record<string, unknown>) => {
    const limits = args['limits'] as { rows?: number } | undefined;
    return {
      region: args['region'] as string | undefined,
      'max-rows': limits?.rows === undefined ? undefined : String(limits.rows),
      dry: args['dry'] === undefined ? undefined : String(args['dry']),
    };
  };

  test.each([
    ['plain values', { region: 'us-west1', limits: { rows: 42 }, dry: false }],
    ['an absent parameter sends no header', { query: 'SELECT 1' }],
    ['non-ASCII, padded and sentinel-shaped values are encoded', { region: 'São Paulo' }],
    ['leading and trailing spaces survive', { region: ' padded ' }],
    ['a value that looks encoded is encoded again', { region: '=?base64?literal?=' }],
    ['a value too long for one spread', { region: `é${'x'.repeat(200_000)}` }],
  ])('%s', async (_, args) => {
    const { client, asked } = modernOnly([REGION_TOOL], region);
    await client.listTools();
    expect(await client.callTool('execute_sql', args)).toMatchObject({ isError: false });
    expect(asked).toEqual(['tools/list', 'tools/call']);
  });

  test('a call made before any list is refused once, and the fix is to list', async () => {
    const { client, asked } = modernOnly([REGION_TOOL], region);
    const refused = await refusalOf(client.callTool('execute_sql', { region: 'us-west1' }));
    expect(refused).toMatchObject({ meta: { status: 400, rpcCode: -32020 } });
    expect(refused.fix).toStartWith('await client.listTools()');
    expect(asked).toEqual(['tools/call']);
    await client.listTools();
    const answer = await client.callTool('execute_sql', { region: 'us-west1' });
    expect(answer.isError).toBe(false);
  });

  test('a list that went stale is not trusted for this call: refused, and announced as changed', async () => {
    let asks = region;
    const seen: string[] = [];
    let changed = 0;
    const server = modernOnly(
      [REGION_TOOL],
      (args) => asks(args),
      () => {
        changed += 1;
      },
    );
    await server.client.listTools();
    asks = () =>
      ({ region: undefined, 'max-rows': undefined, dry: undefined, tenant: 'x' }) as never;
    const refused = await refusalOf(server.client.callTool('execute_sql', { region: 'us' }));
    expect(refused.meta).toMatchObject({ failure: 'rpc', rpcCode: -32020 });
    seen.push(...server.asked);
    expect(seen).toEqual(['tools/list', 'tools/call']);
    // What `mcpTools()` drops its verdict on: the next call is held to the lock again.
    expect(changed).toBe(1);
  });

  // Kept per name and never dropped, a remote that renames its tools on every list grew it for good.
  test('a list replaces what was known: a tool that left it owes no header any more', async () => {
    const listed: { name: string; inputSchema: unknown }[] = [REGION_TOOL];
    const { client, calls } = modernOnly(listed);
    await client.listTools();
    await client.callTool('execute_sql', { region: 'us' });
    listed[0] = { ...REGION_TOOL, name: 'renamed' };
    await client.listTools();
    await client.callTool('execute_sql', { region: 'us' });
    await client.callTool('renamed', { region: 'us' });
    expect(calls.map((headers) => headers.get('mcp-param-region'))).toEqual(['us', null, 'us']);
  });

  // Two lists are out at once when the server announces a change while the first is under way.
  test('a list that ends after a newer one does not put the old marks back', async () => {
    const marked = (header: string) => ({
      name: 'execute_sql',
      inputSchema: {
        type: 'object',
        properties: { region: { type: 'string', 'x-mcp-header': header } },
      },
    });
    const old = Promise.withResolvers<void>();
    const calls: Headers[] = [];
    let lists = 0;
    const client = mcpClient({
      name: 'peer',
      url: 'http://remote.test/mcp',
      dial: 'named',
      fetch: async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as Body;
        const answer = (result: object) => Response.json({ jsonrpc: '2.0', id: body.id, result });
        if (body.method !== 'tools/list') {
          calls.push(new Headers(init.headers));
          return answer({ content: [] });
        }
        lists += 1;
        if (lists > 1) return answer({ tools: [marked('Zone')] });
        await old.promise;
        return answer({ tools: [marked('Region')] });
      },
    });
    const first = client.listTools();
    await client.listTools();
    old.resolve();
    await first;
    await client.callTool('execute_sql', { region: 'us' });
    expect(calls[0]?.get('mcp-param-zone')).toBe('us');
    expect(calls[0]?.get('mcp-param-region')).toBeNull();
  });

  test('a value that writes itself is mirrored as it is written', async () => {
    const at = { toJSON: () => 'us-west1' };
    const { client, calls } = modernOnly([REGION_TOOL], region);
    await client.listTools();
    expect(await client.callTool('execute_sql', { region: at })).toMatchObject({ isError: false });
    expect(calls[0]?.get('mcp-param-region')).toBe('us-west1');
  });

  test('mcpTools(): the lock keeps the marks, and the locked action calls the tool with them', async () => {
    const url = 'http://remote.test/mcp';
    const { client, fetch, calls } = modernOnly([REGION_TOOL], region);
    const lock: unknown = JSON.parse(
      writeToolsLock(undefined, 'sql', url, ['execute_sql'], await client.listTools()),
    );
    expect(JSON.stringify(lock)).toContain('"x-mcp-header":"Region"');
    const { tools } = mcpTools({
      name: 'sql',
      url,
      dial: 'named',
      fetch,
      allow: ['execute_sql'],
      policy: 'sql:run',
      lock,
    });
    const actor = userActor({ id: 'u-1', permissions: ['sql:run'] });
    const answer = await runWithContext(ctxOf({ actor }), async () =>
      tools.get('execute_sql')?.({ region: 'eu-1', limits: { rows: 5 } }),
    );
    expect(answer?.isError).toBe(false);
    expect(calls.at(-1)?.get('mcp-param-region')).toBe('eu-1');
    expect(calls.at(-1)?.get('mcp-param-max-rows')).toBe('5');
  });

  const property = (schema: object) => ({ type: 'object', properties: { a: schema } });
  test.each([
    ['an empty name', property({ type: 'string', 'x-mcp-header': '' })],
    ['a name that is no header token', property({ type: 'string', 'x-mcp-header': 'A b\r\nX: 1' })],
    ['a number', property({ type: 'number', 'x-mcp-header': 'A' })],
    ['an object', property({ type: 'object', 'x-mcp-header': 'A' })],
    [
      'one name twice, whatever its case',
      {
        type: 'object',
        properties: {
          a: { type: 'string', 'x-mcp-header': 'Region' },
          b: { type: 'string', 'x-mcp-header': 'REGION' },
        },
      },
    ],
    [
      'a property inside an array',
      property({ type: 'array', items: { type: 'string', 'x-mcp-header': 'A' } }),
    ],
    ['a property inside anyOf', property({ anyOf: [{ type: 'string', 'x-mcp-header': 'A' }] })],
  ])(
    'a tool annotated with %s is left out of the list, the others stay',
    async (_, inputSchema) => {
      const { client } = modernOnly([{ name: 'bad', inputSchema }, REGION_TOOL]);
      expect((await client.listTools()).map((tool) => tool.name)).toEqual(['execute_sql']);
    },
  );

  test.each([
    ['a parameter', { properties: { 'x-mcp-header': { type: 'string' } } }],
    ['a member of a default', { default: { 'x-mcp-header': 7 } }],
    ['a member another needs', { dependentRequired: { 'x-mcp-header': ['region'] } }],
    ['one spelled the older way', { dependencies: { 'x-mcp-header': ['region'] } }],
    ['a keyword nobody knows', { 'x-vendor': { 'x-mcp-header': 7 } }],
  ])('%s called x-mcp-header annotates nothing', async (_, extra) => {
    const { client } = modernOnly([{ name: 'odd', inputSchema: { type: 'object', ...extra } }]);
    expect((await client.listTools()).map((tool) => tool.name)).toEqual(['odd']);
  });

  test('a schema nested deeper than the walk goes is no reason to lose the tool', async () => {
    let inputSchema: Record<string, unknown> = { type: 'string' };
    for (let level = 0; level < 200; level += 1) {
      inputSchema = { type: 'object', properties: { next: inputSchema } };
    }
    const { client } = modernOnly([{ name: 'deep', inputSchema }, REGION_TOOL]);
    expect((await client.listTools()).map((tool) => tool.name)).toEqual(['deep', REGION_TOOL.name]);
  });

  test('a tool left out is said so with no request around the call too, by name and reason', async () => {
    const bad = { name: 'bad', inputSchema: property({ type: 'number', 'x-mcp-header': 'A' }) };
    const lines: string[] = [];
    const release = installLogSink((line) => lines.push(line));
    try {
      await modernOnly([bad, REGION_TOOL]).client.listTools();
    } finally {
      release();
    }
    const said = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(said.filter((line) => line['msg'] === 'mcp.remote.tool_excluded')).toEqual([
      expect.objectContaining({
        level: 'warn',
        server: 'peer',
        tool: 'bad',
        reason: expect.stringContaining('not a string'),
      }),
    ]);
  });
});
