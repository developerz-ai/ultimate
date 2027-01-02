// The legacy revision a server answers `initialize` with is the one every later request names. The
// official SDK refuses any it does not know with a 400, so a client that names its own newest gets
// through the handshake and no further.

import { describe, expect, test } from 'bun:test';
import { OLDER_SDK_VERSIONS, versionRefusal } from './legacy-peer-fixture';
import { mcpClient } from './remote-client';
import { MCP_LEGACY_VERSIONS } from './wire';

const URL = 'http://remote.test/mcp';
const NEWEST = MCP_LEGACY_VERSIONS[0];

type Body = { readonly id?: number; readonly method: string };

/** A legacy server that answers `initialize` with `version()` and knows no other. */
const peer = (
  version: () => unknown,
  onCall?: (body: Body) => Response | Promise<Response> | undefined,
  hasSessions = true,
) => {
  /** Each request after the handshake began: what it asked, the version it named, its session. */
  const sent: string[] = [];
  let sessions = 0;
  const fetch = async (_url: string, init: RequestInit): Promise<Response> => {
    const headers = new Headers(init.headers);
    const body: Body =
      init.method === 'GET' ? { method: 'GET' } : (JSON.parse(String(init.body)) as Body);
    const answer = (result: object, more: Record<string, string> = {}) =>
      Response.json({ jsonrpc: '2.0', id: body.id, result }, { headers: more });
    if (headers.get('mcp-method') !== null) return new Response('no', { status: 400 });
    sent.push(
      `${body.method} ${headers.get('mcp-protocol-version') ?? '-'} ${headers.get('mcp-session-id') ?? '-'}`,
    );
    if (body.method === 'initialize') {
      sessions += 1;
      const told = version();
      return answer(
        told === undefined ? {} : { protocolVersion: told },
        hasSessions ? { 'mcp-session-id': `s${String(sessions)}` } : {},
      );
    }
    const known = version();
    const refused = versionRefusal(init, [typeof known === 'string' ? known : NEWEST]);
    if (refused !== undefined) return refused;
    if (body.method === 'GET') return new Response(null, { status: 405 });
    if (body.id === undefined) return new Response(null, { status: 202 });
    return onCall?.(body) ?? answer({ tools: [], content: [] });
  };
  return { fetch, sent };
};

const failureOf = (promise: Promise<unknown>) =>
  promise.then(
    () => expect.unreachable('the call must refuse'),
    (error: unknown) =>
      error as { code: string; message: string; fix: string; meta?: Record<string, unknown> },
  );

