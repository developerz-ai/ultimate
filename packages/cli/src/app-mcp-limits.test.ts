// The app's `/mcp` in the real pipeline, and whose allowance a call spends. People behind one office
// address, or one hosted client, call from one network: each is held to their own limits and not to each
// other's. What nobody signed is still held by where it came from.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { rm } from 'node:fs/promises'; // why: Bun has no recursive remove, only a per-file delete.
// why: Bun exposes no tmpdir(); a fixture lives outside the checkout, where a parallel worker
// globbing the tree cannot meet it half-deleted.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive; the fixture and the mcp source are joined to paths.
import { join } from 'node:path';
import { defineHttpConfig, httpPipeline, httpRouter, type Pipeline } from '@ultimat3/http';
import { clearPermissions } from '@ultimat3/policy';
import { appMcpMount } from './app-mcp';

const ROOT = join(tmpdir(), `x-app-mcp-limits-${process.pid}`);
const source = (path: string): string => join(import.meta.dir, '../..', path);

beforeAll(async () => {
  clearPermissions();
  await Bun.write(
    join(ROOT, 'app.config.ts'),
    `export const config = { name: 'demo', ai: { mcp: { expose: true } } };\n`,
  );
  // `p-<name>` is that person's token, and every other one is nobody's.
  await Bun.write(
    join(ROOT, 'apps/web/mcp.ts'),
    `import { agentActor } from '${source('core/src/index.ts')}';
import { defineAppMcp, t } from '${source('mcp/src/index.ts')}';
export const mcp = defineAppMcp({
  name: 'limits',
  tools: {
    ping: {
      description: 'ping, read-only.',
      input: t.object({}),
      policy: 'x:read',
      destructive: false,
      handle: () => ({ ok: true }),
    },
  },
  rateLimits: { read: 5, write: 5, unauthenticated: 3 },
  resolveToken: (token) =>
    token.startsWith('p-')
      ? { actor: agentActor({ id: token, orgId: 'o1', roles: [] }), scopes: new Set() }
      : null,
});
`,
  );
});
afterAll(async () => {
  await rm(ROOT, { recursive: true, force: true });
});

const OFFICE = '203.0.113.9';

/** The app's endpoint as a web role serves it, its stores empty. `default` is what ships: 120, then 2 a second. */
async function served(): Promise<(token: string, ip: string | null) => Promise<Response>> {
  const { routes } = await appMcpMount(ROOT);
  const pipeline: Pipeline = httpPipeline({
    table: httpRouter([...routes]),
    config: defineHttpConfig({ dev: false, buildId: null, rateLimit: { scope: 'process' } }),
  });
  return (token, ip) =>
    pipeline.handle(
      new Request('https://app.test/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }),
      { role: 'web', ip },
    );
}

describe('unit · the app’s /mcp, and whose allowance a call spends', () => {
  test('people behind one address do not refuse each other, and each is held to their own limit', async () => {
    const call = await served();
    const answers = new Map<number, number>();
    for (let person = 0; person < 150; person += 1) {
      const { status } = await call(`p-${String(person)}`, OFFICE);
      answers.set(status, (answers.get(status) ?? 0) + 1);
    }
    expect([...answers]).toEqual([[200, 150]]);
    const mine: number[] = [];
    for (let asked = 0; asked < 6; asked += 1) mine.push((await call('p-busy', OFFICE)).status);
    expect(mine).toEqual([200, 200, 200, 200, 200, 429]);
    expect((await call('p-quiet', OFFICE)).status).toBe(200);
  });

  // `null`: the socket was closed before it was asked for its address, which whoever floods can do each time.
  test.each([
    ['an address', '198.51.100.7'],
    ['no address anybody can read', null],
  ] as const)('a flood of wrong tokens from %s is held', async (_where, ip) => {
    const call = await served();
    const answers: number[] = [];
    for (let guess = 0; guess < 5; guess += 1) {
      answers.push((await call(`guess-${String(guess)}`, ip)).status);
    }
    expect(answers).toEqual([401, 401, 401, 429, 429]);
  });
});
