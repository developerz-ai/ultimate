// Whose allowance a built file spends, now that nobody is asked who they are: the caller's address,
// as `clientAddress` (`@ultimat3/http`'s `forwarded.ts`) reads it. Through the real pipeline, with an
// app's own numbers for the bucket: three files, and no refill while the clock stands.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import { installClock } from '@ultimat3/core/adapter';
import {
  defineHttpConfig,
  httpPipeline,
  httpRouter,
  type Route,
  textResponse,
} from '@ultimat3/http';
import { ASSET_RATE_LIMIT_BUCKET, assetRouteMeta } from './asset-route-meta';

let release = (): void => undefined;
beforeEach(() => {
  release = installClock(frozenClock(1_000_000));
});
afterEach(() => release());

const HELD = 3;
const INGRESS = '10.42.0.7';
const ADA = '203.0.113.9';
const BEN = '203.0.113.10';

const script: Route = {
  method: 'GET',
  path: '/islands/palette-1a2b3c4d.js',
  meta: assetRouteMeta({ name: 'assets.island', auth: 'public' }),
  handler: () => textResponse('export {};'),
};

/** Asks for the script `count` times from `socket`, with the header the proxy or the caller wrote. */
function served(hops: number | undefined) {
  const pipeline = httpPipeline({
    table: httpRouter([script]),
    config: defineHttpConfig({
      rateLimit: {
        scope: 'process',
        buckets: { [ASSET_RATE_LIMIT_BUCKET]: { capacity: HELD, refillPerSecond: 1 } },
      },
      ...(hops === undefined ? {} : { trustProxy: true, trustedProxyHops: hops }),
    }),
  });
  return async (socket: string, forwardedFor: string | undefined, count: number) => {
    const statuses: number[] = [];
    for (let i = 0; i < count; i += 1) {
      const headers = forwardedFor === undefined ? {} : { 'x-forwarded-for': forwardedFor };
      const request = new Request(`http://app.test${script.path}`, { headers });
      statuses.push((await pipeline.handle(request, { role: 'web', ip: socket })).status);
    }
    return statuses;
  };
}

const ALL = [200, 200, 200];

describe('unit · the address a built file is counted under', () => {
  test('no proxy declared: the socket, and a header the caller made up buys nothing', async () => {
    const ask = served(undefined);
    expect(await ask(ADA, undefined, HELD)).toEqual(ALL);
    expect(await ask(ADA, '198.51.100.1', 1)).toEqual([429]);
    expect(await ask(ADA, '198.51.100.2', 1)).toEqual([429]);
    expect(await ask(BEN, undefined, 1)).toEqual([200]);
  });

  test('one proxy declared: each visitor behind it has an allowance of their own', async () => {
    const ask = served(1);
    expect(await ask(INGRESS, ADA, HELD + 1)).toEqual([...ALL, 429]);
    expect(await ask(INGRESS, BEN, HELD)).toEqual(ALL);
  });

  test('one proxy declared: what a visitor wrote before the proxy did is not read', async () => {
    const ask = served(1);
    expect(await ask(INGRESS, `198.51.100.1, ${ADA}`, HELD)).toEqual(ALL);
    expect(await ask(INGRESS, `198.51.100.2, ${ADA}`, 1)).toEqual([429]);
  });

  // The cost of leaving it undeclared, pinned so that nobody meets it by surprise: Deployment.md.
  test('a proxy nobody declared: everybody behind it shares one allowance', async () => {
    const ask = served(undefined);
    expect(await ask(INGRESS, ADA, HELD)).toEqual(ALL);
    expect(await ask(INGRESS, BEN, 1)).toEqual([429]);
  });
});
