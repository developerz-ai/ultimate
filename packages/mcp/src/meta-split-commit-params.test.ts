// `split.commitParams`: what a commit needs in its params besides what the caller sent, said in both
// answers that lead to one: the preview's `commit_with`, and the `retry_with` of a `live` call nobody
// approved. Each is then the call that runs, sent as it is given. With no hook, or one that adds
// nothing, both answers are the bytes they were.

import { beforeEach, describe, expect, test } from 'bun:test';
import { agentActor, ctxOf, defineError, runWithContext, useContext } from '@ultimat3/core';
import type { McpSplitCall, McpSplitOptions } from './meta-split-options';
import type { AnyMcpTool, McpCaller } from './registry';
import { jsonResult } from './registry';
import type { McpServerInput } from './server';
import { mcpServer } from './server';
import type { JsonRpcResponse } from './wire';

const ReasonRequired = defineError({
  code: 'X_MCP_COMMIT_PARAMS_TEST_REASON_REQUIRED',
  title: 'a commit that does not say why',
  status: 422,
  cause: 'this commit carries no _reason',
  fix: 'x errors explain X_MCP_COMMIT_PARAMS_TEST_REASON_REQUIRED',
});

const WHY = '<what this is for, and why now>';
const agent: McpCaller = { actor: agentActor({ id: 'a1', orgId: 'o1' }), scopes: new Set() };

let ran: unknown[] = [];
let asked: McpSplitCall[] = [];

const tool = (name: string, flag?: 'live' | 'confirmed_by_user'): AnyMcpTool => ({
  name,
  description: name,
  effect: 'delete',
  inputSchema: {
    type: 'object',
    properties: {
      issue: { type: 'number' },
      note: { type: 'string', default: 'none' },
      _reason: { type: 'string' },
      ...(flag === undefined ? {} : { [flag]: { type: 'boolean' } }),
    },
    required: ['issue'],
    additionalProperties: false,
  },
  handle: async (args) => {
    if (args['live'] === false) return jsonResult({ own: 'preview' });
    if (typeof args['_reason'] !== 'string') throw new ReasonRequired();
    ran.push(args);
    return jsonResult({ ok: true });
  },
});
const TOOLS = [tool('remove'), tool('own', 'live'), tool('asks', 'confirmed_by_user')];

const server = (split?: McpSplitOptions, extra: Partial<McpServerInput> = {}) =>
  mcpServer({
    surface: 'meta-split',
    groups: { issues: { description: 'Issues', tools: TOOLS.map((one) => one.name) } },
    tools: TOOLS,
    errorAudience: 'caller',
    ...(split === undefined ? {} : { split }),
    ...extra,
  });

const send = (mcp: ReturnType<typeof mcpServer>, args: Record<string, unknown>) =>
  runWithContext(ctxOf({}), () =>
    mcp.handle(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'delete_resource', arguments: args },
      },
      agent,
    ),
  );
const text = (answer: JsonRpcResponse | null): string =>
  (answer?.result as { content?: { text: string }[] } | undefined)?.content?.[0]?.text ?? '';
const retryOf = (answer: JsonRpcResponse | null): Record<string, unknown> => {
  const result = answer?.result as
    | { structuredContent?: { meta: { retry_with: Record<string, unknown> } } }
    | undefined;
  return result?.structuredContent?.meta.retry_with ?? {};
};

/** The app's rule: a commit says why, unless this one already does. */
const why: McpSplitOptions = {
  commitParams: (call) => {
    asked.push(call);
    return typeof call.params['_reason'] === 'string' ? undefined : { _reason: WHY };
  },
};
const CALL = { resource: 'issues', action: 'remove', params: { issue: 4 } };

beforeEach(() => {
  ran = [];
  asked = [];
});

