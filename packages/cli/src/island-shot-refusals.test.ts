// One run, several refused states: each is told with its OWN reason, in the command's findings, in
// verdict.json and in index.md. The sweep always went on after a refusal and then threw the first
// one, so the others were a line saying a picture was missing. From the states files on disk to the
// rendered result, with an injected browser and a stub server: no Chrome.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// why: Bun has no mkdtemp, no recursive remove and no chmod.
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { islandShotPlan } from '@ultimat3/testing';
import { fakeShotDriver } from './browser-launcher-fake-fixture';
import { islandShot, islandShotOutcome, islandSweepOutcome } from './cmd-shot-island';
import { ISLAND_HARNESS_PATH } from './island-harness';
import { readinessProbe } from './island-harness-script';
import { loadIslandStates } from './island-states-load';
import type { CommandResult, Finding } from './output';
import { exitCodeFor, render } from './output';

const SERVER_URL = 'http://localhost:4321';
const BARREL = join(import.meta.dir, '../../testing/src/index.ts');

const CLEAN = {
  harness: true,
  ready: true,
  reached: true,
  unstubbed: [] as readonly string[],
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

/**
 * What each state's page answers, by state id and theme. `quota` and `empty` are refused for two
 * reasons, `chart` for a request of its own in each theme, and `gone` answers no address at all.
 */
const PAGES: Readonly<Record<string, (theme: string) => typeof CLEAN>> = {
  quota: () => ({ ...CLEAN, unstubbed: ['GET /api/quota'] }),
  empty: () => ({ ...CLEAN, filled: false }),
  chart: (theme) => ({ ...CLEAN, unstubbed: [`GET /api/chart?theme=${theme}`] }),
  idle: () => CLEAN,
};
const QUOTA = 'GET /api/quota';
const EMPTY = 'mounted and rendered nothing';

const statesOf = (name: string, ids: readonly string[]): string =>
  `import { defineIslandStates } from ${JSON.stringify(BARREL)};
export const states = defineIslandStates({
  island: 'apps/web/app/${name}/${name}.island.tsx',
  states: ${JSON.stringify(ids.map((id) => ({ id, title: id, props: {} })))},
});
`;

let root = '';
beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'ultimate-island-refusals-'));
  for (const [name, ids] of [
    ['feed', ['quota', 'empty', 'idle']],
    ['nav', ['empty', 'idle']],
    ['stats', ['chart', 'gone']],
  ] as const) {
    const at = join(root, 'apps/web/app', name, `${name}.island`);
    await Bun.write(`${at}.tsx`, 'export function mount(){}\n');
    await Bun.write(`${at}.states.ts`, statesOf(name, ids));
  }
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const input = async (out: string) => {
  const targets = islandShotPlan(await loadIslandStates(root));
  const driver = fakeShotDriver(
    targets.flatMap((target) => {
      const page = PAGES[target.state]?.(target.theme);
      if (page === undefined) return [];
      return {
        url: `${SERVER_URL}${ISLAND_HARNESS_PATH}${target.query}`,
        html: '<!doctype html><html><body></body></html>',
        evaluate: { [readinessProbe('[data-x-island]')]: JSON.stringify(page) },
      };
    }),
  );
  return {
    root,
    out,
    settleMs: 0,
    timeoutMs: 1_000,
    minBytes: 0,
    driver: () => Promise.resolve(driver),
    boot: () =>
      Promise.resolve({
        url: SERVER_URL,
        origin: 'reused' as const,
        stop: () => Promise.resolve(),
      }),
  };
};

const verdictOf = async (out: string, name: string) =>
  (await Bun.file(join(root, out, name, 'verdict.json')).json()) as {
    readonly missing: readonly string[];
    readonly refused?: readonly Readonly<Record<string, string>>[];
  };
/** The index's section for one state, up to the next one. */
const sectionOf = async (out: string, island: string, state: string): Promise<string> => {
  const index = await Bun.file(join(root, out, 'index.md')).text();
  const section = index.split(`\n## ${island} `)[1]?.split('\n## ')[0] ?? '';
  return section.split(`### \`${state}\``)[1]?.split('\n### ')[0] ?? '';
};
/** As the reader gets them: through the `--json` renderer, not off the object. */
const findingsOf = (result: CommandResult): readonly Finding[] =>
  (JSON.parse(render(result, true)) as { findings: readonly Finding[] }).findings;

