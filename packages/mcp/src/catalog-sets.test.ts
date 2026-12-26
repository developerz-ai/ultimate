// One view per SET of tools, and what makes two answers the same set: every tool, every group and
// every declared gate. The caller is no part of it, so the first half runs two people side by side.
//
// The work is counted, not timed: tools registered, which was all of them on every request.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { registerToolGate, resetActions } from '@ultimat3/action';
import { agentActor, ctxOf, runWithContext } from '@ultimat3/core';
import { clearPermissions, clearRoles, definePermissions, defineRoles } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import type { McpRuntimeCatalog } from './app-catalog';
import { defineAppMcp } from './app-tools';
import { McpCatalogUnresolvedError } from './catalog-errors';
import { catalogSets } from './catalog-sets';
import type { McpCaller } from './registry';
import { registeredToolCount } from './registry';
import { runtimeTool } from './runtime-tool';
import type { McpResolvedCatalog } from './server-catalog';

const caller = (id: string, roles: readonly string[] = ['owner']): McpCaller => ({
  actor: agentActor({ id, orgId: 'acme', roles: [...roles] }),
  scopes: new Set<string>(),
});
const ada = caller('ada');
const kenji = caller('kenji');

const item = (name: string, says = name) =>
  runtimeTool({
    name,
    description: `Reads ${name}. Read-only.`,
    inputSchema: { type: 'object', properties: {} },
    permission: 'item:read',
    destructive: false,
    run: ({ ctx }) => ({ said: says, as: ctx.actor.id }),
  });
type Item = ReturnType<typeof item>;

const group = (tools: readonly Item[], description = 'Items') => ({
  description,
  tools: tools.map((tool) => tool.name),
});
/** Fresh arrays and groups around the same tools, as an app that asks its database hands them over. */
const items = (tools: readonly Item[], description?: string): McpRuntimeCatalog => ({
  tools: [...tools],
  groups: { items: group(tools, description) },
});

const serving = (catalog: (who: McpCaller) => McpRuntimeCatalog) =>
  defineAppMcp({
    errorAudience: 'developer',
    tools: {
      ping: {
        description: 'Answers. Read-only.',
        input: t.object({}),
        policy: 'item:read' as const,
        destructive: false,
        handle: () => ({ ok: true }),
      },
    },
    surface: 'meta',
    groups: { base: { description: 'Static', tools: ['ping'] } },
    catalog,
  }).server;
type Server = ReturnType<typeof serving>;

const ask = async (server: Server, who: McpCaller, name: string, args = {}): Promise<string> =>
  JSON.stringify(
    await runWithContext(ctxOf({}), () =>
      server.handle(
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
        who,
      ),
    ),
  );
const run = (server: Server, who: McpCaller, action: string) =>
  ask(server, who, 'manage_resource', { resource: 'items', action, params: {} });
const list = (server: Server, who: McpCaller) => ask(server, who, 'list_resources');
const said = (what: string, as: string) => `\\"said\\":\\"${what}\\",\\"as\\":\\"${as}\\"`;

/** The tools registered while `work` ran. */
async function registeredBy(work: () => Promise<unknown>): Promise<number> {
  const before = registeredToolCount();
  await work();
  return registeredToolCount() - before;
}

beforeEach(() => {
  definePermissions(['item:read']);
  defineRoles({ owner: { grants: ['item:read'] }, reader: { grants: [] } });
});
afterEach(() => {
  resetActions();
  clearPermissions();
  clearRoles();
});

