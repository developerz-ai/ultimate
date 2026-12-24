import { describe, expect, test } from 'bun:test';
import { floorSteps } from '../templates/scaffold-verify-floor';
import { memoryCodemodApp } from './codemod';
import { codemod, ROADMAP_WHY_31_27 } from './verify-floor-roadmap';

const FLOOR = 'x.verify.json';
/** One key a line and a short list on its own, which is the layout the app's Biome accepts. */
const floor = (skip: Record<string, string>): string =>
  `{\n  "steps": ["unit"],\n  "skip": ${JSON.stringify(skip, null, 2).replaceAll('\n', '\n  ')},\n  "strict": true\n}\n`;

describe('unit · verify-floor-roadmap codemod', () => {
  test("the scaffold's roadmap why goes, as x new now writes the floor, and once", async () => {
    const app = memoryCodemodApp({
      [FLOOR]: floor({ job: 'no job yet', roadmap: ROADMAP_WHY_31_27 }),
    });
    expect(await codemod.run(app)).toEqual({ changed: [FLOOR], skipped: [] });
    expect(app.files[FLOOR]).toBe(floor({ job: 'no job yet' }));
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
  });

  test("a why in the author's words is the same stale row: it goes too", async () => {
    const app = memoryCodemodApp({ [FLOOR]: floor({ roadmap: 'we have no roadmap' }) });
    expect((await codemod.run(app)).changed).toEqual([FLOOR]);
    expect(JSON.parse(app.files[FLOOR] ?? '').skip).toEqual({});
  });

  test('x new writes no roadmap row any more', () => {
    expect(floorSteps({ jobs: false, pages: false }).skip).not.toHaveProperty('roadmap');
  });

  test('no floor, no skip, a non-object: nothing to do; an unparseable floor is reported', async () => {
    expect(await codemod.run(memoryCodemodApp({}))).toEqual({ changed: [], skipped: [] });
    const bare = memoryCodemodApp({ [FLOOR]: '{"steps":["unit"]}\n' });
    expect(await codemod.run(bare)).toEqual({ changed: [], skipped: [] });
    expect(await codemod.run(memoryCodemodApp({ [FLOOR]: '[]' }))).toEqual({
      changed: [],
      skipped: [],
    });
    expect((await codemod.run(memoryCodemodApp({ [FLOOR]: '{' }))).skipped[0]?.path).toBe(FLOOR);
  });
});
