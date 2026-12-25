// `x shot --island` drives a real browser, so every rule it holds is proved here through an
// INJECTED one: `fakeShotDriver()` plus a stub server, exactly as `cmd-shot.test.ts` does. The rule
// that matters most is the last describe — a run that produces no picture must not exit 0, and
// that is asserted against the expansion computed before any browser existed.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// why: Bun has no mkdtemp, no recursive remove and no synchronous existence check.
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { join } from 'node:path';
import { encodeImage } from '@ultimat3/core';
import { CdpCallFailedError } from '@ultimat3/scraping/cdp';
import type { IslandStatesManifest } from '@ultimat3/testing';
import { defineIslandStates, islandShotTargets } from '@ultimat3/testing';
import { fakeShotDriver } from './browser-launcher-fake-fixture';
import type { ShotDriver, ShotSession } from './browser-launcher-port';
import { readStateFlag, refuseRouteWithIsland } from './cmd-shot-island';
import { ISLAND_HARNESS_PATH } from './island-harness';
import { readinessProbe, untilExpression } from './island-harness-script';
import type { IslandBrowser } from './island-shot';
import { ISLAND_VERDICT, missingShots, photographFault, runIslandShot } from './island-shot';
import type { IslandReadiness } from './island-verdict';
import type { ShotServer } from './shot-server';

const SERVER_URL = 'http://localhost:4321';
const ISLAND = 'apps/web/app/settings/settings.island.tsx';

const manifest: IslandStatesManifest = defineIslandStates({
  island: ISLAND,
  states: [
    { id: 'empty-options', title: 'the options read answered nothing', props: { locales: [] } },
    {
      id: 'save-failed',
      title: 'the save came back 500',
      props: { status: 'failed' },
      themes: ['light'],
    },
  ],
});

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

const PROBE = readinessProbe('[data-x-island]');

/** Every address this manifest expands to, answered with the same clean readiness. */
const cleanDriver = (answer: IslandReadiness = READY): ShotDriver =>
  fakeShotDriver(
    islandShotTargets(manifest).map((target) => ({
      url: `${SERVER_URL}${ISLAND_HARNESS_PATH}${target.query}`,
      html: '<!doctype html><html><body><div data-x-island="settings"></div></body></html>',
      evaluate: { [PROBE]: JSON.stringify(answer) },
    })),
  );

const browserOf =
  (driver: ShotDriver): IslandBrowser =>
  () =>
    Promise.resolve(driver);

const stubServer = (): ShotServer => ({
  url: SERVER_URL,
  origin: 'reused',
  stop: () => Promise.resolve(),
});

let dir = '';

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'ultimate-island-shot-'));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const run = (driver: ShotDriver, out: string, state?: string) =>
  runIslandShot({
    manifest,
    ...(state === undefined ? {} : { state }),
    outDir: join(dir, out),
    driver: browserOf(driver),
    boot: () => Promise.resolve(stubServer()),
    settleMs: 0,
    timeoutMs: 1_000,
    // The fake driver answers an 8-byte PNG signature; the floor is proved in its own case below.
    minBytes: 0,
    now: () => new Date('2026-01-01T00:00:00.000Z'),
  });