describe('one set of tools, many requests', () => {
  test('a hundred requests register each tool once', async () => {
    const tools = Array.from({ length: 20 }, (_, n) => item(`item_${n}`));
    const server = serving(() => items(tools));
    const registered = await registeredBy(async () => {
      for (let n = 0; n < 50; n += 1) {
        expect(await run(server, ada, 'item_3')).toContain(said('item_3', 'ada'));
        await list(server, kenji);
      }
    });
    // The twenty, and the static `ping` beside them. It was 21 a request.
    expect(registered).toBe(21);
  });

  test('the caller is asked about on every request of a set two callers share', async () => {
    const tools = [item('one')];
    const server = serving(() => items(tools));
    const reader = caller('rosa', ['reader']);
    for (let round = 0; round < 2; round += 1) {
      expect(await run(server, ada, 'one')).toContain(said('one', 'ada'));
      expect(await run(server, reader, 'one')).toContain('X_FORBIDDEN');
      expect(await run(server, kenji, 'one')).toContain(said('one', 'kenji'));
    }
  });
});

describe('two people with two sets', () => {
  test('side by side, neither reads nor runs a tool of the other', async () => {
    const [shared, adas, kenjis] = [item('shared'), item('adas'), item('kenjis')];
    const server = serving((who) =>
      items(who.actor.id === 'ada' ? [shared, adas] : [shared, kenjis]),
    );
    const registered = await registeredBy(async () => {
      for (let round = 0; round < 3; round += 1) {
        const [his, hers] = await Promise.all([list(server, kenji), list(server, ada)]);
        expect([hers.includes('adas'), hers.includes('kenjis')]).toEqual([true, false]);
        expect([his.includes('adas'), his.includes('kenjis')]).toEqual([false, true]);
        const [taken, own] = await Promise.all([
          run(server, kenji, 'adas'),
          run(server, ada, 'adas'),
        ]);
        expect(taken).toContain('not found');
        expect(own).toContain(said('adas', 'ada'));
      }
    });
    expect(registered).toBe(2 * 3);
  });

  test('the same tools under one name each: every caller runs their own', async () => {
    const [adas, kenjis] = [item('note', 'for ada'), item('note', 'for kenji')];
    const server = serving((who) => items([who.actor.id === 'ada' ? adas : kenjis]));
    for (let round = 0; round < 2; round += 1) {
      expect(await run(server, ada, 'note')).toContain(said('for ada', 'ada'));
      expect(await run(server, kenji, 'note')).toContain(said('for kenji', 'kenji'));
    }
  });

  test('the same tools under another description or another resource are another set', async () => {
    const tools = [item('one'), item('two')];
    const server = serving((who) =>
      items(tools, who.actor.id === 'ada' ? 'Your own words' : 'Written by another member'),
    );
    for (let round = 0; round < 2; round += 1) {
      expect(await list(server, ada)).toContain('Your own words');
      expect(await list(server, kenji)).toContain('Written by another member');
    }
    const grouped = serving((who) => ({
      tools,
      groups: { [who.actor.id === 'ada' ? 'items' : 'other']: group(tools) },
    }));
    for (let round = 0; round < 2; round += 1) {
      expect(await run(grouped, ada, 'one')).toContain(said('one', 'ada'));
      expect(await run(grouped, kenji, 'one')).toContain('not found');
    }
  });
});