describe('split.commitParams', () => {
  test('the preview laid over the call, as it is given, is the commit that runs', async () => {
    const mcp = server(why);
    const preview = JSON.parse(text(await send(mcp, CALL)));
    expect(preview).toEqual({
      preview: true,
      ran: false,
      resource: 'issues',
      action: 'remove',
      params: { issue: 4, note: 'none' },
      commit_with: {
        live: true,
        confirmed_by_user: true,
        params: { issue: 4, note: 'none', _reason: WHY },
      },
    });
    expect(ran).toEqual([]);
    expect(text(await send(mcp, { ...CALL, ...preview.commit_with }))).toBe('{"ok":true}');
    expect(ran).toEqual([{ issue: 4, note: 'none', _reason: WHY }]);
  });

  test('the prompt says it in both halves, and `retry_with` as it is given runs', async () => {
    const mcp = server(why);
    const prompt = await send(mcp, { ...CALL, live: true });
    expect(text(prompt)).toContain(
      `delete_resource({ resource: "issues", action: "remove", params: { ...params, _reason: ${JSON.stringify(WHY)} }, live: true, confirmed_by_user: true }) with the same params and _reason filled in`,
    );
    expect(retryOf(prompt)).toEqual({
      resource: 'issues',
      action: 'remove',
      params: { issue: 4, _reason: WHY },
      live: true,
      confirmed_by_user: true,
    });
    expect(text(await send(mcp, retryOf(prompt)))).toBe('{"ok":true}');
  });

  test('params too long to repeat are named in the text, with what to add to them', async () => {
    const note = 'x'.repeat(3000);
    const prompt = await send(server(why), { ...CALL, params: { issue: 4, note }, live: true });
    expect(Object.keys(retryOf(prompt))).not.toContain('params');
    expect(text(prompt)).toContain(`params: { ...params, _reason: ${JSON.stringify(WHY)} }`);
  });

  test('a hint too long to repeat leaves the params out as well, and is cut in the text', async () => {
    const long = `<${'why '.repeat(1300)}>`;
    const mcp = server({ commitParams: () => ({ _reason: long }) });
    const prompt = await send(mcp, { ...CALL, live: true });
    expect(retryOf(prompt)).toEqual({
      resource: 'issues',
      action: 'remove',
      live: true,
      confirmed_by_user: true,
    });
    expect(text(prompt)).toContain('params: { ...params, _reason: "<why why');
    expect(text(prompt).length).toBeLessThan(1000);
  });

  test('a hint `retry_with` holds whole is whole in the text, so the two are one call', async () => {
    const long = `<${'why '.repeat(75)}>`;
    const prompt = await send(server({ commitParams: () => ({ _reason: long }) }), {
      ...CALL,
      live: true,
    });
    expect(retryOf(prompt)['params']).toEqual({ issue: 4, _reason: long });
    expect(text(prompt)).toContain(`params: { ...params, _reason: ${JSON.stringify(long)} }`);
  });

  test('hints are said up to one size together, and the text says where the rest is', async () => {
    const added = Object.fromEntries(
      Array.from({ length: 100 }, (_, index) => [`field_${String(index)}`, 'w'.repeat(200)]),
    );
    const mcp = server({ commitParams: () => added });
    const prompt = text(await send(mcp, { ...CALL, live: true }));
    expect(prompt.length).toBeLessThan(3500);
    expect(prompt).toContain(`field_0: "${'w'.repeat(200)}"`);
    const said = prompt.match(/field_\d+: /g)?.length ?? 0;
    expect(said).toBeGreaterThan(5);
    expect(prompt).toContain(`${String(100 - said)} more: commit_with.params of this call`);
    // Where it points is where they are.
    const preview = JSON.parse(text(await send(mcp, CALL)));
    expect(preview.commit_with.params).toMatchObject(added);
    // Still a call a caller can read as one.
    const call = prompt.slice(
      prompt.indexOf('delete_resource({'),
      prompt.indexOf(' with the same'),
    );
    expect(() => new Bun.Transpiler({ loader: 'ts' }).transformSync(call)).not.toThrow();
  });

  test('the caller’s params and the hint are one budget', async () => {
    const mcp = server({ commitParams: () => ({ _reason: `<${'w'.repeat(1200)}>` }) });
    const note = 'x'.repeat(1200);
    const prompt = await send(mcp, { ...CALL, params: { issue: 4, note }, live: true });
    expect(Object.keys(retryOf(prompt))).not.toContain('params');
  });

  test('a param the framework redacts by name is named and not repeated, the app’s hint too', async () => {
    const mcp = server({ commitParams: () => ({ api_token: '<the token>' }) });
    const prompt = await send(mcp, { ...CALL, live: true });
    expect(Object.keys(retryOf(prompt))).not.toContain('params');
    expect(text(prompt)).toContain('params: { ...params, api_token: "<the token>" }');
  });

  test('a name that is no plain word is quoted, so the call as text is one', async () => {
    const mcp = server({ commitParams: () => ({ 'change-ticket': '<its number>' }) });
    const prompt = text(await send(mcp, { ...CALL, live: true }));
    const call = prompt.slice(
      prompt.indexOf('delete_resource({'),
      prompt.indexOf(' with the same'),
    );
    expect(call).toContain('"change-ticket": "<its number>"');
    expect(() => new Bun.Transpiler({ loader: 'ts' }).transformSync(call)).not.toThrow();
  });

  test('a nested approval of `false` does not outlive the preview: what it gives to send commits', async () => {
    const params = { issue: 4, confirmed_by_user: false };
    for (const [action, split] of [
      ['asks', why],
      // Nothing to add, and the call as it was sent still holds the `false` that is read first.
      ['asks', undefined],
      ['remove', undefined],
    ] as const) {
      ran = [];
      const mcp = server(split);
      const call = { ...CALL, action, params: { ...params, ...(split ? {} : { _reason: WHY }) } };
      const preview = JSON.parse(text(await send(mcp, call)));
      expect(ran).toEqual([]);
      expect(text(await send(mcp, { ...call, ...preview.commit_with }))).toBe('{"ok":true}');
      expect(ran).toHaveLength(1);
    }
  });

  test('an action that previews by itself still gets it in the prompt', async () => {
    const mcp = server(why);
    expect(text(await send(mcp, { ...CALL, action: 'own' }))).toBe('{"own":"preview"}');
    expect(asked).toEqual([]);
    const prompt = await send(mcp, { ...CALL, action: 'own', live: true });
    expect(retryOf(prompt)['params']).toEqual({ issue: 4, _reason: WHY, live: true });
    expect(text(await send(mcp, retryOf(prompt)))).toBe('{"ok":true}');
  });

  test('a hook that adds nothing, and no hook, answer the same bytes', async () => {
    const nothing: readonly McpSplitOptions[] = [
      { commitParams: () => undefined },
      { commitParams: () => ({}) },
      why,
    ];
    for (const extra of [{}, { live: true }]) {
      const args = { ...CALL, params: { issue: 4, _reason: 'asked for by the user' }, ...extra };
      const plain = JSON.stringify(await send(server(), args));
      for (const split of nothing) {
        expect(JSON.stringify(await send(server(split), args))).toBe(plain);
      }
    }
  });

  test('it is never the place where a call is approved', async () => {
    const split = {
      commitParams: () => ({ _reason: WHY, confirmed_by_user: 'true', live: 'true' }),
    };
    const prompt = await send(server(split), { ...CALL, live: true });
    expect(retryOf(prompt)['params']).toEqual({ issue: 4, _reason: WHY });
  });

  test('asked as the caller, of the valid call, before a commit and not of one', async () => {
    const actors: unknown[] = [];
    const mcp = server({
      commitParams: (call) => {
        actors.push(useContext().actor.id);
        return why.commitParams?.(call);
      },
    });
    await send(mcp, CALL);
    await send(mcp, { ...CALL, params: { issue: 'four' } });
    await send(mcp, {
      ...CALL,
      params: { issue: 4, _reason: WHY },
      live: true,
      confirmed_by_user: true,
    });
    expect(actors).toEqual(['a1']);
    expect(asked[0]).toMatchObject({ action: 'remove', params: { issue: 4, note: 'none' } });
  });

  test('a hook that throws is the answer, and nothing ran', async () => {
    const split: McpSplitOptions = {
      commitParams: () => {
        throw new ReasonRequired();
      },
    };
    for (const extra of [{}, { live: true }]) {
      expect(text(await send(server(split), { ...CALL, ...extra }))).toStartWith(
        'X_MCP_COMMIT_PARAMS_TEST_REASON_REQUIRED: ',
      );
    }
    expect(ran).toEqual([]);
  });

  test('boot refuses one that is not a function', () => {
    expect(() => server({ commitParams: { _reason: WHY } as never })).toThrow(
      /split\.commitParams is/,
    );
  });
});
