// `runtimeTool({ inputSchema: () => … })`: a catalog of thousands reads the schema of a tool when somebody
// describes or calls it, once, and holds the call to it as it holds one to a schema given at once.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { resetActions } from '@ultimat3/action';
import { agentActor, ctxOf, runWithContext } from '@ultimat3/core';
import { clearPermissions, clearRoles, definePermissions, defineRoles } from '@ultimat3/policy';
import type { DefineAppMcpInput } from './app-tools';
import { defineAppMcp } from './app-tools';
import type { McpCaller } from './registry';
import { runtimeTool } from './runtime-tool';
import type { JsonRpcResponse } from './wire';

const NOTE = {
  type: 'object',
  properties: { id: { type: 'string' } },
  required: ['id'],
  additionalProperties: false,
};

const caller = (scopes: readonly string[]): McpCaller => ({
  actor: agentActor({ id: 'ada', orgId: 'acme', roles: ['owner'] }),
  scopes: new Set(scopes),
});
const ada = caller(['notes']);

/** Two tools whose schemas `answer` gives, and how often each was asked for. */
const notes = (answer: (name: string) => unknown = () => NOTE) => {
  const asked: string[] = [];
  const tools = ['notes.read', 'notes.write'].map((name) =>
    runtimeTool({
      name,
      description: `Runs ${name}.`,
      inputSchema: () => {
        asked.push(name);
        return answer(name);
      },
      permission: 'note:read',
      scope: 'notes',
      ...(name === 'notes.read' ? { destructive: false } : { effect: 'write' as const }),
      run: ({ input }) => ({ ran: name, input }),
    }),
  );
  return { asked, tools };
};

const serving = (
  tools: ReturnType<typeof notes>['tools'],
  more: Partial<DefineAppMcpInput> = { surface: 'meta-split' },
) =>
  defineAppMcp({
    errorAudience: 'developer',
    scopes: { notes: [] },
    catalog: () => ({
      tools,
      ...(more.surface === undefined
        ? {}
        : { groups: { notes: { description: 'Notes', tools: tools.map((tool) => tool.name) } } }),
    }),
    ...more,
    ...(more.surface === undefined ? {} : { groups: { none: { description: 'None', tools: [] } } }),
  }).server;
type Server = ReturnType<typeof serving>;

const send = (server: Server, method: string, params: object, who = ada) =>
  runWithContext(ctxOf({}), () => server.handle({ jsonrpc: '2.0', id: 1, method, params }, who));
const call = (server: Server, name: string, args: object = {}, who = ada) =>
  send(server, 'tools/call', { name, arguments: args }, who);
const said = (answer: JsonRpcResponse | null): string => JSON.stringify(answer);
const read = (params: object) => ({ resource: 'notes', action: 'notes.read', params });

beforeEach(() => {
  definePermissions(['note:read']);
  defineRoles({ owner: { grants: ['note:read'] } });
});
afterEach(() => {
  resetActions();
  clearPermissions();
  clearRoles();
});

