// A `tools/list` is held to one byte cap over ALL its pages, so a server that pages on cannot take
// this process's memory: what is left of the cap is the most the next page may be, the walk stops
// there, and the refusal is typed. `remote-client.test.ts` holds the cap on the number of pages.

import { describe, expect, test } from 'bun:test';
import { OUTBOUND_MAX_BYTES } from '@ultimat3/core/outbound';
import { mcpClient } from './remote-client';
import { McpRemoteListTooLargeError, McpRemoteRefusedError } from './remote-errors';
import { mcpTools } from './remote-tools';

const URL = 'http://remote.test/mcp';
const KIB = 1024;
const MIB = 1024 * KIB;

/** A server whose every page is one tool of about `bytes`, and that never stops paging before `last`. */
function paging(bytes: number, last: number) {
  const seen = { pages: 0, sent: 0 };
  const fetch = async (_url: string, init: RequestInit): Promise<Response> => {
    const { id } = JSON.parse(String(init.body)) as { id: number };
    const page = seen.pages;
    seen.pages += 1;
    const text = JSON.stringify({
      jsonrpc: '2.0',
      id,
      result: {
        tools: [{ name: `t${String(page)}`, description: 'é'.repeat(bytes / 2) }],
        ...(page + 1 < last ? { nextCursor: String(page + 1) } : {}),
      },
    });
    const body = new TextEncoder().encode(text);
    let at = 0;
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (at >= body.length) return controller.close();
          const piece = body.subarray(at, at + 64 * KIB);
          at += piece.length;
          seen.sent += piece.length;
          controller.enqueue(piece);
        },
      }),
      { headers: { 'content-type': 'application/json' } },
    );
  };
  return { fetch, seen };
}

