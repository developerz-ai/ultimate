// Recipes on the surface a server SERVES: on `'meta'` / `'meta-split'` a step names a door and is
// checked against the door's published schema and, for a literal resource and action, against that
// action's — wrong door, unknown action and bad params refuse at boot; a grouped tool named directly
// is a call no meta caller can make. Visibility follows the caller's own surface and the action.

import { afterEach, describe, expect, test } from 'bun:test';
import { agentActor, ctxOf, runWithContext } from '@ultimat3/core';
import { t } from '@ultimat3/schema';
import { defineAppMcp } from './app-tools';
import type { McpSurfaceOption } from './meta-surface';
import { resetServedRecipes } from './recipe-links';
import { replayRecipes } from './recipe-replay';
import type { McpRecipe, McpRecipeStep } from './recipes';
import type { McpCaller } from './registry';
import type { McpServer } from './server';

afterEach(resetServedRecipes);

const tools = {
  whoami: {
    description: 'Who is calling.',
    input: t.object({}),
    policy: 'hub:read',
    destructive: false,
    handle: () => ({ id: 'a1' }),
  },
  renameHub: {
    description: 'Rename the hub.',
    input: t.object({ title: t.string.min(3) }),
    policy: 'hub:write',
    effect: 'write',
    handle: () => ({ ok: true }),
  },
  closeHub: {
    description: 'Close the hub.',
    input: t.object({ reason: t.string }),
    policy: 'hub:write',
    effect: 'delete',
    handle: () => ({ ok: true }),
  },
  ping: {
    description: 'Ungrouped: reached by name on every surface.',
    input: t.object({}),
    policy: 'hub:read',
    destructive: false,
    handle: () => ({ pong: true }),
  },
} as const;

const groups = {
  hub: { description: 'The hub.', tools: ['whoami', 'renameHub', 'closeHub'] },
};

const recipe = (name: string, steps: readonly McpRecipeStep[]): McpRecipe => ({
  name,
  title: `Recipe ${name}`,
  description: 'A recipe.',
  steps,
});

const step = (tool: string, example?: Record<string, unknown>): McpRecipeStep => ({
  tool,
  why: 'because',
  ...(example === undefined ? {} : { example }),
});

const serve = (
  recipes: readonly McpRecipe[],
  surface: McpSurfaceOption = 'meta-split',
  extra = {},
) => defineAppMcp({ name: 'hub', tools, groups, surface, recipes, ...extra }).server;

const codeOf = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    return (error as { code?: string }).code ?? 'no code';
  }
  return 'booted';
};

const causeOf = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    return String((error as { cause?: unknown }).cause);
  }
  return '';
};

const caller = (role: string, permissions = ['hub:read', 'hub:write']): McpCaller => ({
  actor: agentActor({ id: `agent-${role}`, orgId: 'o1', permissions }),
  role,
  scopes: new Set(),
});

const listed = async (server: McpServer, who: McpCaller): Promise<readonly string[]> => {
  const answer = await runWithContext(ctxOf({}), () =>
    server.handle(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'docs', arguments: {} } },
      who,
    ),
  );
  const text = (answer?.result as { content: { text: string }[] } | undefined)?.content[0]?.text;
  return (JSON.parse(text ?? '{"recipes":[]}') as { recipes: { name: string }[] }).recipes.map(
    (row) => row.name,
  );
};

