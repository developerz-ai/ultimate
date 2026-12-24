// 31.27.0: a scaffold's x.verify.json names every gate step — required in `steps`, or excused in
// `skip` with its why — and sets `strict`. An older app gains the `skip` rows that hold for it
// (job with no job suite; e2e with no suite to run). `strict` is 31.28.0's
// (`verify-floor-steps`). No `roadmap` row: it never applies to an app (`verify-framework-only.ts`).

import { isJsonObject } from '@ultimat3/core';
import { floorSteps } from '../templates/scaffold-verify-floor';
import { VERIFY_FLOOR_FILE } from '../verify-floor';
import type { Codemod, CodemodApp } from './codemod';
import type { E2eSuitePlan } from './e2e-suite';
import { e2eSuitePlan, NO_STATIC_PAGE_WHY } from './e2e-suite';
import { appLineWidth } from './filtered-write-chain-ast';
import { printJson } from './json-layout';

export type Floor = Record<string, unknown>;

const any = async (app: CodemodApp, pattern: string): Promise<boolean> =>
  (await app.glob(pattern)).length > 0;

/**
 * What the app ships suites for, as `floorSteps` asks it: a job suite, and an e2e suite it holds or
 * `test-suites` writes. Never "has a page": that required a suite no codemod had created.
 */
export async function floorSuites(
  app: CodemodApp,
): Promise<{ readonly jobs: boolean; readonly pages: boolean }> {
  return {
    jobs: await any(app, '{apps,packages}/**/*.job.test.ts'),
    pages: (await e2eSuitePlan(app)).kind !== 'none',
  };
}

/** Why `e2e` cannot run: no page at all is the scaffold's own row, pages with no URL are not. */
export const e2eExcuse = (plan: E2eSuitePlan): string =>
  plan.kind === 'none' && plan.pages
    ? NO_STATIC_PAGE_WHY
    : String(floorSteps({ jobs: false, pages: false }).skip.e2e);

/** The steps that cannot run in this app, each with its why. */
async function excused(app: CodemodApp): Promise<Readonly<Record<string, string>>> {
  const { jobs, pages } = await floorSuites(app);
  const why = floorSteps({ jobs: false, pages: false }).skip;
  const out: Record<string, string> = {};
  if (!jobs && why.job !== undefined) out['job'] = why.job;
  if (!pages) out['e2e'] = e2eExcuse(await e2eSuitePlan(app));
  return out;
}

/** `floor` with `skip` merged in, placed right after `steps` as the scaffold writes it. */
export function withSkip(floor: Floor, skip: Readonly<Record<string, string>>): Floor {
  const merged = { ...(isJsonObject(floor['skip']) ? floor['skip'] : {}), ...skip };
  const out: Floor = {};
  for (const [key, value] of Object.entries(floor)) {
    if (key === 'skip') continue;
    out[key] = value;
    if (key === 'steps') out['skip'] = merged;
  }
  if (!('skip' in out)) out['skip'] = merged;
  return out;
}

/** The floor as `app`'s formatter lays it out. */
export const renderFloor = async (app: CodemodApp, floor: Floor): Promise<string> =>
  printJson(floor, await appLineWidth(app));

export const codemod: Codemod = {
  id: 'verify-floor-skips',
  since: '31.27.0',
  summary: `${VERIFY_FLOOR_FILE} excuses the gate steps this app cannot run (job, e2e where it has none), each with its why`,
  async run(app) {
    const source = await app.read(VERIFY_FLOOR_FILE);
    if (source === undefined) return { changed: [], skipped: [] };
    let floor: unknown;
    try {
      floor = JSON.parse(source);
    } catch {
      floor = undefined;
    }
    if (!isJsonObject(floor)) {
      return {
        changed: [],
        skipped: [
          { path: VERIFY_FLOOR_FILE, reason: 'it is not a JSON object, so no row was added to it' },
        ],
      };
    }
    const steps = Array.isArray(floor['steps']) ? floor['steps'] : [];
    const held = isJsonObject(floor['skip']) ? floor['skip'] : {};
    const add = Object.fromEntries(
      Object.entries(await excused(app)).filter(
        ([step]) => !steps.includes(step) && !(step in held),
      ),
    );
    const next = Object.keys(add).length === 0 ? floor : withSkip(floor, add);
    if (Object.keys(add).length === 0) return { changed: [], skipped: [] };
    await app.write(VERIFY_FLOOR_FILE, await renderFloor(app, next));
    return { changed: [VERIFY_FLOOR_FILE], skipped: [] };
  },
};
