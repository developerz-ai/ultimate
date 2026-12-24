// 32.1.0: `roadmap` never applies to an app (`verify-framework-only.ts`), so `x new` stopped
// excusing it, and a `skip.roadmap` why an app still carries warns on every `x verify`. This hop
// drops that row — the scaffold's words or the author's, both equally stale — and nothing else.

import { isJsonObject } from '@ultimat3/core';
import { VERIFY_FLOOR_FILE } from '../verify-floor';
import type { Codemod } from './codemod';
import { renderFloor } from './verify-floor-skips';

/** The why `x new` and `verify-floor-skips` wrote from 31.27.0 to 32.0.1, kept for the test. */
export const ROADMAP_WHY_31_27 =
  'a framework-repository step: it checks docs/idea/14-roadmap.md, which only the Ultimate monorepo ships';

export const codemod: Codemod = {
  id: 'verify-floor-roadmap',
  since: '32.1.0',
  summary: `${VERIFY_FLOOR_FILE} drops its skip.roadmap why: the step never applies to an app, and the row only warned`,
  async run(app) {
    const source = await app.read(VERIFY_FLOOR_FILE);
    if (source === undefined) return { changed: [], skipped: [] };
    let floor: unknown;
    try {
      floor = JSON.parse(source);
    } catch {
      return {
        changed: [],
        skipped: [
          {
            path: VERIFY_FLOOR_FILE,
            reason: `${VERIFY_FLOOR_FILE} does not parse: fix it, then delete its "skip" → "roadmap" row by hand`,
          },
        ],
      };
    }
    if (
      !isJsonObject(floor) ||
      !isJsonObject(floor['skip']) ||
      !Object.hasOwn(floor['skip'], 'roadmap')
    ) {
      return { changed: [], skipped: [] };
    }
    const { roadmap: _dropped, ...skip } = floor['skip'];
    await app.write(VERIFY_FLOOR_FILE, await renderFloor(app, { ...floor, skip }));
    return { changed: [VERIFY_FLOOR_FILE], skipped: [] };
  },
};
