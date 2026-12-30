/**
 * contract — the run console as an agent sees it. Nothing here is written by hand: each tool is
 * an action or a query that declared `mcp: { expose: true }`, projected with its own policy. Drop
 * one `expose` and this file is what notices.
 */

import { postlyMcp } from '@postly/mcp';
import { memoryIdempotencyStore } from '@ultimat3/action';
import { agentActor } from '@ultimat3/core';
import { memoryJobDriver } from '@ultimat3/jobs';
import { expect, stub, swapAdapter, test } from '@ultimat3/testing';
import { cancelRun } from './actions/cancel-run';
import { connectSite } from './actions/connect-site';
import { startRun } from './actions/start-run';

const ORG = '00000000-0000-4000-8000-0000000000a1';

/** An agent acting for a member: the same id, org and role a signed-in author carries. */
const agent = (orgId: string, role = 'author') => ({
  actor: agentActor({ id: 'agent-1', orgId, roles: [role] }),
  scopes: new Set<string>(),
});

const toolCall = (name: string, args: Record<string, unknown>, id = 1) => ({
  jsonrpc: '2.0' as const,
  id,
  method: 'tools/call',
  params: { name, arguments: args },
});

interface ToolCallResponse {
  readonly result?: {
    readonly content?: readonly { readonly text?: string }[];
    readonly isError?: boolean;
  };
}

test('the tool list names the three run actions and the live query, verbatim', () => {
  const names = postlyMcp()
    .server.list(agent(ORG))
    .map((tool) => tool.name);
  expect(names).toContain('startRun');
  expect(names).toContain('answerPrompt');
  expect(names).toContain('cancelRun');
  expect(names).toContain('liveRunEvents');
});

test('the two commands that carry a secret are not tools', () => {
  const names = postlyMcp()
    .server.list(agent(ORG))
    .map((tool) => tool.name);
  expect(names).not.toContain('connectSite');
  expect(names).not.toContain('issueRunKey');
});

test('cancelRun advertises an optional, bounded retry key', () => {
  const tool = postlyMcp()
    .server.list(agent(ORG))
    .find(({ name }) => name === 'cancelRun');
  expect(tool?.inputSchema.properties?.['idempotencyKey']).toMatchObject({
    type: 'string',
    minLength: 1,
    maxLength: 255,
  });
  expect(tool?.inputSchema.required).toEqual(['orgId', 'runId']);
});

test('cancelRun replays the original MCP result only for an authorized caller', async () => {
  await swapAdapter('idempotencyStore', memoryIdempotencyStore());
  await swapAdapter('jobs', memoryJobDriver());
  const caller = agent(ORG);
  const connection = await connectSite.as(caller.actor, {
    orgId: ORG,
    label: 'Ledger',
    credential: 'x',
  });
  const { runId } = await startRun.as(caller.actor, { orgId: ORG, connectionId: connection.id });
  const handler = (await stub(cancelRun)).returns({ runId });
  const args = { orgId: ORG, runId, idempotencyKey: 'retry-cancel' };
  const { server } = postlyMcp();
  const first = (await server.handle(toolCall('cancelRun', args, 1), caller)) as ToolCallResponse;
  const replay = (await server.handle(toolCall('cancelRun', args, 2), caller)) as ToolCallResponse;
  expect(first.result?.isError).not.toBe(true);
  expect(JSON.parse(first.result?.content?.[0]?.text ?? 'null')).toEqual({ runId });
  expect(replay.result).toEqual(first.result);
  const foreign = (await server.handle(
    toolCall('cancelRun', args, 3),
    agent('00000000-0000-4000-8000-0000000000a9'),
  )) as ToolCallResponse;
  expect(foreign.result?.isError).toBe(true);
  expect(foreign.result?.content?.[0]?.text ?? '').toContain('X_FORBIDDEN');
  expect(handler.calls).toHaveLength(1);
});

test('an agent outside the org is denied startRun over MCP, by the action’s own policy', async () => {
  const args = { orgId: ORG, connectionId: '00000000-0000-4000-8000-0000000000d1' };
  const elsewhere = agent('00000000-0000-4000-8000-0000000000a9');
  const response = (await postlyMcp().server.handle(
    toolCall('startRun', args),
    elsewhere,
  )) as ToolCallResponse;
  expect(response.result?.isError).toBe(true);
  expect(response.result?.content?.[0]?.text ?? '').toContain('X_FORBIDDEN');
});
