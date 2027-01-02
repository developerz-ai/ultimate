// One view per SET of tools, and what makes two answers the same set: every tool, every group and
// every declared gate. The caller is no part of it, so the first half runs two people side by side.
//
// The work is counted, not timed: names written into a view, which was every tool on every request.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { registerToolGate, resetActions } from '@ultimat3/action';
import { agentActor, ctxOf, runWithContext } from '@ultimat3/core';
import { clearPermissions, clearRoles, definePermissions, defineRoles } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import type { McpRuntimeCatalog } from './app-catalog';
import { catalogSets, SET_WEIGHT } from './app-catalog';
import { defineAppMcp } from './app-tools';
import { McpCatalogUnresolvedError } from './catalog-errors';
import type { AnyMcpTool, McpCaller } from './registry';
import { layeredEntryCount } from './registry';
import { runtimeTool } from './runtime-tool';
import type { McpResolvedCatalog } from './server-catalog';
import { onMerged } from './server-catalog';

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

const ping = {
  description: 'Answers. Read-only.',
  input: t.object({}),
  policy: 'item:read' as const,
  destructive: false,
  handle: () => ({ ok: true }),
};
/** A server with `statics` grouped tools of its own beside whatever `catalog` answers. */
const serving = (catalog: (who: McpCaller) => McpRuntimeCatalog, statics = ['ping']) =>
  defineAppMcp({
    errorAudience: 'developer',
    tools: Object.fromEntries(statics.map((name) => [name, ping])),
    surface: 'meta',
    groups: { base: { description: 'Static', tools: statics } },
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
/** The method itself, which asks the catalog as a call does. */
const names = (server: Server, who: McpCaller) =>
  runWithContext(ctxOf({}), () =>
    server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, who),
  );
const said = (what: string, as: string) => `\\"said\\":\\"${what}\\",\\"as\\":\\"${as}\\"`;

/** The names written into views while `work` ran. */
async function writtenBy(work: () => Promise<unknown>): Promise<number> {
  const before = layeredEntryCount();
  await work();
  return layeredEntryCount() - before;
}
/** What a view of `tools` tools in one group holds: each in the registry, the surface and its group. */
const viewOf = (tools: number): number => 3 * tools + 1;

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
  test('a hundred and fifty requests ask the catalog each time and merge its answer once', async () => {
    const tools = Array.from({ length: 20 }, (_, n) => item(`item_${n}`));
    const asked: string[] = [];
    const server = serving((who) => {
      asked.push(who.actor.id);
      return items(tools);
    });
    const written = await writtenBy(async () => {
      for (let n = 0; n < 50; n += 1) {
        expect(await run(server, ada, 'item_3')).toContain(said('item_3', 'ada'));
        await list(server, kenji);
        await names(server, ada);
      }
    });
    expect(written).toBe(viewOf(20));
    expect(asked).toEqual(Array.from({ length: 50 }, () => ['ada', 'kenji', 'ada']).flat());
  });

  test('a view holds what its set adds, however many static tools it is laid over', async () => {
    const statics = Array.from({ length: 200 }, (_, n) => `static_${n}`);
    const own = new Map(Array.from({ length: 30 }, (_, n) => [`person_${n}`, item(`own_${n}`)]));
    const server = serving(
      (who) => items([...own].flatMap(([id, tool]) => (id === who.actor.id ? tool : []))),
      statics,
    );
    const written = await writtenBy(async () => {
      for (const [id, tool] of own) {
        expect(await run(server, caller(id), tool.name)).toContain(said(tool.name, id));
        const seen = await list(server, caller(id));
        expect(statics.filter((name) => !seen.includes(name))).toEqual([]);
      }
    });
    expect(written).toBe(30 * viewOf(1));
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
    const written = await writtenBy(async () => {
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
    expect(written).toBe(2 * viewOf(2));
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

  test('and so are they under another note', async () => {
    const tools = [item('one')];
    const server = serving((who) => ({
      tools,
      groups: { items: { ...group(tools), note: `A mark means what ${who.actor.id} wrote.` } },
    }));
    for (let round = 0; round < 2; round += 1) {
      for (const who of [ada, kenji]) {
        const described = await ask(server, who, 'describe_resource', { resources: ['items'] });
        expect(JSON.stringify(described)).toContain(`A mark means what ${who.actor.id} wrote.`);
      }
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

  test('a static tool registered since is served beside the kept set, and never under one name', async () => {
    const tools = [item('one')];
    const server = serving(() => items(tools));
    const listed = async () => JSON.stringify(await names(server, ada));
    expect(await listed()).not.toContain('"late"');
    const late = { ...server.tools.get('ping'), description: 'Late. Read-only.' } as AnyMcpTool;
    server.tools.register({ ...late, name: 'late' });
    expect(await listed()).toContain('"late"');
    expect(await run(server, ada, 'one')).toContain(said('one', 'ada'));
    server.tools.register({ ...late, name: 'one' });
    for (let round = 0; round < 2; round += 1) {
      expect(await listed()).toContain('X_MCP_CATALOG_TOOL_DUPLICATE');
    }
  });

  test('a gate declared since is asked, and shows on the listing', async () => {
    const tools = [item('one')];
    const server = serving(() => items(tools));
    expect(await list(server, ada)).not.toContain('one (confirms)');
    let gated = 0;
    registerToolGate(['one'], () => {
      gated += 1;
      return Promise.reject(new Error('a person decides'));
    });
    expect(await list(server, ada)).toContain('one (confirms)');
    expect(await run(server, ada, 'one')).not.toContain(said('one', 'ada'));
    expect(gated).toBe(1);
    resetActions();
    expect(await list(server, ada)).not.toContain('one (confirms)');
    expect(await run(server, ada, 'one')).toContain(said('one', 'ada'));
    expect(gated).toBe(1);
  });
});

describe('what is kept', () => {
  /** Resolves `answer`, merges it unless told not to, and says whether it had to be worked out. */
  const asking = (max: number) => {
    const sets = catalogSets(max);
    return (answer: McpRuntimeCatalog, merges = true): boolean => {
      let worked = false;
      const resolved = sets.resolve(answer, () => {
        worked = true;
        return { tools: [] };
      });
      if (worked && merges) onMerged(resolved)?.();
      return worked;
    };
  };
  const set = (name: string, size: number) =>
    items(Array.from({ length: size }, (_, n) => item(`${name}_${n}`)));

  test('no more than the bound, the least recently used first', () => {
    // A set of four in one group weighs itself, its tools, its group and the names that lists.
    const works = asking(3 * (SET_WEIGHT + 9) - 1);
    const [a, b, c] = [set('a', 4), set('b', 4), set('c', 4)];
    expect([works(a), works(b)]).toEqual([true, true]);
    // `a` is used again, so `b` is the one that goes when `c` comes.
    expect([works(a), works(c), works(a), works(c)]).toEqual([false, true, false, false]);
    expect(works(b)).toBe(true);
  });

  test('a set above the bound stays until the next one comes', () => {
    const works = asking(3);
    const large = set('large', 10);
    expect([works(large), works(large)]).toEqual([true, false]);
    expect([works(set('small', 1)), works(large)]).toEqual([true, true]);
  });

  test('empty sets are bounded too', () => {
    const works = asking(2);
    const none = (description: string) => ({
      tools: [],
      groups: { items: { description, tools: [] } },
    });
    for (const description of ['a', 'b', 'c', 'a']) expect(works(none(description))).toBe(true);
    expect(works(none('a'))).toBe(false);
  });

  test('a group that names the static tools weighs what it names', () => {
    const works = asking(2 * (SET_WEIGHT + 7) - 1);
    const naming = (description: string) => ({
      tools: [],
      groups: { base: { description, tools: Array.from({ length: 6 }, (_, n) => `static_${n}`) } },
    });
    expect([works(naming('a')), works(naming('b')), works(naming('a'))]).toEqual([
      true,
      true,
      true,
    ]);
  });

  test('a group weighs one, also when it lists nothing', () => {
    const works = asking(2 * (SET_WEIGHT + 100) - 1);
    const empty = (description: string) => ({
      tools: [],
      groups: Object.fromEntries(
        Array.from({ length: 100 }, (_, n) => [`g_${n}`, { description, tools: [] }]),
      ),
    });
    expect([works(empty('a')), works(empty('b')), works(empty('a'))]).toEqual([true, true, true]);
  });

  test('no set before it is merged, so a refused one takes no place', () => {
    const works = asking(2 * (SET_WEIGHT + 9));
    const [a, b] = [set('a', 4), set('b', 4)];
    expect([works(a), works(b)]).toEqual([true, true]);
    for (let n = 0; n < 5; n += 1) expect(works(set(`refused_${n}`, 4), false)).toBe(true);
    expect([works(a), works(b)]).toEqual([false, false]);
  });

  test('one set of two first requests that merged it side by side', () => {
    const sets = catalogSets(2 * (SET_WEIGHT + 3));
    const [answer, other] = [set('a', 1), set('b', 1)];
    const empty = (): McpResolvedCatalog => ({ tools: [] });
    const [first, second] = [sets.resolve(answer, empty), sets.resolve(answer, empty)];
    onMerged(sets.resolve(other, empty))?.();
    onMerged(first)?.();
    onMerged(second)?.();
    // Kept twice, `a` would have pushed `other` out.
    expect(sets.resolve(answer, empty)).toBe(second);
    const never = (): McpResolvedCatalog => expect.unreachable('the other set was dropped');
    sets.resolve(other, never);
  });

  test('a catalog the merge refuses is refused each time, and leaves the kept ones alone', async () => {
    const good = [item('one')];
    let answer = items(good);
    const server = serving(() => answer);
    expect(await run(server, ada, 'one')).toContain(said('one', 'ada'));
    // `ping` is a static tool, which only the merge can know.
    answer = items([item('ping')]);
    for (let round = 0; round < 2; round += 1) {
      expect(await run(server, ada, 'ping')).toContain('X_MCP_CATALOG_TOOL_DUPLICATE');
    }
    answer = items(good);
    const written = await writtenBy(async () => {
      expect(await run(server, ada, 'one')).toContain(said('one', 'ada'));
    });
    expect(written).toBe(0);
  });

  test('nothing of an answer that is refused, or that has no catalog’s shape', () => {
    const sets = catalogSets();
    const answer = set('a', 1);
    const served = { name: 'served' } as unknown as AnyMcpTool;
    let asked = 0;
    const refusedOnce = (): McpResolvedCatalog => {
      asked += 1;
      if (asked === 1) throw new McpCatalogUnresolvedError({ cause: 'refused' });
      return { tools: [served] };
    };
    expect(() => sets.resolve(answer, refusedOnce)).toThrow('refused');
    expect(sets.resolve(answer, refusedOnce).tools).toEqual([served]);
    expect(asked).toBe(2);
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
