// `POST /mcp` with everything a request can cost counted: what the store was asked, whose token was looked
// up, how many at once, and what the audit heard. Three failures close an address.

import { type Actor, agentActor, frozenClock, userActor } from '@ultimat3/core';
import { memoryRateLimitStore, type RateLimitStore } from '@ultimat3/http';
import type { McpAuditEvent } from './audit-hook';
import { mcpServer } from './server';
import { type McpRequestOrigin, mcpHttpRoute } from './transport-http';

export const OFFICE = { address: '203.0.113.7' };
export const HOME = { address: '198.51.100.4' };
export const PING = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });

export interface WorldOptions {
  readonly read?: number;
  readonly write?: number;
  readonly path?: string;
  readonly store?: RateLimitStore;
  /** What a look-up waits for, or throws: nothing, as it ships. */
  readonly lookup?: (token: string) => Promise<void>;
}

/** Who may come in is `live`: taken out of it, a token is revoked. */
export function world(options: WorldOptions = {}) {
  const live = new Map<string, Actor>([
    ['ana', agentActor({ id: 'ana' })],
    ['ben', agentActor({ id: 'ben' })],
    ['a-person', userActor({ id: 'cleo' })],
    ['cleos-agent', agentActor({ id: 'cleo' })],
  ]);
  const clock = frozenClock(1_700_000_000_000);
  /** The tokens looked up, in order, and where their callers were said to be. */
  const asked: string[] = [];
  const from: (string | null)[] = [];
  /** The store's keys, in order: of a look, and of a charge. */
  const looked: string[] = [];
  const charged: string[] = [];
  const heard: McpAuditEvent[] = [];
  const atOnce = { now: 0, most: 0 };
  const backing = options.store ?? memoryRateLimitStore();
  const store: RateLimitStore = {
    ...backing,
    peek: (key, ...rest) => {
      looked.push(key);
      return backing.peek(key, ...rest);
    },
    take: (key, ...rest) => {
      charged.push(key);
      return backing.take(key, ...rest);
    },
  };
  const route = mcpHttpRoute({
    server: mcpServer({ onAudit: (event) => void heard.push(event) }),
    clock,
    rateLimitStore: store,
    rateLimits: { read: options.read ?? 120, write: options.write ?? 20, unauthenticated: 3 },
    bodyLimitBytes: 256,
    ...(options.path === undefined ? {} : { path: options.path }),
    resolveToken: async (token, facts) => {
      asked.push(token);
      from.push(facts.address);
      atOnce.now += 1;
      atOnce.most = Math.max(atOnce.most, atOnce.now);
      try {
        await options.lookup?.(token);
      } finally {
        atOnce.now -= 1;
      }
      const actor = live.get(token);
      return actor === undefined ? null : { actor, scopes: new Set<string>() };
    },
  });
  const send = (
    token: string | null,
    seen: McpRequestOrigin = OFFICE,
    body: BodyInit = PING,
    headers: Record<string, string> = {},
  ): Promise<Response> =>
    route.handle(
      new Request('http://local/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(token === null ? {} : { authorization: `Bearer ${token}` }),
          ...headers,
        },
        body,
      }),
      seen,
    );
  const status = async (...sent: Parameters<typeof send>) => (await send(...sent)).status;
  return { live, clock, asked, from, looked, charged, heard, atOnce, send, status };
}

/** How many of each. */
export const tally = (answers: readonly number[]): Record<number, number> => {
  const counts = new Map<number, number>();
  for (const answer of answers) counts.set(answer, (counts.get(answer) ?? 0) + 1);
  return Object.fromEntries(counts);
};
