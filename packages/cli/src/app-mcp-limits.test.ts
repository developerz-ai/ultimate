// The app's `/mcp` in the real pipeline, and whose allowance a call spends. People behind one office
// address, or one hosted client, call from one network: each is held to their own limits and not to each
// other's. What nobody signed is still held by where it came from. Counted where the boot says, so the
// replicas of an app hold a caller together.

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { rm } from 'node:fs/promises'; // why: Bun has no recursive remove, only a per-file delete.
// why: Bun exposes no tmpdir(); a fixture lives outside the checkout, where a parallel worker
// globbing the tree cannot meet it half-deleted.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive; the fixture and the mcp source are joined to paths.
import { join } from 'node:path';
import {
  defineHttpConfig,
  httpPipeline,
  httpRouter,
  memoryRateLimitStore,
  type Pipeline,
  type RateLimitStore,
} from '@ultimat3/http';
import { installRateLimitStore } from '@ultimat3/http/adapter';
import { clearPermissions } from '@ultimat3/policy';
import { appMcpMount } from './app-mcp';

const ROOT = join(tmpdir(), `x-app-mcp-limits-${process.pid}`);
const source = (path: string): string => join(import.meta.dir, '../..', path);

/** `p-<name>` is that person's token, and every other one is nobody's. It answers with where they were. */
const MCP = `import { agentActor } from '${source('core/src/index.ts')}';
import { defineAppMcp, t } from '${source('mcp/src/index.ts')}';
export const places = [];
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
  resolveToken: (token, { address }) => {
    places.push(address);
    return token.startsWith('p-')
      ? { actor: agentActor({ id: token, orgId: 'o1', roles: [] }), scopes: new Set() }
      : null;
  },
});
`;

const OFFICE = '203.0.113.9';
const releases: (() => void)[] = [];

beforeAll(clearPermissions);
afterEach(() => {
  for (const release of releases.splice(0)) release();
});
afterAll(async () => {
  await rm(ROOT, { recursive: true, force: true });
});

/** The boot's install: where every limit of the app is counted. */
function install(store: RateLimitStore = memoryRateLimitStore()): void {
  releases.push(installRateLimitStore(store));
}

interface Served {
  readonly call: (token: string, ip: string | null) => Promise<Response>;
  /** What `resolveToken` was told of each caller's address. */
  readonly places: readonly (string | null)[];
}

/**
 * One replica of the app's endpoint, as a web role serves it. In a directory of its own: an endpoint knows
 * the tokens it has seen, and a module is imported once in a process. `default` is what ships: 120, then 2
 * a second.
 */
async function replica(): Promise<Served> {
  const root = join(ROOT, Bun.randomUUIDv7());
  const config = `export const config = { name: 'demo', ai: { mcp: { expose: true } } };\n`;
  await Bun.write(join(root, 'app.config.ts'), config);
  await Bun.write(join(root, 'apps/web/mcp.ts'), MCP);
  const { routes } = await appMcpMount(root);
  const { places } = (await import(join(root, 'apps/web/mcp.ts'))) as Pick<Served, 'places'>;
  const pipeline: Pipeline = httpPipeline({
    table: httpRouter([...routes]),
    config: defineHttpConfig({ dev: false, buildId: null, rateLimit: { scope: 'process' } }),
  });
  const call: Served['call'] = (token, ip) =>
    pipeline.handle(
      new Request('https://app.test/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }),
      { role: 'web', ip },
    );
  return { call, places };
}

const limitOf = ({ status, headers }: Response) => [
  status,
  headers.get('ratelimit-limit'),
  headers.get('ratelimit-remaining'),
];

describe('unit · the app’s /mcp, and whose allowance a call spends', () => {
  test('people behind one address do not refuse each other, and each is held to their own limit', async () => {
    install();
    const { call } = await replica();
    // All at once, as an office where the day begins: nobody's token has been seen yet.
    const people = Array.from({ length: 150 }, (_, n) => call(`p-${String(n)}`, OFFICE));
    expect(new Set((await Promise.all(people)).map(({ status }) => status))).toEqual(
      new Set([200]),
    );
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
    install();
    const { call, places } = await replica();
    const answers: number[] = [];
    for (let guess = 0; guess < 5; guess += 1) {
      answers.push((await call(`guess-${String(guess)}`, ip)).status);
    }
    expect(answers).toEqual([401, 401, 401, 429, 429]);
    // What is counted as one address is still told as it is.
    expect(places).toEqual([ip, ip, ip]);
  });

  test('a caller reads through the pipeline what is left of the limit it was held to', async () => {
    install();
    const { call } = await replica();
    expect(limitOf(await call('p-ana', OFFICE))).toEqual([200, '5', '4']);
    expect(limitOf(await call('p-ana', OFFICE))).toEqual([200, '5', '3']);
    expect(limitOf(await call('guess', OFFICE))).toEqual([401, '3', '2']);
    await call('guess', OFFICE);
    await call('guess', OFFICE);
    const refused = await call('guess', OFFICE);
    expect([...limitOf(refused), refused.headers.get('retry-after')]).toEqual([
      429,
      '3',
      '0',
      '20',
    ]);
  });

  test('two replicas hold a caller, and an address, to one limit: the boot’s store counts', async () => {
    install();
    const replicas = [await replica(), await replica()];
    const around = async (token: (n: number) => string, count: number): Promise<number[]> => {
      const answers: number[] = [];
      for (let n = 0; n < count; n += 1) {
        const at = replicas[n % 2];
        if (at !== undefined) answers.push((await at.call(token(n), OFFICE)).status);
      }
      return answers;
    };
    expect(await around(() => 'p-ana', 6)).toEqual([200, 200, 200, 200, 200, 429]);
    expect(await around((n) => `guess-${String(n)}`, 4)).toEqual([401, 401, 401, 429]);
  });
});
