// `realtime.maxSubscriptionsPerActor` reaches the live-query registry the `sync` role builds — a
// key that is validated and defaulted but never handed to the registry would be a knob with no
// wire, the defect `bun run scripts/config-readers.ts` exists to catch.

import { describe, expect, spyOn, test } from 'bun:test';
import { defineConfig, isUltimateError, userActor } from '@ultimat3/core';
import { allow } from '@ultimat3/policy';
import { channel, registeredChannels, restoreChannels } from '@ultimat3/realtime';
import type { LiveQueryDefinition } from '@ultimat3/realtime/server';
import {
  ChannelHub,
  DEFAULT_MAX_PER_ACTOR,
  formatLsn,
  InProcessTransport,
  SyncSocket,
  type WsLike,
} from '@ultimat3/realtime/server';
import type { StartRolesOptions } from './role-start';
import { channelHubCaps, prepareSync, registerLiveQueries, syncNodeCaps } from './role-sync';
import { REALTIME_DEFAULTS } from './runtime-realtime';

const ws: WsLike = {
  send: (data) => data.length,
  close() {},
  subscribe() {},
  unsubscribe() {},
  getBufferedAmount: () => 0,
};

const feed: LiveQueryDefinition = {
  name: 'capFeed',
  entities: ['posts'],
  async snapshot() {
    return { rows: [], lsn: formatLsn(1) };
  },
  visible: () => true,
  matcher: () => ({ entities: ['posts'], match: () => ({ patches: [], refill: false }) }),
};

let n = 0;
const socket = (): SyncSocket => {
  n += 1;
  return new SyncSocket({
    ws,
    id: `cap-${String(n)}`,
    clientBuildId: 'b',
    serverBuildId: 'b',
    actor: userActor({ id: 'mallory', orgId: 'o1' }),
  });
};

const optionsWith = (maxSubscriptionsPerActor: number | undefined): StartRolesOptions =>
  ({
    buildId: 'b',
    runtime: { realtime: { ...REALTIME_DEFAULTS, maxSubscriptionsPerActor } },
  }) as unknown as StartRolesOptions;

const codeOf = (attempt: Promise<unknown>): Promise<string> =>
  attempt.then(
    () => 'ok',
    (error: unknown) => (error as { readonly code?: string }).code ?? 'uncoded',
  );

describe('unit · the sync role hands realtime.maxSubscriptionsPerActor to its registry', () => {
  test('the configured ceiling is the one the registry enforces', async () => {
    const registry = registerLiveQueries(optionsWith(2)).register(feed);
    const seen: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      seen.push(await codeOf(registry.subscribe({ socket: socket(), name: 'capFeed', input: i })));
    }
    expect(seen).toEqual(['ok', 'ok', 'X_SUBSCRIPTION_LIMIT']);
  });

  test("unset, the registry's own default applies — and core's defaults leave it unset", () => {
    expect(defineConfig({ name: 'app' }).realtime.maxSubscriptionsPerActor).toBeUndefined();
    expect(REALTIME_DEFAULTS.maxSubscriptionsPerActor).toBeUndefined();
    expect(DEFAULT_MAX_PER_ACTOR).toBe(1_000);
  });
});

describe('unit · the sync role hands realtime.maxSocketsPerActor to its node', () => {
  test('syncNodeCaps carries the configured socket ceiling, and nothing when unset', () => {
    expect(syncNodeCaps({ ...REALTIME_DEFAULTS, maxSocketsPerActor: 3 })).toEqual({
      maxSocketsPerActor: 3,
    });
    expect(syncNodeCaps(REALTIME_DEFAULTS)).toEqual({});
    expect(syncNodeCaps(undefined)).toEqual({});
    expect(REALTIME_DEFAULTS.maxSocketsPerActor).toBeUndefined();
  });

  test('a raised socket cap raises the topic cap with it, and never lowers the default', () => {
    expect(channelHubCaps({ ...REALTIME_DEFAULTS, maxSocketsPerActor: 100 })).toEqual({
      maxTopicsPerActor: 6_400,
    });
    expect(channelHubCaps({ ...REALTIME_DEFAULTS, maxSocketsPerActor: 3 })).toEqual({
      maxTopicsPerActor: 2_048,
    });
    expect(channelHubCaps(undefined)).toEqual({});
  });

  // The hub the role builds, filled by one principal: what stops each socket is the cap per socket,
  // whatever `ChannelHub` has it at, and never the cap per actor.
  test('the hub of a role with a raised socket cap lets every one of those sockets fill', async () => {
    const maxSocketsPerActor = 40;
    let hub: ChannelHub | undefined;
    const close = spyOn(ChannelHub.prototype, 'close').mockImplementation(async function (
      this: ChannelHub,
    ) {
      hub = this;
    });
    const declared = registeredChannels();
    const room = channel('cap-room', { params: ['slug'], policy: allow('public') });
    try {
      const prepared = await prepareSync({
        roles: ['sync'],
        port: 0,
        buildId: 'b',
        runtime: {
          transport: new InProcessTransport(),
          presenceTtlMs: 30_000,
          realtime: { ...REALTIME_DEFAULTS, maxSocketsPerActor },
        },
        routes: [],
        env: {},
      } as unknown as StartRolesOptions);
      // The last thing a drained node does is close its hub, which is how it is reached here.
      await prepared.node.drain();
      await prepared.stop();
      const built = hub ?? expect.unreachable('the node closed no hub');
      const stoppedBy = new Set<string>();
      for (let open = 0; open < maxSocketsPerActor; open += 1) {
        const on = socket();
        for (let at = 0; ; at += 1) {
          const target = {
            kind: 'channel',
            channel: room.name,
            params: { slug: `${open}-${at}` },
          } as const;
          const refused = await built.subscribeChannel(on, target).then(
            () => undefined,
            (error: unknown) => error,
          );
          if (refused === undefined) continue;
          if (!isUltimateError(refused)) throw refused;
          stoppedBy.add(/maxTopics\w+/.exec(refused.fix)?.[0] ?? refused.code);
          break;
        }
      }
      expect([...stoppedBy]).toEqual(['maxTopicsPerSocket']);
    } finally {
      close.mockRestore();
      restoreChannels(declared);
    }
  });
});
