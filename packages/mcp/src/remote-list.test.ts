// A `tools/list` is held to one byte cap over ALL its pages, so a server that pages on cannot take
// this process's memory: what is left of the cap is the most the next page may be, the walk stops
// there, and the refusal is typed. `remote-client.test.ts` holds the cap on the number of pages.

import { describe, expect, test } from 'bun:test';
import { mcpClient } from './remote-client';
import { McpRemoteListTooLargeError, McpRemoteRefusedError } from './remote-errors';
import { DEFAULT_LIST_MAX_BYTES } from './remote-list';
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
  test('a server that pages on is left at the default cap, whatever one page may hold', async () => {
    const { fetch, seen } = paging(MIB, 50);
    const client = mcpClient({ name: 'peer', url: URL, dial: 'named', fetch });
    const error = await refusalOf(client.listTools());
    expect(seen.pages).toBeLessThanOrEqual(DEFAULT_LIST_MAX_BYTES / MIB);
    // Nothing is read past the cap but what a stream buffers ahead of its reader.
    expect(seen.sent).toBeLessThan(DEFAULT_LIST_MAX_BYTES + 256 * KIB);
    expect(error.maxBytes).toBe(DEFAULT_LIST_MAX_BYTES);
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

  test('an app that lets one answer be larger than the default lets a list be as large', async () => {
    const { fetch } = paging(DEFAULT_LIST_MAX_BYTES, 1);
    const large = { name: 'peer', url: URL, dial: 'named', fetch } as const;
    await refusalOf(mcpClient(large).listTools());
    const client = mcpClient({ ...large, maxBytes: 2 * DEFAULT_LIST_MAX_BYTES });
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