describe('unit · two states refused for two reasons', () => {
  test('both are findings, each with its own code, cause and fix, and the run is red', async () => {
    const result = await islandShotOutcome({ ...(await input('findings')), island: 'feed' });
    expect(exitCodeFor(result)).toBe(1);
    const findings = findingsOf(result);
    // Two, not four: the dark picture of each is refused for the light one's reason.
    expect(findings.map((one) => one.code)).toEqual([
      'X_SHOT_ISLAND_UNSTUBBED_REQUEST',
      'X_SHOT_ISLAND_UNPHOTOGRAPHABLE',
    ]);
    expect(findings[0]?.cause).toContain(QUOTA);
    expect(findings[1]?.cause).toContain('in state "empty"');
    expect(findings[1]?.cause).toContain(EMPTY);
    expect(findings[0]?.fix).toContain('routes:');
    expect(findings[1]?.fix).toContain('set target to a selector');
    expect(result.summary).toContain('2 of 6');
  });

  // A chart that asks for its colours by theme: the light stub alone leaves the next run red again.
  test('a request each theme makes for itself is a reason each, an address of ours is one', async () => {
    const result = await islandShotOutcome({ ...(await input('themes')), island: 'stats' });
    const findings = findingsOf(result);
    expect(findings.map((one) => /theme=\w+/.exec(one.cause)?.[0])).toEqual([
      'theme=light',
      'theme=dark',
      'theme=light',
    ]);
    expect(findings[1]?.fix).toContain('GET /api/chart?theme=dark');
    // `gone`: the harness page that did not answer differs by theme too, and is told once.
    expect(findings[2]?.cause).toContain('state=gone');
  });

  test('the result says where the files are, to a person and in --json', async () => {
    const result = await islandSweepOutcome(await input('paths'));
    const at = (name: string): string => join(root, 'paths', name, 'verdict.json');
    const index = join(root, 'paths', 'index.md');
    const { data } = JSON.parse(render(result, true)) as { data: unknown };
    expect(data).toEqual({
      dir: join(root, 'paths'),
      verdictFiles: [at('feed'), at('nav'), at('stats')],
      indexFile: index,
    });
    const printed = render(result, false);
    for (const path of [at('feed'), at('nav'), at('stats'), index]) expect(printed).toContain(path);
    // Only the islands that owe a picture: `feed` alone was asked for here.
    const one = await islandShotOutcome({ ...(await input('path')), island: 'feed' });
    expect(one.data).toMatchObject({ verdictFiles: [join(root, 'path', 'feed', 'verdict.json')] });
  });

  test('verdict.json gives every missing picture its reason', async () => {
    await islandShotOutcome({ ...(await input('verdict')), island: 'feed' }).catch(() => undefined);
    const { missing, refused } = await verdictOf('verdict', 'feed');
    expect(refused?.map((one) => one['file'])).toEqual([...missing]);
    expect(refused?.map((one) => `${one['state']} ${one['theme']}`)).toEqual([
      'quota light',
      'quota dark',
      'empty light',
      'empty dark',
    ]);
    expect(refused?.[0]?.['cause']).toContain(QUOTA);
    expect(refused?.[2]).toMatchObject({ code: 'X_SHOT_ISLAND_UNPHOTOGRAPHABLE' });
    expect(refused?.[2]?.['cause']).toContain(EMPTY);
    expect(refused?.[2]?.['fix']).toContain('set target to a selector');
  });

  test('index.md says it under the state it is about, and under no other', async () => {
    await islandShotOutcome({ ...(await input('index')), island: 'feed' }).catch(() => undefined);
    const quota = await sectionOf('index', 'feed', 'quota');
    const empty = await sectionOf('index', 'feed', 'empty');
    expect(quota).toContain(QUOTA);
    expect(quota).not.toContain(EMPTY);
    expect(empty).toContain('X_SHOT_ISLAND_UNPHOTOGRAPHABLE');
    expect(empty).toContain(EMPTY);
    expect(await sectionOf('index', 'feed', 'idle')).not.toContain('refused');
  });

  // `ui.island` calls the capture itself, so what it can tell its agent is the error alone.
  test('a caller that gets the error reads both reasons in it, under the first one’s code', async () => {
    const thrown = await islandShot({ ...(await input('thrown')), island: 'feed' }).then(
      () => expect.unreachable('a run that left pictures out resolved'),
      (error: unknown) => error as { readonly code: string; readonly cause: string },
    );
    expect(thrown.code).toBe('X_SHOT_ISLAND_UNSTUBBED_REQUEST');
    expect(thrown.cause).toContain(QUOTA);
    expect(thrown.cause).toContain(`X_SHOT_ISLAND_UNPHOTOGRAPHABLE: `);
    expect(thrown.cause).toContain(EMPTY);
  });

  test('a sweep tells every island’s, each verdict only its own', async () => {
    const result = await islandSweepOutcome(await input('sweep'));
    const told = findingsOf(result).map((one) => one.cause.split(' ')[0]);
    expect(told.slice(0, 3)).toEqual([
      'apps/web/app/feed/feed.island.tsx',
      'apps/web/app/feed/feed.island.tsx',
      'apps/web/app/nav/nav.island.tsx',
    ]);
    const nav = await verdictOf('sweep', 'nav');
    expect(nav.refused?.map((one) => one['file'])).toEqual([
      'nav/empty-light.png',
      'nav/empty-dark.png',
    ]);
    expect(await sectionOf('sweep', 'nav', 'empty')).toContain(EMPTY);
  });
});