describe('unit · every declared state becomes a file', () => {
  test('one picture per state per theme, at the path the vocabulary already named', async () => {
    const artifacts = await run(cleanDriver(), 'clean');

    // Three, not four: `save-failed` declares `themes: ['light']`, so the expansion is the
    // manifest's own answer and never a count this command decided.
    expect(artifacts.verdict.expected.map((target) => target.file)).toEqual([
      'settings/empty-options-light.png',
      'settings/empty-options-dark.png',
      'settings/save-failed-light.png',
    ]);
    for (const target of artifacts.verdict.expected) {
      expect(existsSync(join(dir, 'clean', target.file))).toBe(true);
    }
    expect(artifacts.verdict.ok).toBe(true);
    expect(artifacts.verdict.missing).toEqual([]);
    expect(existsSync(artifacts.verdictFile)).toBe(true);
    expect(artifacts.verdictFile.endsWith(join('settings', ISLAND_VERDICT))).toBe(true);
  });

  /**
   * ISSUE #338, as a test. `x shot --island` produced four pictures and delivered two: the two
   * themes came back byte-identical, same md5, because setting `data-theme` on the document is
   * the OUTCOME of a theme decision and a component that resolves `'system'` itself deletes the
   * attribute on mount. The repair emulates the INPUT — `prefers-color-scheme` — and the offline
   * driver answers different deterministic bytes per scheme so the axis is provable with no
   * Chrome, exactly as `clip` already was.
   *
   * It fails on the code this replaced: without the `page.colorScheme()` call the fake never
   * receives a scheme and both files are the same eight bytes.
   */
  test('the two themes are two pictures, and not one picture written twice', async () => {
    await run(cleanDriver(), 'themed');

    const light = await Bun.file(join(dir, 'themed', 'settings/empty-options-light.png')).bytes();
    const dark = await Bun.file(join(dir, 'themed', 'settings/empty-options-dark.png')).bytes();
    expect(light).not.toEqual(dark);
    // Not merely different — each one has to be ITS OWN theme. A harness that swapped the two
    // would satisfy the inequality above and photograph every state under the wrong label.
    expect(new TextDecoder().decode(light)).toContain('scheme light');
    expect(new TextDecoder().decode(dark)).toContain('scheme dark');
  });

  /**
   * The crop this feature is designed around, and which nothing passed until 2026-08-26: the
   * picture was the whole 720x560 viewport while the component's own box was 688x104, and the
   * verdict's `blind` list said the port could not take a clip — which had stopped being true.
   *
   * SCROLLED on purpose. `getBoundingClientRect()` answers VIEWPORT coordinates and a capture clip
   * is in PAGE coordinates; they agree only at the origin, which is the one case a harness happens
   * to be in. A component below the fold would otherwise crop a band it is not in, with a picture
   * that looks like a picture and nothing to report it.
   */
  test('the clip is the crop target, translated out of viewport coordinates', async () => {
    const scrolled: IslandReadiness = { ...READY, scroll: { x: 12, y: 400 } };
    await run(cleanDriver(scrolled), 'cropped');

    const bytes = await Bun.file(join(dir, 'cropped', 'settings/empty-options-light.png')).bytes();
    // (8 + 12) and (8 + 400) are the box's own origin plus the page's scroll, never the raw rect —
    // then one `ISLAND_CROP_MARGIN_PX` off each side and the same onto each dimension twice.
    expect(new TextDecoder().decode(bytes)).toContain('clip 12,400,436,276');
  });

  test('--state narrows the expansion, so only that state is owed a picture', async () => {
    const artifacts = await run(cleanDriver(), 'one', 'save-failed');

    expect(artifacts.verdict.expected.map((target) => target.state)).toEqual(['save-failed']);
    expect(artifacts.verdict.shots).toHaveLength(1);
  });
});

/**
 * The single most important behaviour in this command, and the reason the expansion is computed
 * before a browser exists: a capture loop that swallowed every failure would otherwise report a
 * clean run with no pictures in it.
 */
describe('unit · a run that produced nothing cannot exit 0', () => {
  test('a driver that refuses every address leaves the run red and names every absent file', async () => {
    // No answers at all: `fakeShotDriver` has no page for any address, so every capture throws.
    const artifacts = await run(fakeShotDriver([]), 'none').catch((error: unknown) => error);

    expect(artifacts).toBeInstanceOf(Error);
    // The verdict is written before the refusal is thrown, so the artifact survives the failure.
    const verdict: unknown = await Bun.file(join(dir, 'none', 'settings', ISLAND_VERDICT)).json();
    expect(verdict).toMatchObject({ ok: false, missing: expect.any(Array) });
  });

  // Row y: a failed capture passed because an OLD picture from an earlier run was still on disk,
  // and the missing-shot gate only asked whether the file existed.
  test('a picture a failed run could not take is missing even when an old one sits there', async () => {
    const stale = join(dir, 'stale', 'settings/empty-options-light.png');
    await Bun.write(stale, 'a picture from yesterday');
    const failed = await run(fakeShotDriver([]), 'stale').catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(Error);
    const verdict = (await Bun.file(join(dir, 'stale', 'settings', ISLAND_VERDICT)).json()) as {
      missing: readonly string[];
    };
    expect(verdict.missing).toContain('settings/empty-options-light.png');
    expect(await Bun.file(stale).exists()).toBe(false);
  });

  test('missingShots reads the expansion, never the loop', async () => {
    const missing = await missingShots(join(dir, 'never-written'), islandShotTargets(manifest));
    expect(missing).toEqual([
      'settings/empty-options-light.png',
      'settings/empty-options-dark.png',
      'settings/save-failed-light.png',
    ]);
  });
});

describe('unit · an unstubbed request fails the run rather than being photographed', () => {
  test('the refusal names the method and path, and no picture is written', async () => {
    const leaked: IslandReadiness = { ...READY, unstubbed: ['GET /api/settings'] };
    const thrown = await run(cleanDriver(leaked), 'leaky').catch((error: unknown) => error);

    expect(thrown).toMatchObject({ code: 'X_SHOT_ISLAND_UNSTUBBED_REQUEST' });
    expect((thrown as { cause: string }).cause).toContain('GET /api/settings');
    // The fix line is the edit, and it carries the request verbatim so it is a paste.
    expect((thrown as { fix: string }).fix).toContain('match: "GET /api/settings"');
    expect(existsSync(join(dir, 'leaky', 'settings/empty-options-light.png'))).toBe(false);
  });
});

