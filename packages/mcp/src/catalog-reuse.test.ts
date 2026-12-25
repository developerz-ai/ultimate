// A catalog that hands over the SAME runtime tools on every request: what depends on the tool alone
// is worked out once, and whatever depends on the caller, on the other tools of the request, or on
// what the process declared since, is still asked every time.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { registerToolGate, resetActions } from '@ultimat3/action';
import { agentActor, ctxOf, runWithContext } from '@ultimat3/core';
import { clearPermissions, clearRoles, definePermissions, defineRoles } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import { checkedToolCount } from './app-catalog';
import { defineAppMcp } from './app-tools';
import { describedActionCount } from './meta-surface';
import type { McpCaller } from './registry';
import { runtimeTool } from './runtime-tool';
import type { JsonRpcResponse } from './wire';

const caller = (id: string, roles: readonly string[], scopes: readonly string[]): McpCaller => ({
  actor: agentActor({ id, orgId: 'acme', roles: [...roles] }),
  scopes: new Set(scopes),
});
const ada = caller('ada', ['owner'], ['items']);
const kenji = caller('kenji', ['reader'], ['items']);
const narrow = caller('narrow', ['owner'], []);

const item = (name: string, scope = 'items') =>
  runtimeTool({
    name,
    description: `Reads ${name}. Read-only.`,
    inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
    permission: 'item:read',
    scope,
    destructive: false,
    run: ({ ctx }) => ({ ran: name, as: ctx.actor.id }),
  });

const ping = {
  description: 'Answers. Read-only.',
  input: t.object({}),
  policy: 'item:read' as const,
  destructive: false,
  handle: () => ({ ok: true }),
};

/** A meta server whose catalog answers whatever `tools` holds when it is asked. */
const serving = (tools: () => readonly ReturnType<typeof item>[]) =>
  defineAppMcp({
    errorAudience: 'developer',
    tools: { ping },
    surface: 'meta',
    groups: { base: { description: 'Static', tools: ['ping'] } },
    scopes: { items: ['ping'] },
    catalog: () => ({
      tools: tools(),
      groups: { items: { description: 'Items', tools: tools().map((tool) => tool.name) } },
    }),
  }).server;

type Server = ReturnType<typeof serving>;

const ask = (server: Server, who: McpCaller, name: string, args: Record<string, unknown> = {}) =>
  runWithContext(ctxOf({}), () =>
    server.handle(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
      who,
    ),
  );
const run = (server: Server, who: McpCaller, action: string) =>
  ask(server, who, 'manage_resource', { resource: 'items', action, params: {} });
const said = (answer: JsonRpcResponse | null): string => JSON.stringify(answer);

beforeEach(() => {
  definePermissions(['item:read']);
  defineRoles({ owner: { grants: ['item:read'] }, reader: { grants: [] } });
});
afterEach(() => {
  resetActions();
  clearPermissions();
  clearRoles();
});

describe('one runtime tool, many requests', () => {
  test('a hundred requests check and describe each tool once', async () => {
    const tools = Array.from({ length: 20 }, (_, n) => item(`item_${n}`));
    const server = serving(() => tools);
    const checked = checkedToolCount();
    const described = describedActionCount();
    for (let n = 0; n < 50; n += 1) {
      await ask(server, ada, 'list_resources');
      await run(server, kenji, 'item_3');
    }
    expect(checkedToolCount() - checked).toBe(20);
    // The twenty, and the static `ping` beside them.
    expect(describedActionCount() - described).toBe(21);
  });

  test('the listing says the same the second time', async () => {
    const tools = [item('one'), item('two')];
    const server = serving(() => tools);
    const first = said(await ask(server, ada, 'list_resources'));
    expect(first).toContain('one {id?: string} — Reads one. Read-only.');
    expect(said(await ask(server, ada, 'list_resources'))).toBe(first);
  });
});

describe('what a reused tool never carries over', () => {
  test("one caller's scope, policy and identity are not the next caller's", async () => {
    const tools = [item('one')];
    const server = serving(() => tools);
    for (let round = 0; round < 2; round += 1) {
      expect(said(await run(server, ada, 'one'))).toContain('\\"as\\":\\"ada\\"');
      expect(said(await run(server, kenji, 'one'))).toContain('X_FORBIDDEN');
      expect(said(await run(server, narrow, 'one'))).toContain('X_MCP_SCOPE_DENIED');
    }
  });

  test('a tool the catalog stops answering is gone from the next request', async () => {
    const [one, two] = [item('one'), item('two')];
    let answered = [one, two];
    const server = serving(() => answered);
    expect(said(await run(server, ada, 'two'))).toContain('\\"ran\\":\\"two\\"');
    answered = [one];
    expect(said(await run(server, ada, 'two'))).toContain('not found');
    expect(said(await ask(server, ada, 'list_resources'))).not.toContain('two');
  });

  test('a new tool under a known name is checked for itself', async () => {
    let answered = [item('one')];
    const server = serving(() => answered);
    expect(said(await run(server, ada, 'one'))).toContain('\\"ran\\":\\"one\\"');
    answered = [item('one', 'undeclared')];
    expect(said(await run(server, ada, 'one'))).toContain('X_MCP_CATALOG_UNRESOLVED');
  });

  test('a tool one server accepted is checked by the next server against its own scopes', async () => {
    const tools = [item('one')];
    const accepting = serving(() => tools);
    expect(said(await run(accepting, ada, 'one'))).toContain('\\"ran\\":\\"one\\"');
    const other = defineAppMcp({
      errorAudience: 'developer',
      tools: { ping },
      scopes: { others: ['ping'] },
      catalog: () => ({ tools }),
    }).server;
    expect(said(await ask(other, ada, 'one'))).toContain('which scopes: does not declare');
  });

  test('a refused tool is refused on every request', async () => {
    const tools = [item('one', 'undeclared')];
    const server = serving(() => tools);
    for (let round = 0; round < 2; round += 1) {
      expect(said(await run(server, ada, 'one'))).toContain('X_MCP_CATALOG_UNRESOLVED');
    }
  });

  test('a name a static tool holds, or two tools share, is refused on every request', async () => {
    const same = item('one');
    for (const tools of [[item('ping')], [item('one'), item('one')], [same, same]]) {
      const server = serving(() => tools);
      for (let round = 0; round < 2; round += 1) {
        expect(said(await ask(server, ada, 'list_resources'))).toContain(
          'X_MCP_CATALOG_TOOL_DUPLICATE',
        );
      }
    }
  });

  test('a gate declared after the first request holds the next one, and shows on the listing', async () => {
    const tools = [item('one')];
    const server = serving(() => tools);
    expect(said(await run(server, ada, 'one'))).toContain('\\"ran\\":\\"one\\"');
    expect(said(await ask(server, ada, 'list_resources'))).not.toContain('one (confirms)');
    const asked: string[] = [];
    registerToolGate(['one'], (call) => {
      asked.push(call.actor.id);
      return Promise.reject(new Error('a person decides'));
    });
    expect(said(await run(server, ada, 'one'))).not.toContain('\\"ran\\"');
    expect(said(await ask(server, ada, 'list_resources'))).toContain('one (confirms)');
    expect(asked).toEqual(['ada']);
    resetActions();
    expect(said(await ask(server, ada, 'list_resources'))).not.toContain('one (confirms)');
  });
});