describe('meta-split: a step that names a door is refused when the call it documents is wrong', () => {
  test('an action sent through the wrong door', () => {
    const wrong = recipe('wrong', [
      step('read_resource', { resource: 'hub', action: 'renameHub', params: { title: 'Lobby' } }),
    ]);
    expect(codeOf(() => serve([wrong]))).toBe('X_MCP_RECIPE_EXAMPLE_INVALID');
    expect(causeOf(() => serve([wrong]))).toContain('runs through write_resource');
  });

  test('an action no resource answers', () => {
    const missing = recipe('missing', [step('read_resource', { resource: 'hub', action: 'nope' })]);
    expect(codeOf(() => serve([missing]))).toBe('X_MCP_RECIPE_TOOL_UNKNOWN');
    expect(causeOf(() => serve([missing]))).toContain('hub/nope');
  });

  test('params the action refuses', () => {
    const short = recipe('short', [
      step('write_resource', { resource: 'hub', action: 'renameHub', params: { title: 'x' } }),
    ]);
    expect(codeOf(() => serve([short]))).toBe('X_MCP_RECIPE_EXAMPLE_INVALID');
    expect(causeOf(() => serve([short]))).toContain('params.title');
  });

  test('an envelope the door refuses', () => {
    const extra = recipe('extra', [
      step('read_resource', { resource: 'hub', action: 'whoami', stray: 1 }),
    ]);
    expect(codeOf(() => serve([extra]))).toBe('X_MCP_RECIPE_EXAMPLE_INVALID');
  });

  test('a door the surface does not serve', () => {
    const manage = recipe('manage', [
      step('manage_resource', { resource: 'hub', action: 'whoami' }),
    ]);
    expect(codeOf(() => serve([manage]))).toBe('X_MCP_RECIPE_TOOL_UNKNOWN');
  });

  test('a grouped tool by its own name still boots, and no meta caller is shown it', async () => {
    const inner = recipe('inner', [step('whoami', {})]);
    const viaDoor = recipe('via-door', [
      step('read_resource', { resource: 'hub', action: 'whoami' }),
    ]);
    expect(codeOf(() => serve([inner]))).toBe('booted');
    expect(codeOf(() => serve([recipe('bad', [step('renameHub', { title: 'x' })])]))).toBe(
      'X_MCP_RECIPE_EXAMPLE_INVALID',
    );
    expect(await listed(serve([inner, viaDoor]), caller('staff'))).toEqual(['via-door']);
  });

  test('a resource describe_resource cannot find, a placeholder beside it or not', () => {
    const lost = recipe('lost', [step('describe_resource', { resources: ['nope'] })]);
    expect(codeOf(() => serve([lost]))).toBe('X_MCP_RECIPE_EXAMPLE_INVALID');
    const mixed = recipe('mixed', [step('describe_resource', { resources: ['nope', '<other>'] })]);
    expect(codeOf(() => serve([mixed]))).toBe('X_MCP_RECIPE_EXAMPLE_INVALID');
  });
});

describe('meta-split: the doors a caller calls boot', () => {
  test('every door, docs and an ungrouped tool, with placeholders and the delete flags', () => {
    const tour = recipe('tour', [
      step('list_resources', {}),
      step('describe_resource', { resources: ['hub'] }),
      step('read_resource', { resource: 'hub', action: 'whoami' }),
      step('write_resource', {
        resource: 'hub',
        action: 'renameHub',
        params: { title: '<title>' },
      }),
      step('delete_resource', { resource: 'hub', action: 'renameHub', params: { title: 'Lobby' } }),
      step('delete_resource', {
        resource: 'hub',
        action: 'closeHub',
        params: { reason: 'done', live: true, confirmed_by_user: true },
      }),
      step('read_resource', { resource: '<resource>', action: '<action>' }),
      step('ping', {}),
      step('docs', { q: 'hub' }),
    ]);
    expect(codeOf(() => serve([tour]))).toBe('booted');
  });

  test('the tenant arg the doors publish may be named', () => {
    const tenant = {
      arg: 'project',
      resolve: ({ person }: { person: McpCaller['actor'] }) => person,
      list: () => [],
    };
    const scoped = recipe('scoped', [
      step('read_resource', { project: 'acme/web', resource: 'hub', action: 'whoami' }),
    ]);
    expect(codeOf(() => serve([scoped], 'meta-split', { tenant }))).toBe('booted');
    expect(codeOf(() => serve([scoped], 'meta-split'))).toBe('X_MCP_RECIPE_EXAMPLE_INVALID');
  });

  test('replayRecipes calls the door through the real server', async () => {
    const read = recipe('read', [step('read_resource', { resource: 'hub', action: 'whoami' })]);
    const server = serve([read]);
    const report = await runWithContext(ctxOf({}), () =>
      replayRecipes(server, [read], { caller: caller('agent') }),
    );
    expect(report.calls).toEqual(['recipe "read" step 1 (read_resource)']);
  });
});

describe('meta: manage_resource is the door', () => {
  test('manage_resource boots with any action; the split doors do not', () => {
    const run = recipe('run', [
      step('manage_resource', { resource: 'hub', action: 'closeHub', params: { reason: 'x' } }),
    ]);
    expect(codeOf(() => serve([run], 'meta'))).toBe('booted');
    const split = recipe('split', [step('read_resource', { resource: 'hub', action: 'whoami' })]);
    expect(codeOf(() => serve([split], 'meta'))).toBe('X_MCP_RECIPE_TOOL_UNKNOWN');
  });
});

