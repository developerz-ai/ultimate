// `describe_resource({ resources, actions })`: the schemas of the named actions alone, so one action
// of a large resource does not cost the whole of it. A name that is no visible action of a named
// resource is the not-found a resource gets, hidden and absent alike.

import { describe, expect, test } from 'bun:test';
import { agentActor, ctxOf, runWithContext } from '@ultimat3/core';
import { MetaSurface } from './meta-surface';
import { RecipeTarget } from './recipe-target';
import { checkRecipes } from './recipes';
import type { AnyMcpTool, McpCaller } from './registry';
import { jsonResult } from './registry';
import type { McpServerInput } from './server';
import { mcpServer } from './server';
import type { JsonRpcResponse } from './wire';
import { METHOD_NOT_FOUND } from './wire';

const read = (name: string, extra: Partial<AnyMcpTool> = {}): AnyMcpTool => ({
  name,
  description: `${name} of the service`,
  inputSchema: { type: 'object', properties: { [name.replace('.', '_')]: { type: 'string' } } },
  destructive: false,
  handle: async () => jsonResult({ ok: true }),
  ...extra,
});

const TOOLS = [
  read('github.get'),
  read('github.list'),
  read('github.audit', { visibleTo: ['admin'] }),
  read('github.scoped', { scope: 'github:write' }),
  read('linear.get'),
  read('linear.list'),
];
const GROUPS = {
  github: {
    description: 'GitHub',
    tools: ['github.get', 'github.list', 'github.audit', 'github.scoped'],
  },
  linear: { description: 'Linear', tools: ['linear.get', 'linear.list'] },
};
const agent: McpCaller = { actor: agentActor({ id: 'a1', orgId: 'o1' }), scopes: new Set() };

const describing = (args: Record<string, unknown>, input: Partial<McpServerInput> = {}) =>
  runWithContext(ctxOf({}), () =>
    mcpServer({ surface: 'meta-split', groups: GROUPS, tools: TOOLS, ...input }).handle(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'describe_resource', arguments: args },
      },
      agent,
    ),
  );
const text = (answer: JsonRpcResponse | null): string =>
  (answer?.result as { content?: { text: string }[] } | undefined)?.content?.[0]?.text ?? '';
const described = async (args: Record<string, unknown>): Promise<Record<string, string[]>> => {
  const { resources } = JSON.parse(text(await describing(args))) as {
    resources: { name: string; actions: { name: string }[] }[];
  };
  return Object.fromEntries(
    resources.map((resource) => [resource.name, resource.actions.map((action) => action.name)]),
  );
};

describe('describe_resource with actions', () => {
  test('answers the named actions, with the schema the whole resource shows', async () => {
    expect(await described({ resources: ['github'], actions: ['github.get'] })).toEqual({
      github: ['github.get'],
    });
    const one = text(await describing({ resources: ['github'], actions: ['github.get'] }));
    const all = text(await describing({ resources: ['github'] }));
    const schema = '"inputSchema":{"type":"object","properties":{"github_get":{"type":"string"}}}';
    expect(all).toContain(schema);
    expect(one).toContain(schema);
    expect(one).not.toContain('github_list');
  });

  test('over several resources, one with none of them is left out', async () => {
    const resources = ['github', 'linear'];
    expect(
      await described({ resources, actions: ['linear.list', 'github.get', 'github.get'] }),
    ).toEqual({ github: ['github.get'], linear: ['linear.list'] });
    expect(await described({ resources, actions: ['linear.get'] })).toEqual({
      linear: ['linear.get'],
    });
  });

  test('no filter, and an empty one, answer the whole resource', async () => {
    const whole = await described({ resources: ['github'] });
    expect(whole).toEqual({ github: ['github.get', 'github.list', 'github.scoped'] });
    expect(await described({ resources: ['github'], actions: [] })).toEqual(whole);
  });

  test('a hidden action, an absent one and one of another resource are one answer', async () => {
    const answers = await Promise.all(
      ['github.audit', 'github.wagon', 'linear.get', '__proto__'].map(async (name) => {
        const answer = await describing({ resources: ['github'], actions: ['github.get', name] });
        expect(answer?.error?.code).toBe(METHOD_NOT_FOUND);
        expect(answer?.error?.data).toBeUndefined();
        return JSON.stringify(answer).replace(name, 'NAME');
      }),
    );
    expect(new Set(answers).size).toBe(1);
  });

  test('under `notFound: result` the nearest visible action is named, and never the hidden one', async () => {
    const asking = (name: string) =>
      describing({ resources: ['github'], actions: [name] }, { notFound: 'result' });
    expect(text(await asking('get'))).toContain('{"resource":"github","action":"github.get"}');
    expect(text(await asking('linear.get'))).toContain(
      '{"resource":"linear","action":"linear.get"}',
    );
    expect(text(await asking('github.audi'))).not.toContain('audit');
  });

  test('a recipe step that names an action is held to the catalog at boot', () => {
    const meta = MetaSurface.build({ surface: 'meta-split', groups: GROUPS, tools: TOOLS });
    const target = new RecipeTarget({ tools: TOOLS, meta });
    const step = (actions: readonly string[], resources = ['github']) => ({
      name: 'one',
      title: 'One',
      description: 'One action',
      steps: [{ tool: 'describe_resource', why: 'read it', example: { resources, actions } }],
    });
    expect(() => checkRecipes([step(['github.get', '<another>'])], target)).not.toThrow();
    expect(() => checkRecipes([step(['linear.get'])], target)).toThrow(/no action "linear\.get"/);
    expect(() => checkRecipes([step(['any.thing'], ['<service>'])], target)).not.toThrow();
    const visible = (actions: readonly string[]) =>
      target.visible('describe_resource', { resources: ['github'], actions }, agent);
    expect(visible(['github.get'])).toBe(true);
    expect(visible(['github.audit'])).toBe(false);
    // Seen, and not to be called with this token: followable no more than a step that calls it.
    expect(visible(['github.scoped'])).toBe(false);
    const scoped = { ...agent, scopes: new Set(['github:write']) };
    const step2 = { resources: ['github'], actions: ['github.scoped'] };
    expect(target.visible('describe_resource', step2, scoped)).toBe(true);
  });
});