describe('unit · the assertions that must hold before a shutter opens', () => {
  const target = islandShotTargets(manifest)[0] as ReturnType<typeof islandShotTargets>[number];

  test('a clean readiness is the only answer that opens one', () => {
    expect(photographFault(target, READY)).toBeUndefined();
  });

  // Each of these photographs a plausible-looking image of the wrong thing, which is worse than
  // no image: a reviewer cannot tell any of them from a component that renders exactly this.
  test('every silence a picture would have hidden is refused by name', () => {
    expect(photographFault(target, null)?.reason).toContain('no readiness probe');
    expect(photographFault(target, { ...READY, harness: false })?.reason).toContain(
      'not the shot harness',
    );
    expect(photographFault(target, { ...READY, attached: false })?.reason).toContain(
      'no [data-x-island]',
    );
    expect(photographFault(target, { ...READY, failed: 'TypeError: x' })?.reason).toContain(
      'REJECTED',
    );
    expect(photographFault(target, { ...READY, mounted: false })?.reason).toContain(
      'did not finish mounting',
    );
    expect(photographFault(target, { ...READY, ready: false })?.reason).toContain(
      'never went quiet',
    );
    expect(
      photographFault(target, { ...READY, box: { x: 0, y: 0, width: 0, height: 12 } })?.reason,
    ).toContain('bounding box');
    expect(photographFault(target, { ...READY, filled: false })?.reason).toContain(
      'rendered nothing',
    );
  });

  test('a state whose `until` stayed false is refused, naming it and the longer wait', () => {
    const waiting = { ...target, until: 'window.done' };
    const fault = photographFault(waiting, { ...READY, ready: false, until: { reached: false } });
    expect(fault?.reason).toContain('"window.done"');
    expect(fault?.reason).toContain('answered false');
    expect(fault?.fix).toContain('--settle 8000');
    expect(photographFault(waiting, { ...READY, until: { reached: true } })).toBeUndefined();
  });

  test('one that threw is told what the browser said, and to edit the states file', () => {
    const until = { reached: false, fault: 'failed: SyntaxError: Unexpected token' };
    const fault = photographFault({ ...target, until: 'p:contains(' }, { ...READY, until });
    expect(fault?.reason).toContain('SyntaxError: Unexpected token');
    expect(fault?.fix).toContain('settings.island.states.ts set until of state');
    expect(fault?.fix).not.toContain('--settle');
  });

  test('every fault names a fix, because a refusal with no repair is a dead end', () => {
    for (const seen of [null, { ...READY, attached: false }, { ...READY, filled: false }]) {
      expect(photographFault(target, seen)?.fix).not.toBe('');
    }
  });
});