describe('flat: the doors are not tools', () => {
  test('a door on a flat server is unknown; the tool itself boots', () => {
    const door = recipe('door', [step('read_resource', { resource: 'hub', action: 'whoami' })]);
    const flat = (recipes: readonly McpRecipe[]) =>
      defineAppMcp({ name: 'hub', tools, recipes }).server;
    expect(codeOf(() => flat([door]))).toBe('X_MCP_RECIPE_TOOL_UNKNOWN');
    expect(codeOf(() => flat([recipe('inner', [step('whoami', {})])]))).toBe('booted');
  });
});

describe('a per-caller surface: each caller sees the recipes it can follow', () => {
  const surface = (who: McpCaller) => (who.role === 'staff' ? 'meta-split' : 'flat');
  const viaDoor = recipe('via-door', [
    step('read_resource', { resource: 'hub', action: 'whoami' }),
  ]);
  const byName = recipe('by-name', [step('whoami', {})]);
  const both = recipe('both', [step('ping', {})]);

  test('both spellings boot', () => {
    expect(codeOf(() => serve([viaDoor, byName, both], surface))).toBe('booted');
  });

  test('a meta caller sees the door recipe, a flat caller the named one', async () => {
    const server = serve([viaDoor, byName, both], surface);
    expect(await listed(server, caller('staff'))).toEqual(['via-door', 'both']);
    expect(await listed(server, caller('customer'))).toEqual(['by-name', 'both']);
  });

  test('a door recipe is hidden when the action it addresses is', async () => {
    const write = recipe('write', [
      step('write_resource', { resource: 'hub', action: 'renameHub', params: { title: 'Lobby' } }),
    ]);
    const server = serve([viaDoor, write], 'meta-split', {
      scopes: { 'hub:read': ['whoami', 'ping', 'closeHub'], 'hub:admin': ['renameHub'] },
    });
    const reader = { ...caller('staff'), scopes: new Set(['hub:read']) };
    expect(await listed(server, reader)).toEqual(['via-door']);
    const admin = { ...caller('staff'), scopes: new Set(['hub:read', 'hub:admin']) };
    expect(await listed(server, admin)).toEqual(['via-door', 'write']);
  });
});

describe('the edges of the boot check', () => {
  test('a caller’s own recipe through the wrong door is not shown', async () => {
    const wrong = recipe('wrong', [
      step('read_resource', { resource: 'hub', action: 'renameHub', params: { title: 'Lobby' } }),
    ]);
    const right = recipe('right', [
      step('write_resource', { resource: 'hub', action: 'renameHub', params: { title: 'Lobby' } }),
    ]);
    const server = serve([], 'meta-split', { extraRecipes: () => [wrong, right] });
    expect(await listed(server, caller('staff'))).toEqual(['right']);
  });

  test('a per-caller catalog may add the action or resource the boot lacks', () => {
    const later = recipe('later', [
      step('read_resource', { resource: 'crm', action: 'findLead' }),
      step('describe_resource', { resources: ['crm'] }),
    ]);
    expect(codeOf(() => serve([later]))).toBe('X_MCP_RECIPE_TOOL_UNKNOWN');
    expect(codeOf(() => serve([later], 'meta-split', { catalog: () => ({ tools: [] }) }))).toBe(
      'booted',
    );
  });

  test('describe_resource is shown only to a caller who can see every literal resource', async () => {
    const staffOnly = {
      ...tools,
      audit: {
        description: 'Staff audit.',
        input: t.object({}),
        policy: 'hub:read',
        destructive: false,
        visibleTo: ['staff'],
        handle: () => ({ ok: true }),
      },
    } as const;
    const look = recipe('look', [step('describe_resource', { resources: ['staff', '<other>'] })]);
    const server = defineAppMcp({
      name: 'hub',
      tools: staffOnly,
      groups: { ...groups, staff: { description: 'Staff.', tools: ['audit'] } },
      surface: 'meta-split',
      recipes: [look],
    }).server;
    expect(await listed(server, caller('staff'))).toEqual(['look']);
    expect(await listed(server, caller('customer'))).toEqual([]);
  });
});