describe('unit · what one refusal, or none, reads like has not moved', () => {
  test('one refused state is thrown as itself: its code, its cause, its fix, nothing beside', async () => {
    const thrown = await islandShotOutcome({
      ...(await input('one')),
      island: 'nav',
      state: 'empty',
    }).catch((error: unknown) => error);
    expect(thrown).toMatchObject({
      code: 'X_SHOT_ISLAND_UNPHOTOGRAPHABLE',
      cause:
        'apps/web/app/nav/nav.island.tsx in state "empty" (light) has a box with no child elements and no text in it — it mounted and rendered nothing',
      meta: { state: 'empty', theme: 'light' },
    });
    // The files say why as well, which is where a picture used to be missing with no reason.
    expect((await verdictOf('one', 'nav')).refused).toHaveLength(2);
    expect(await sectionOf('one', 'nav', 'empty')).toContain(EMPTY);
  });

  test('a clean run is green, and its verdict.json is still what --json carries', async () => {
    const result = await islandShotOutcome({
      ...(await input('clean')),
      island: 'nav',
      state: 'idle',
    });
    expect(exitCodeFor(result)).toBe(0);
    const carried = (JSON.parse(render(result, true)) as { data: { verdict: unknown } }).data;
    expect(await verdictOf('clean', 'nav')).toEqual(carried.verdict as never);
  });

  // Root deletes it all the same, and the refusal below never happens.
  test.skipIf(process.getuid?.() === 0)(
    'a refused picture an earlier run left, and that cannot be deleted, is missing and not taken',
    async () => {
      const dir = join(root, 'stale', 'nav');
      for (const file of ['idle-light.png', 'idle-dark.png', 'verdict.json']) {
        await Bun.write(join(dir, file), 'an earlier run');
      }
      chmodSync(dir, 0o555);
      try {
        const run = islandShotOutcome({ ...(await input('stale')), island: 'nav', state: 'idle' });
        expect(await run.then(exitCodeFor, () => 'refused')).not.toBe(0);
        const { missing, refused } = await verdictOf('stale', 'nav');
        expect(missing).toEqual(['nav/idle-light.png', 'nav/idle-dark.png']);
        expect(refused?.map((one) => one['file'])).toEqual([...missing]);
      } finally {
        chmodSync(dir, 0o755);
      }
    },
  );
});