// #1883: the state's `until` is asked at every look, and its answer goes into the page's own count.
describe('unit · a state that names an `until` is photographed once it answers true', () => {
  const until = "document.querySelector('p')?.textContent === 'Three results'";
  const late = defineIslandStates({
    island: ISLAND,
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
      driver: browserOf({
        name: base.name,
        open: async (init): Promise<ShotSession> => {
          const session = await base.open(init);
          return { ...session, page: { ...session.page, evaluate } };
        },
      }),
      boot: () => Promise.resolve(stubServer()),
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

describe('unit · the byte floor is a backstop against an answer that is not an image', () => {
  test('a driver that hands back a PNG signature and nothing else is refused', async () => {
    const thrown = await runIslandShot({
      manifest,
      state: 'save-failed',
      outDir: join(dir, 'tiny'),
      driver: browserOf(cleanDriver()),
      boot: () => Promise.resolve(stubServer()),
      settleMs: 0,
      timeoutMs: 1_000,
    }).catch((error: unknown) => error);

    expect(thrown).toMatchObject({ code: 'X_SHOT_ISLAND_UNPHOTOGRAPHABLE' });
    expect((thrown as { cause: string }).cause).toContain('not an image');
  });
});

/**
 * The floor was 512 bytes and refused a real 36 px flat button (372 bytes) as blank. Blankness is
 * now the pixels' question, under the DEFAULT floor: a small picture of something passes, a big
 * picture of nothing is refused with the crop's fix, not the browser's.
 */
describe('unit · a small picture of something is a picture; a picture of one colour is not', () => {
  const answering = (bytes: Uint8Array): ShotDriver => {
    const base = cleanDriver();
    return {
      name: base.name,
      open: async (init): Promise<ShotSession> => {
        const session = await base.open(init);
        return { ...session, page: { ...session.page, screenshot: async () => bytes } };
      },
    };
  };
  const shoot = (bytes: Uint8Array, out: string) =>
    runIslandShot({
      manifest,
      state: 'save-failed',
      outDir: join(dir, out),
      driver: browserOf(answering(bytes)),
      boot: () => Promise.resolve(stubServer()),
      settleMs: 0,
      timeoutMs: 1_000,
    });
  const square = (size: number, paint: (x: number) => number): Uint8Array => {
    const pixels = new Uint8ClampedArray(size * size * 4);
    for (let i = 0; i < size * size; i += 1) {
      const value = paint(i % size);
      pixels.set([value, value, value, 255], i * 4);
    }
    return encodeImage({ width: size, height: size, pixels });
  };

  test('a 52 px crop of a bordered button, under 512 bytes, is written', async () => {
    const bytes = square(52, (x) => (x === 8 || x === 43 ? 120 : 250));
    expect(bytes.byteLength).toBeLessThan(512);
    const artifacts = await shoot(bytes, 'small-real');
    expect(artifacts.verdict.ok).toBe(true);
  });

  test('a crop of one colour is refused, and the fix points at the crop', async () => {
    const thrown = await shoot(
      square(300, () => 250),
      'one-colour',
    ).catch((error: unknown) => error);
    expect(thrown).toMatchObject({ code: 'X_SHOT_ISLAND_UNPHOTOGRAPHABLE' });
    expect((thrown as { cause: string }).cause).toContain('one colour');
    expect((thrown as { fix: string }).fix).toContain('set target to a selector');
  });
});

describe('unit · the two flag rules, refused before anything boots', () => {
  test('--island and a route positional are one command with two subjects', () => {
    expect(() => refuseRouteWithIsland('/dash', 'settings')).toThrow();
    try {
      refuseRouteWithIsland('/dash', 'settings');
    } catch (error) {
      expect(error).toMatchObject({ code: 'X_CLI_BAD_FLAG' });
      expect((error as { fix: string }).fix).toBe('x shot --island settings --json');
    }
  });

  test('--state naming no declared state lists the ones that exist', () => {
    expect(readStateFlag(manifest, 'save-failed')).toBe('save-failed');
    expect(readStateFlag(manifest, undefined)).toBeUndefined();
    try {
      readStateFlag(manifest, 'over-quota');
      expect.unreachable('a state the manifest does not declare must be refused');
    } catch (error) {
      expect(error).toMatchObject({ code: 'X_CLI_BAD_FLAG' });
      expect((error as { cause: string }).cause).toContain('empty-options');
    }
  });
});

/** A session per target, and it is not an optimisation to collapse: see `captureOne`'s header. */
describe('unit · one session per picture, so a console error lands on the right state', () => {
  test('the driver is opened once per address', async () => {
    const base = cleanDriver();
    let opened = 0;
    const counting: ShotDriver = {
      name: base.name,
      open: (init): Promise<ShotSession> => {
        opened += 1;
        return base.open(init);
      },
    };
    await runIslandShot({
      manifest,
      outDir: join(dir, 'sessions'),
      driver: browserOf(counting),
      boot: () => Promise.resolve(stubServer()),
      settleMs: 0,
      timeoutMs: 1_000,
      minBytes: 0,
    });
    expect(opened).toBe(3);
  });
});

/**
 * The byte floor, when it is not a number. `bytes.byteLength < NaN` is false for every picture, so
 * an unchecked floor is not a lower floor — it is no floor at all, and this backstop is the last
 * assertion between a run and "produced nothing and exited 0", which is the one outcome the file's
 * own header says a reader cannot tell from success.
 *
 * Refused before `boot()`, so a typo costs neither an embedded Postgres nor a browser launch —
 * the same rule the expansion above it already follows.
 */
describe('unit · a byte floor that is not a number is not a floor', () => {
  const NOT_A_BOUND = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];

  test('a non-finite minBytes is refused, and nothing is booted', async () => {
    for (const minBytes of NOT_A_BOUND) {
      let booted = 0;
      await expect(
        runIslandShot({
          manifest,
          outDir: join(dir, 'unbounded'),
          driver: browserOf(cleanDriver()),
          boot: () => {
            booted += 1;
            return Promise.resolve(stubServer());
          },
          settleMs: 0,
          timeoutMs: 1_000,
          minBytes,
        }),
      ).rejects.toThrow('X_INVARIANT');
      expect(booted).toBe(0);
    }
  });

  // 0 is "no floor", and it is what every case above passes: the fake driver answers an 8-byte
  // PNG signature, so refusing 0 would refuse this suite's own subject.
  test('a minBytes of 0 is still accepted, because it is the seam a fake driver needs', async () => {
    const artifacts = await run(cleanDriver(), 'floor-zero');
    expect(artifacts.verdict.ok).toBe(true);
  });
});
