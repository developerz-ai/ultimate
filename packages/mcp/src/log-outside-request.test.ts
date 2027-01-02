/**
 * The warnings this package writes when no request surrounds the work: a boot, a script, a listener
 * that outlives the call that opened it. They went to the request's logger alone, so there they
 * went nowhere.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { installLogSink } from '@ultimat3/core';
import { versionRefusal } from './legacy-peer-fixture';
import { noteServedRecipes, resetServedRecipes, screenRecipeLink } from './recipe-links';
import { mcpClient } from './remote-client';
import { openListener } from './remote-listen';

const url = 'http://remote.test/mcp';
let lines: string[] = [];
let release = (): void => {};
let onLine = (): void => {};
beforeEach(() => {
  lines = [];
  release = installLogSink((line) => {
    lines.push(line);
    onLine();
  });
});
afterEach(() => release());

const warnings = (msg: string): unknown[] =>
  lines.map((line) => JSON.parse(line) as { msg: string }).filter((line) => line.msg === msg);

/** Woken by each line, for what is logged after the caller already has its answer. */
async function said(msg: string): Promise<unknown[]> {
  while (warnings(msg).length === 0) {
    await new Promise<void>((resolve) => {
      onLine = resolve;
    });
  }
  return warnings(msg);
}

describe('said with no request around it', () => {
  test('a listener that was lost', async () => {
    const listener = openListener({
      name: 'peer',
      url,
      dial: 'named',
      listenMs: 5_000,
      headers: () => Promise.resolve({}),
      fetch: () => Promise.resolve(new Response('down', { status: 500 })),
      heard: () => {},
    });
    expect(await listener.ended).toBe('ended');
    expect(warnings('mcp.remote.listen_ended')).toEqual([
      expect.objectContaining({ level: 'warn', server: 'peer', code: expect.any(String) }),
    ]);
  });

  test('a cancellation the server never got', async () => {
    const leaving = new AbortController();
    const client = mcpClient({
      name: 'peer',
      url,
      dial: 'named',
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init.body)) as { id?: number; method: string };
        const answer = (rest: object) =>
          Response.json(
            { jsonrpc: '2.0', id: body.id, ...rest },
            { headers: { 'mcp-session-id': 'sess-1' } },
          );
        if (body.method === 'initialize') {
          return answer({ result: { protocolVersion: '2025-06-18' } });
        }
        if (body.method === 'notifications/cancelled') return new Response('down', { status: 500 });
        if (body.id === undefined)
          return versionRefusal(init) ?? new Response(null, { status: 202 });
        // A 2025 server refuses a call outside a session, which is how the client knows its era.
        if (new Headers(init.headers).get('mcp-session-id') === null) {
          return answer({ error: { code: -32022, message: 'v' } });
        }
        const refused = versionRefusal(init);
        if (refused !== undefined) return refused;
        leaving.abort();
        // As a real fetch does with its signal aborted.
        throw leaving.signal.reason;
      },
    });
    const call = client.callTool('slow', {}, { signal: leaving.signal }).catch(() => 'left');
    expect(await call).toBe('left');
    expect(await said('mcp.remote.cancel_unsent')).toEqual([
      expect.objectContaining({ level: 'warn', server: 'peer', tool: 'slow' }),
    ]);
  });

  test('a recipe link that names nothing served', () => {
    resetServedRecipes();
    try {
      noteServedRecipes(['known']);
      expect(screenRecipeLink('docs://recipes/gone', 'X_PROBE')).toBeUndefined();
    } finally {
      resetServedRecipes();
    }
    expect(warnings('mcp.recipe.link-dropped')).toEqual([
      expect.objectContaining({ level: 'warn', code: 'X_PROBE', uri: 'docs://recipes/gone' }),
    ]);
  });
});
