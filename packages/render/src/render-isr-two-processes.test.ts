// Two processes over one disk, where neither hears of the other's writes but through the store: a page of
// before a write that lands after its bust, whose writer cannot say what became of it, or says so late.

import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import { isolateGraph, resetGraph } from '@ultimat3/cache';
import type { LogSink } from '@ultimat3/core';
import { installLogSink } from '@ultimat3/core';
import { clearRoutes, describePages } from './registry';
import { isrController } from './render-isr';
import { memoryDisk } from './render-isr-disk-fixture';
import { isrKeyIn } from './render-isr-fixture';
import { AGAIN_MS, post, routesOf, STORE_MS, turns } from './render-isr-rules-fixture';
import { storageIsrStore } from './render-isr-store-storage';
import type { IsrFence } from './render-isr-types';

const KEY = isrKeyIn('/blog/a');
const restoreGraph = isolateGraph();
let lines: string[];
let releaseSink: () => void;
let rows: string;
beforeEach(() => {
  jest.useFakeTimers();
  resetGraph();
  routesOf({ tags: [post] });
  lines = [];
  const sink: LogSink = (line) => void lines.push(line);
  releaseSink = installLogSink(sink);
  rows = 'v1';
});
afterEach(() => {
  releaseSink();
  jest.useRealTimers();
});
afterAll(() => {
  clearRoutes();
  restoreGraph();
});

/** What a process remembers of the busts IT heard. */
function fenceOfItsOwn(): IsrFence {
  let busts = 0;
  return {
    sample: () => {
      const at = busts;
      return { isValid: () => at === busts, cover: () => undefined };
    },
    mark: () => {
      busts += 1;
    },
  };
}
function processOver({ disk }: ReturnType<typeof memoryDisk>, sweepEvery = 32) {
  const isr = isrController({
    store: storageIsrStore({ disk, sweepEvery }),
    buildId: 'one',
    routes: describePages,
    isrDependents: () => [],
    fence: fenceOfItsOwn(),
  });
  const visit = async () => {
    const served = await isr.serve(KEY, async () => rows);
    return `${served.state} ${served.entry.html}`;
  };
  return { isr, visit };
}
const pass = async (ms: number): Promise<void> => {
  for (let left = ms; left > 0; left -= 500) {
    await turns();
    jest.advanceTimersByTime(500);
    await turns();
  }
};

/** B renders `v1` and is held at its put; then `bust`, or nothing; then the put lands. */
async function lateWrite(world: ReturnType<typeof memoryDisk>, how: { bust: boolean }) {
  const [a, b] = [processOver(world), processOver(world)];
  const gate = Promise.withResolvers<void>();
  let atPut = false;
  world.hooks.beforePut = async (key) => {
    if (!key.includes('page/') || atPut) return;
    atPut = true;
    await gate.promise;
  };
  const slow = b.visit();
  await turns();
  expect(atPut).toBe(true);
  if (how.bust) {
    rows = 'v2';
    await a.isr.revalidateByTags([post]);
  }
  return { a, b, land: gate.resolve, slow };
}
/** The next call of this kind is refused, once. */
const refuseOnce = ({ hooks }: ReturnType<typeof memoryDisk>, kind: string, under: string) => {
  hooks.before = async (call, key) => {
    if (call !== kind || !key.includes(under)) return;
    hooks.before = undefined;
    await Promise.reject(new TypeError('ECONNRESET'));
  };
};

describe('a page of before a write, put after its bust, and then the store fails its writer', () => {
  test.each([
    ['the check of its fence', 'get', 'fence/'],
    ['the delete that takes it back', 'delete', 'page/'],
  ])('%s refused once: it is taken down soon after, for every process', async (_w, call, under) => {
    const world = memoryDisk();
    const { a, land, slow } = await lateWrite(world, { bust: true });
    refuseOnce(world, call, under);
    land();
    expect(await slow).toBe('miss v1');
    await pass(AGAIN_MS + STORE_MS);
    expect(await a.visit()).toBe('stale v1');
    await pass(500);
    expect(await a.visit()).toBe('hit v2');
  });

  test('and left alone when no bust came: it is as new as any', async () => {
    const world = memoryDisk();
    const { a, b, land, slow } = await lateWrite(world, { bust: false });
    refuseOnce(world, 'get', 'fence/');
    land();
    expect(await slow).toBe('miss v1');
    await pass(AGAIN_MS + STORE_MS);
    expect([await a.visit(), await b.visit()]).toEqual(['hit v1', 'hit v1']);
  });
});

describe('the sweep of a store over its bounds', () => {
  test('comes after the check: a page put after its bust is not fresh for as long as it takes', async () => {
    const world = memoryDisk();
    const { a, land, slow } = await lateWrite(world, { bust: true });
    const sweeping = Promise.withResolvers<void>();
    world.hooks.before = async (call) => (call === 'list' ? await sweeping.promise : undefined);
    land();
    await turns();
    const seen = a.visit();
    await turns();
    sweeping.resolve();
    expect(await seen).toBe('miss v2');
    await slow;
  });

  test('that is refused costs no page its place, and is logged', async () => {
    const world = memoryDisk();
    refuseOnce(world, 'list', '');
    const only = processOver(world);
    expect([await only.visit(), await only.visit()]).toEqual(['miss v1', 'hit v1']);
    expect(lines.join('\n')).toContain('isr.store.sweep_failed');
  });
});