describe('a set that changes between two calls', () => {
  test('a tool built again under its name answers as the new one, and back again', async () => {
    const [before, after] = [item('one', 'before'), item('one', 'after')];
    const rest = Array.from({ length: 5 }, (_, n) => item(`rest_${n}`));
    let current = before;
    const server = serving(() => items([...rest, current]));
    expect(await run(server, ada, 'one')).toContain(said('before', 'ada'));
    current = after;
    expect(await run(server, ada, 'one')).toContain(said('after', 'ada'));
    current = before;
    expect(await run(server, ada, 'one')).toContain(said('before', 'ada'));
  });

  // One at a time: were both changed, either copy would hide that the other is missing.
  test('a tool the app exchanges in its own array is read as it is now', async () => {
    const tools = [item('one', 'before'), item('two')];
    const groups = { items: group(tools) };
    const server = serving(() => ({ tools, groups }));
    expect(await run(server, ada, 'one')).toContain(said('before', 'ada'));
    tools[0] = item('one', 'after');
    expect(await run(server, ada, 'one')).toContain(said('after', 'ada'));
  });

  test('a resource the app changes in its own group is read as it is now', async () => {
    const tools = [item('one'), item('two')];
    const own = { description: 'Items', tools: ['one', 'two'] };
    const server = serving(() => ({ tools, groups: { items: own } }));
    expect(await run(server, ada, 'two')).toContain(said('two', 'ada'));
    own.tools.pop();
    expect(await run(server, ada, 'two')).toContain('not found');
    own.description = 'Fewer items';
    expect(await list(server, ada)).toContain('Fewer items');
  });

  test('a tool that leaves its resource and stays in the catalog is no longer reached there', async () => {
    const tools = [item('one'), item('two')];
    let named = ['one', 'two'];
    const server = serving(() => ({
      tools,
      groups: { items: { description: 'Items', tools: named } },
    }));
    expect(await run(server, ada, 'two')).toContain(said('two', 'ada'));
    named = ['one'];
    expect(await run(server, ada, 'two')).toContain('not found');
  });

  test('a gate declared since is asked, and shows on the listing', async () => {
    const tools = [item('one')];
    const server = serving(() => items(tools));
    expect(await list(server, ada)).not.toContain('one (confirms)');
    registerToolGate(['one'], () => Promise.reject(new Error('a person decides')));
    expect(await list(server, ada)).toContain('one (confirms)');
    expect(await run(server, ada, 'one')).not.toContain('said');
    resetActions();
    expect(await list(server, ada)).not.toContain('one (confirms)');
  });
});

describe('what is kept', () => {
  /** Resolves `answer`, and says whether it had to be worked out. */
  const asking = (max: number) => {
    const sets = catalogSets(max);
    return (answer: McpRuntimeCatalog): boolean => {
      let worked = false;
      sets.resolve(answer, () => {
        worked = true;
        return { tools: [] };
      });
      return worked;
    };
  };
  const set = (name: string, size: number) =>
    items(Array.from({ length: size }, (_, n) => item(`${name}_${n}`)));

  test('no more than the bound, the least recently used first', () => {
    const works = asking(12);
    const [a, b, c] = [set('a', 4), set('b', 4), set('c', 4)];
    expect([a, b].map(works)).toEqual([true, true]);
    // `a` is used again, so `b` is the one that goes when `c` comes.
    expect([a, c, a, c].map(works)).toEqual([false, true, false, false]);
    expect(works(b)).toBe(true);
  });

  test('a set above the bound stays until the next one comes', () => {
    const works = asking(3);
    const large = set('large', 10);
    expect([large, large, set('small', 1), large].map(works)).toEqual([true, false, true, true]);
  });

  test('empty sets are bounded too', () => {
    const works = asking(2);
    const none = (description: string) => ({
      tools: [],
      groups: { items: { description, tools: [] } },
    });
    expect([none('a'), none('b'), none('c'), none('a')].map(works)).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect(works(none('a'))).toBe(false);
  });

  test('nothing of an answer that is refused, or that has no catalog’s shape', () => {
    const sets = catalogSets();
    const answer = set('a', 1);
    const refuse = (): McpResolvedCatalog => {
      throw new McpCatalogUnresolvedError({ cause: 'refused' });
    };
    expect(() => sets.resolve(answer, refuse)).toThrow('refused');
    expect(() => sets.resolve(answer, refuse)).toThrow('refused');
    // Handed on as it came, for the refusal that is worded elsewhere.
    for (const shape of [null, { tools: 'all' }, { tools: [], groups: { items: { tools: [] } } }]) {
      const odd = shape as unknown as McpRuntimeCatalog;
      const seen: unknown[] = [];
      for (let round = 0; round < 2; round += 1) {
        sets.resolve(odd, (given) => {
          seen.push(given);
          return { tools: [] };
        });
      }
      expect(seen).toEqual([odd, odd]);
      expect(seen[0]).toBe(odd);
    }
  });
});
