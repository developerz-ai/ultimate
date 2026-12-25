// A state that names an `until` (#1883), photographed through a driver that answers the expression in
// turn: it is asked at every look, and its answer goes into the page's own count of quiet frames.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// why: Bun has no mkdtemp and no recursive remove.
import { mkdtempSync, rmSync } from 'node:fs';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { join } from 'node:path';
import { CdpCallFailedError } from '@ultimat3/scraping/cdp';
import { defineIslandStates, islandShotTargets } from '@ultimat3/testing';
import { fakeShotDriver } from './browser-launcher-fake-fixture';
import type { ShotSession } from './browser-launcher-port';
import { ISLAND_HARNESS_PATH } from './island-harness';
import { readinessProbe, untilExpression } from './island-harness-script';
import { runIslandShot } from './island-shot';
import type { IslandReadiness } from './island-verdict';

const SERVER_URL = 'http://localhost:4321';

const READY: IslandReadiness = {
  harness: true,
  ready: true,
  unstubbed: [],
  sockets: [],
  attached: true,
  mounted: true,
  failed: null,
  filled: true,
  box: { x: 8, y: 8, width: 420, height: 260 },
  scroll: { x: 0, y: 0 },
  overflow: { x: false, y: false },
  page: { width: 1280, height: 2000 },
};

let dir = '';

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'ultimate-island-until-'));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('unit · a state that names an `until` is photographed once it answers true', () => {
  const until = "document.querySelector('p')?.textContent === 'Three results'";
  const late = defineIslandStates({
    island: 'apps/web/app/settings/settings.island.tsx',
    states: [{ id: 'results', title: 'after the timer', props: {}, until, themes: ['light'] }],
  });
  /** A page that answers `until` with each of `answers` in turn, and the last one from then on. */
  const shoot = async (answers: readonly (() => unknown)[], out: string) => {
    const base = fakeShotDriver(
      islandShotTargets(late).map(({ query }) => ({
        url: `${SERVER_URL}${ISLAND_HARNESS_PATH}${query}`,
        html: '<div data-x-island="settings"></div>',
      })),
    );
    const looks: boolean[] = [];
    const evaluate = async (expression: string): Promise<unknown> => {
      if (expression === untilExpression(until)) {
        return answers[Math.min(looks.length, answers.length - 1)]?.();
      }
      // Ready throughout, as a page of an older `x dev` is: only `until` can hold the shutter.
      looks.push(expression === readinessProbe('[data-x-island]', true));
      return READY;
    };
    const run = runIslandShot({
      manifest: late,
      outDir: join(dir, out),
      driver: () =>
        Promise.resolve({
          name: base.name,
          open: async (init): Promise<ShotSession> => {
            const session = await base.open(init);
            return { ...session, page: { ...session.page, evaluate } };
          },
        }),
      boot: () =>
        Promise.resolve({ url: SERVER_URL, origin: 'reused', stop: () => Promise.resolve() }),
      settleMs: 300,
      timeoutMs: 1_000,
      minBytes: 0,
    });
    const refusal = await run.then(
      () => undefined,
      (error: unknown) => error as { cause: string; fix: string },
    );
    return { looks, refusal };
  };

  test('false holds the shutter, and the page is told each answer', async () => {
    const { looks, refusal } = await shoot([() => false, () => false, () => true], 'until-late');
    expect(refusal).toBeUndefined();
    expect(looks).toEqual([false, false, true]);
  });

  test('one that never answers true waits out the window and is refused', async () => {
    const { looks, refusal } = await shoot([() => false], 'until-never');
    expect(looks.length).toBeGreaterThan(2);
    expect(refusal?.cause).toContain('answered false');
  });

  test('an answer that is not a boolean is not true, and is named', async () => {
    const { refusal } = await shoot([() => '[object HTMLElement]'], 'until-element');
    expect(refusal?.cause).toContain('answered "[object HTMLElement]", and only true counts');
    expect(refusal?.fix).toContain('set until of state "results"');
  });

  test('what the browser says of one that does not parse is in the refusal', async () => {
    const detail = "SyntaxError: Unexpected token ')'";
    const refuse = () => {
      throw new CdpCallFailedError({ method: 'Runtime.evaluate', detail });
    };
    const { refusal } = await shoot([refuse], 'until-syntax');
    expect(refusal?.cause).toContain(detail);
    expect(refusal?.fix).not.toContain('--settle');
  });
});