describe('the revision a legacy server answered', () => {
  test.each([NEWEST, ...OLDER_SDK_VERSIONS])(
    '%s is named by the notification, each call, the stream and a cancellation',
    async (version) => {
      const leaving = new AbortController();
      const { fetch, sent } = peer(
        () => version,
        (body) => {
          if (body.method !== 'tools/call') return undefined;
          leaving.abort();
          throw leaving.signal.reason;
        },
      );
      const client = mcpClient({
        name: 'old',
        url: URL,
        dial: 'named',
        fetch,
        onToolsChanged: () => undefined,
      });
      expect(await client.listTools()).toEqual([]);
      await client.callTool('slow', {}, { signal: leaving.signal }).catch(() => undefined);
      for (let turn = 0; turn < 20 && sent.length < 6; turn += 1) await Promise.resolve();
      client.close();
      // Nothing is asked before the server was told that the handshake is over.
      expect(sent.slice(0, 2)).toEqual([
        'initialize - -',
        `notifications/initialized ${version} s1`,
      ]);
      expect(sent.toSorted()).toEqual(
        [
          'initialize - -',
          `notifications/initialized ${version} s1`,
          `GET ${version} s1`,
          `tools/list ${version} s1`,
          `tools/call ${version} s1`,
          `notifications/cancelled ${version} s1`,
        ].toSorted(),
      );
    },
  );

  test('is named to a server that opens no session', async () => {
    const { fetch, sent } = peer(() => '2025-06-18', undefined, false);
    await mcpClient({ name: 'old', url: URL, dial: 'named', fetch }).listTools();
    expect(sent).toEqual([
      'initialize - -',
      'notifications/initialized 2025-06-18 -',
      'tools/list 2025-06-18 -',
    ]);
  });

  test('a cancellation goes to the session its call was sent in', async () => {
    const leaving = new AbortController();
    const { promise: reopened, resolve: open } = Promise.withResolvers<void>();
    let version = '2025-06-18';
    let forgets = false;
    const { fetch, sent } = peer(
      () => version,
      (body) => {
        if (body.method === 'tools/call') {
          return reopened.then(() => {
            leaving.abort();
            throw leaving.signal.reason;
          });
        }
        if (!forgets) return undefined;
        forgets = false;
        return new Response('no such session', { status: 404 });
      },
    );
    const client = mcpClient({
      name: 'old',
      url: URL,
      dial: 'named',
      fetch: async (url, init) => {
        const answer = await fetch(url, init);
        if (answer.status === 404) version = '2025-11-25';
        return answer;
      },
    });
    await client.listTools();
    const slow = client.callTool('slow', {}, { signal: leaving.signal }).catch(() => undefined);
    for (let turn = 0; turn < 20 && !sent.at(-1)?.startsWith('tools/call'); turn += 1) {
      await Promise.resolve();
    }
    // A sibling finds the session gone and opens another, while the slow call is still out.
    forgets = true;
    await client.listTools();
    expect(sent.at(-1)).toBe('tools/list 2025-11-25 s2');
    open();
    await slow;
    for (let turn = 0; turn < 20 && !sent.at(-1)?.includes('cancelled'); turn += 1) {
      await Promise.resolve();
    }
    expect(sent.at(-1)).toBe('notifications/cancelled 2025-06-18 s1');
  });

  test('a call sent before the server turned out to be a legacy one is not cancelled there', async () => {
    const leaving = new AbortController();
    const { fetch, sent } = peer(() => '2025-06-18');
    const held = Promise.withResolvers<void>();
    const arrived = Promise.withResolvers<void>();
    const client = mcpClient({
      name: 'old',
      url: URL,
      dial: 'named',
      fetch: async (url, init) => {
        // A header of the modern revision alone: the call went out before anybody knew.
        if (new Headers(init.headers).get('mcp-method') !== 'tools/call') return fetch(url, init);
        arrived.resolve();
        await held.promise;
        leaving.abort();
        throw leaving.signal.reason;
      },
    });
    const slow = client.callTool('slow', {}, { signal: leaving.signal }).catch(() => undefined);
    await arrived.promise;
    await client.listTools();
    held.resolve();
    await slow;
    for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
    expect(sent.filter((line) => line.includes('cancelled'))).toEqual([]);
  });

  test('a session opened again names what the server answers by then', async () => {
    let version = '2025-06-18';
    let forgets = false;
    const { fetch, sent } = peer(
      () => version,
      () => {
        if (!forgets) return undefined;
        forgets = false;
        return new Response('no such session', { status: 404 });
      },
    );
    const client = mcpClient({ name: 'old', url: URL, dial: 'named', fetch });
    await client.listTools();
    // The server was upgraded in between. It still takes the old revision, and forgot the session.
    forgets = true;
    const upgraded = mcpClient({
      name: 'old',
      url: URL,
      dial: 'named',
      fetch: async (url, init) => {
        const answer = await fetch(url, init);
        if (answer.status === 404) version = '2025-11-25';
        return answer;
      },
    });
    sent.length = 0;
    await upgraded.listTools();
    expect(sent).toEqual([
      'initialize - -',
      'notifications/initialized 2025-06-18 s2',
      'tools/list 2025-06-18 s2',
      'initialize - -',
      'notifications/initialized 2025-11-25 s3',
      'tools/list 2025-11-25 s3',
    ]);
  });

  test.each(['2099-01-01', '2026-07-28', '', 20250618, null])(
    '%p is none this client speaks: refused by name, and nothing more is sent',
    async (version) => {
      let told: unknown = version;
      const { fetch, sent } = peer(() => told);
      const client = mcpClient({ name: 'old', url: URL, dial: 'named', fetch });
      const refused = await failureOf(client.listTools());
      expect(refused.code).toBe('X_MCP_REMOTE_REFUSED');
      expect(refused.meta).toMatchObject({ failure: 'malformed' });
      expect(refused.message).toContain(String(version));
      expect(refused.message).toContain('2025-11-25, 2025-06-18, 2025-03-26');
      expect(sent).toEqual(['initialize - -']);
      // Nothing of it is kept: once the server answers one that is known, the next call goes through.
      told = '2025-06-18';
      expect(await client.listTools()).toEqual([]);
      expect(sent.at(-1)).toBe('tools/list 2025-06-18 s2');
    },
  );

  test('a server that states none is spoken to in the one that was offered', async () => {
    const { fetch, sent } = peer(() => undefined);
    const client = mcpClient({ name: 'old', url: URL, dial: 'named', fetch });
    expect(await client.listTools()).toEqual([]);
    expect(sent.at(-1)).toBe(`tools/list ${NEWEST} s1`);
  });
});