const refusalOf = async (listing: Promise<unknown>): Promise<McpRemoteListTooLargeError> => {
  const error = await listing.then(
    () => expect.unreachable('the list must be refused'),
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(McpRemoteListTooLargeError);
  return error as McpRemoteListTooLargeError;
};

describe('listTools, over all its pages', () => {
  test('a server that pages on is left at what one answer may hold, unless the app says more', async () => {
    const { fetch, seen } = paging(2 * MIB, 50);
    const client = mcpClient({ name: 'peer', url: URL, dial: 'named', fetch });
    const error = await refusalOf(client.listTools());
    expect(seen.pages).toBeLessThanOrEqual(OUTBOUND_MAX_BYTES / (2 * MIB));
    // Nothing is read past the cap but what a stream buffers ahead of its reader.
    expect(seen.sent).toBeLessThan(OUTBOUND_MAX_BYTES + 256 * KIB);
    expect(error.maxBytes).toBe(OUTBOUND_MAX_BYTES);
  });

  test('with no byte option, a page as large as one answer may be is a list, as it always was', async () => {
    const { fetch } = paging(15 * MIB, 1);
    const client = mcpClient({ name: 'peer', url: URL, dial: 'named', fetch });
    expect(await client.listTools()).toHaveLength(1);
  });

  test('a small `maxBytes` is for one answer, and leaves a list of many pages what it had', async () => {
    const { fetch } = paging(100 * KIB, 5);
    const small = { name: 'peer', url: URL, dial: 'named', maxBytes: 200 * KIB, fetch } as const;
    expect(await mcpClient(small).listTools()).toHaveLength(5);
  });

  test('the refusal is a remote refusal like any other, and says which cap and how to lift it', async () => {
    const { fetch } = paging(100 * KIB, 50);
    const client = mcpClient({
      name: 'peer',
      url: URL,
      dial: 'named',
      listMaxBytes: 250 * KIB,
      fetch,
    });
    const error = await refusalOf(client.listTools());
    expect(error).toBeInstanceOf(McpRemoteRefusedError);
    expect(error.code).toBe('X_MCP_REMOTE_REFUSED');
    expect(error.meta).toEqual({
      server: 'peer',
      failure: 'malformed',
      listMaxBytes: 250 * KIB,
      pages: 2,
    });
    expect(error.cause).toContain('256000 bytes');
    expect(error.fix).toContain(`listMaxBytes: ${String(1000 * KIB)}`);
    expect(error.callerFix).not.toContain('mcpClient');
    // It is pasted into TypeScript: the remark after the call has to be one there.
    expect(() => new Bun.Transpiler({ loader: 'ts' }).transformSync(error.fix)).not.toThrow();
  });

  test('a first page past both caps is the list’s refusal, and its fix lifts both', async () => {
    const both = {
      name: 'peer',
      url: URL,
      dial: 'named',
      maxBytes: KIB,
      listMaxBytes: KIB,
    } as const;
    const first = paging(2 * KIB, 1);
    const error = await refusalOf(mcpClient({ ...both, fetch: first.fetch }).listTools());
    expect(error.meta).toMatchObject({ listMaxBytes: KIB, pages: 0 });
    // And it is no sign of an older server: one request, and no handshake after it.
    expect(first.seen.pages).toBe(1);
    expect(error.fix).toContain(`maxBytes: ${String(4 * KIB)}, listMaxBytes: ${String(4 * KIB)}`);
    const lifted = { ...both, maxBytes: 4 * KIB, listMaxBytes: 4 * KIB };
    const client = mcpClient({ ...lifted, fetch: paging(2 * KIB, 1).fetch });
    expect(await client.listTools()).toHaveLength(1);
  });

  test('pages that fit together are one list, and each listing has the whole cap', async () => {
    const { fetch } = paging(100 * KIB, 2);
    const client = mcpClient({
      name: 'peer',
      url: URL,
      dial: 'named',
      listMaxBytes: 250 * KIB,
      fetch,
    });
    expect((await client.listTools()).map((tool) => tool.name)).toEqual(['t0', 't1']);
    expect((await client.listTools()).map((tool) => tool.name)).toEqual(['t2']);
    expect((await client.listTools()).map((tool) => tool.name)).toEqual(['t3']);
  });

  test('a page past `maxBytes` is still that refusal: the cap one answer has is its own', async () => {
    const { fetch } = paging(100 * KIB, 2);
    const client = mcpClient({ name: 'peer', url: URL, dial: 'named', maxBytes: KIB, fetch });
    const error = (await client.listTools().catch((thrown: unknown) => thrown)) as Error;
    expect(error).toBeInstanceOf(McpRemoteRefusedError);
    expect(error).not.toBeInstanceOf(McpRemoteListTooLargeError);
    expect((error as McpRemoteRefusedError).meta?.['failure']).toBe('transport');
  });

  test('one answer past the default is that refusal still, and a larger `maxBytes` lifts the list too', async () => {
    const { fetch } = paging(OUTBOUND_MAX_BYTES, 1);
    const large = { name: 'peer', url: URL, dial: 'named', fetch } as const;
    const error = (await mcpClient(large)
      .listTools()
      .catch((thrown: unknown) => thrown)) as McpRemoteRefusedError;
    expect(error).not.toBeInstanceOf(McpRemoteListTooLargeError);
    expect(error.meta?.['failure']).toBe('transport');
    const client = mcpClient({ ...large, maxBytes: 2 * OUTBOUND_MAX_BYTES });
    expect(await client.listTools()).toHaveLength(1);
  });

  test('listMaxBytes must be a positive count, and mcpTools() hands it on', async () => {
    const { fetch } = paging(100 * KIB, 50);
    expect(() => mcpClient({ name: 'peer', url: URL, listMaxBytes: 0, fetch })).toThrow();
    const lock = { version: 1, servers: { peer: { url: URL, tools: {} } } };
    const { client } = mcpTools({
      name: 'peer',
      url: URL,
      dial: 'named',
      allow: [],
      policy: 'post:read' as never,
      lock,
      listMaxBytes: 250 * KIB,
      fetch,
    });
    expect((await refusalOf(client.listTools())).maxBytes).toBe(250 * KIB);
  });
});