describe('a schema given as a function', () => {
  test('is asked for by who needs it: no listing of names, one call one schema, and each once', async () => {
    const { asked, tools } = notes();
    const server = serving(tools, { surface: 'meta-split', catalogDetail: 'compact' });
    expect(said(await call(server, 'list_resources'))).toContain('notes.write');
    expect(asked).toEqual([]);
    expect(said(await call(server, 'read_resource', read({ id: '7' })))).toContain('ran');
    expect(asked).toEqual(['notes.read']);
    const described = await call(server, 'describe_resource', { resources: ['notes'] });
    expect(said(described).split('required')).toHaveLength(3);
    await call(server, 'describe_resource', { resources: ['notes'] });
    expect(asked).toEqual(['notes.read', 'notes.write']);
  });

  test('is asked for once by two that need it at the same time', async () => {
    const answer = Promise.withResolvers<unknown>();
    const { asked, tools } = notes(() => answer.promise);
    const server = serving(tools);
    const both = [1, 2].map(() => call(server, 'describe_resource', { resources: ['notes'] }));
    // Each has come as far as the loader, which has not answered yet.
    await new Promise((resolve) => setImmediate(resolve));
    expect([...asked].sort()).toEqual(['notes.read', 'notes.write']);
    answer.resolve(NOTE);
    for (const described of await Promise.all(both)) expect(said(described)).toContain('required');
    expect(asked).toHaveLength(2);
  });

  test('may be read from somewhere: a full listing and tools/list wait, and show what it takes', async () => {
    const later = () => notes(async () => await Promise.resolve(NOTE)).tools;
    expect(said(await call(serving(later()), 'list_resources'))).toContain('{id: string}');
    const flat = await send(serving(later(), {}), 'tools/list', {});
    expect(said(flat).split('"required":["id"]')).toHaveLength(3);
  });

  test('holds a call as any other does, and nobody the gates refuse makes the app read it', async () => {
    const { asked, tools } = notes();
    const server = serving(tools);
    expect(said(await call(server, 'read_resource', read({ id: 7 }), caller([])))).toContain(
      'scope',
    );
    expect(asked).toEqual([]);
    for (const wrong of [{ id: 7 }, {}, { id: '7', other: 1 }]) {
      const refused = said(await call(server, 'read_resource', read(wrong)));
      expect(refused).toContain('X_INPUT_INVALID');
      expect(refused).not.toContain('ran');
    }
  });

  test.each([
    ['answers what cannot be enforced', () => ({ type: 'object', oneOf: [] }), 'oneOf'],
    ['throws', () => JSON.parse('{'), 'threw'],
  ])('that %s refuses the calls that need it, by name, and no other', async (_, broken, why) => {
    const { tools } = notes((name) => (name === 'notes.write' ? broken() : NOTE));
    const server = serving(tools, { surface: 'meta-split', catalogDetail: 'compact' });
    expect(said(await call(server, 'read_resource', read({ id: '7' })))).toContain('ran');
    const write = { resource: 'notes', action: 'notes.write', params: { id: '7' } };
    for (const refused of [
      await call(server, 'write_resource', write),
      await call(server, 'describe_resource', { resources: ['notes'] }),
      await send(serving(tools, {}), 'tools/list', {}),
    ]) {
      expect(said(refused)).toContain('X_MCP_CATALOG_UNRESOLVED');
      expect(said(refused)).toContain('notes.write');
      expect(said(refused)).toContain(why);
    }
  });

  test('that throws hides no answer the call has without it', async () => {
    const { asked, tools } = notes(() => JSON.parse('{'));
    const server = serving(tools);
    const wrongDoor = { resource: 'notes', action: 'notes.write', params: { id: '7' } };
    expect(said(await call(server, 'read_resource', wrongDoor))).toContain('X_MCP_WRONG_TOOL');
    expect(said(await call(server, 'delete_resource', read({ id: '7' })))).toContain(
      'X_MCP_WRONG_TOOL',
    );
    asked.length = 0;
    const missing = await call(server, 'describe_resource', { resources: ['notes', 'nothing'] });
    expect(said(missing)).toContain('resource not found: nothing');
    const nobody: McpCaller = { ...ada, actor: agentActor({ id: 'eve', orgId: 'acme' }) };
    expect(said(await call(server, 'read_resource', read({ id: '7' }), nobody))).toContain(
      'X_FORBIDDEN',
    );
    expect(asked).toEqual([]);
  });

  test('is not waited for by a call for another door, which says of a flag only what it knows', async () => {
    const answer = Promise.withResolvers<unknown>();
    const { asked, tools } = notes(() => answer.promise);
    const server = serving(tools);
    const wrongDoor = {
      resource: 'notes',
      action: 'notes.write',
      params: { id: '7', confirmed_by_user: true },
    };
    const early = said(await call(server, 'read_resource', wrongDoor));
    expect(early).toContain('X_MCP_WRONG_TOOL');
    expect(asked).toEqual([]);
    answer.resolve(NOTE);
    await call(server, 'describe_resource', { resources: ['notes'] });
    const known = said(await call(server, 'read_resource', wrongDoor));
    expect(known).toContain('X_MCP_WRONG_TOOL');
    expect(known.split('confirmed_by_user').length).toBeGreaterThan(
      early.split('confirmed_by_user').length,
    );
  });

  test('that failed is asked again by the next call', async () => {
    let away = true;
    const { asked, tools } = notes(() => (away ? JSON.parse('{') : NOTE));
    const server = serving(tools);
    expect(said(await call(server, 'read_resource', read({ id: '7' })))).toContain('threw');
    away = false;
    expect(said(await call(server, 'read_resource', read({ id: '7' })))).toContain('ran');
    expect(asked).toHaveLength(2);
  });

  test('may not declare the argument a server keeps for the tenant', async () => {
    const tenant = {
      arg: 'org',
      resolve: () => agentActor({ id: 'ada', orgId: 'acme', roles: ['owner'] }),
      list: () => [],
    };
    const { tools } = notes((name) =>
      name === 'notes.write' ? NOTE : { ...NOTE, properties: { org: { type: 'string' } } },
    );
    const more = [...tools];
    const server = serving(more, { tenant });
    const args = { org: 'acme', id: '7' };
    expect(said(await call(server, 'notes.read', args))).toContain('X_MCP_TENANT_INVALID');
    expect(said(await call(server, 'notes.write', args))).toContain('ran');
    // Read once, it is held to it at each call, and refuses no other tool of a catalog that changes.
    more.push(
      runtimeTool({
        name: 'notes.count',
        description: 'Counts them.',
        inputSchema: { type: 'object' },
        permission: 'note:read',
        scope: 'notes',
        destructive: false,
        run: () => 0,
      }),
    );
    expect(said(await call(server, 'notes.write', args))).toContain('ran');
    expect(said(await call(server, 'notes.read', args))).toContain('X_MCP_TENANT_INVALID');
  });
});
