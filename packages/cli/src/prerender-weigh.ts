// How the build weighs a route it renders only to weigh: each path it is given, the heaviest kept.
// And whether that render WAS the page a visitor opens: a `load` that answered its not-found state,
// or a declared island the document left out, is a weight of something else — the row stays, since
// it was measured, and the route is listed beside it as not weighed, with the edit (#1870).

import { formatBytes, isUltimateError, renderThrowable } from '@ultimat3/core';
import type { RouteEntry } from '@ultimat3/render';
import { parseByteBudget, routeStatusOf } from '@ultimat3/render';
import { type RouteStats, routeStatsRow } from './budgets';
import type { MeasuredJs } from './budgets-measure';
import { NO_ROW } from './budgets-unmeasured';
import type { IslandBundle, IslandChunk } from './island-bundle';
import { islandFileOf } from './island-file';
import { type MeasurePath, servedEdit } from './measure-paths';
import { heaviestSource } from './prerender-heaviest';
import type { UnmeasuredRoute } from './static-report';

export interface WeighInput {
  readonly entry: RouteEntry;
  readonly paths: readonly MeasurePath[];
  readonly islands: IslandBundle;
  /** The document a request for `at` is served. `entry` is the route's, watched while it loads. */
  render(entry: RouteEntry, at: MeasurePath): Promise<string>;
  measure(html: string): Promise<MeasuredJs>;
}

export interface Weighed {
  readonly rows: readonly RouteStats[];
  readonly unmeasured: readonly UnmeasuredRoute[];
}

/** The edit that has the build weigh the page a visitor opens. */
const editFor = (entry: RouteEntry): string =>
  `${servedEdit({
    js: entry.config.budget.js ?? '',
    keys: entry.pattern.keys,
    file: entry.file,
    listed: entry.config.prerender !== undefined,
  })}, then x build --target static`;

/**
 * A render that threw, as the report lists it. `renderThrowable`, never `String(error)`: this is a
 * caught unknown, and a hostile `toString` here would take the whole build down instead of one
 * route's measurement. A framework error rides along with its code, cause and fix: `checkBudgets`
 * reports `X_ISLAND_PROPS_INVALID` under its own name, because that sentence — the island, the prop,
 * its bytes — is the finding, and `X_BUDGET_UNMEASURED` pointing at this list was a second command
 * between the author and it.
 */
export const notWeighed = (entry: RouteEntry, error: unknown, actor: string): UnmeasuredRoute => ({
  path: entry.path,
  reason: renderThrowable(error),
  ...(isUltimateError(error)
    ? {
        code: error.code,
        cause: error.cause,
        // Written for a request, whose reader has no value to change; a build's has one.
        fix: error.code === NO_ROW ? editFor(entry) : error.fix,
      }
    : {}),
  actor,
});

/** `entry`, telling `answered` the status its `load` gave: it rides on the data, by identity. */
function watched(entry: RouteEntry, answered: (status: number) => void): RouteEntry {
  const { load } = entry.config;
  if (load === undefined) return entry;
  return {
    ...entry,
    config: {
      ...entry.config,
      load: async (ctx) => {
        const data = await load(ctx);
        answered(routeStatusOf(data));
        return data;
      },
    },
  };
}

/** The tag an island's document carries, which is what a weighing charges its chunk by. */
const entryTag = (chunk: IslandChunk): string => ` data-x-entry="${chunk.url}"`;

interface Heaviest extends MeasuredJs {
  readonly at: string;
  readonly html: string;
  readonly status: number;
}

export async function weighRoute(input: WeighInput): Promise<Weighed> {
  const { entry, islands, measure } = input;
  let heaviest: Heaviest | undefined;
  const statuses: number[] = [];
  const resolve = islands.resolverFor(entry.file);
  const absent = new Map(
    entry.config.islands.flatMap((spec) => {
      // One no build has is the render's to refuse, by name, and only where a page shows it.
      const file = islandFileOf(entry.file, spec.src);
      if (!islands.chunks.some((chunk) => chunk.file === file)) return [];
      const chunk = islands.chunkAt(resolve(spec.src));
      return chunk === undefined ? [] : [[spec.src, chunk] as const];
    }),
  );
  for (const at of input.paths) {
    let status = 200;
    const asked = watched(entry, (answer) => {
      status = answer;
    });
    const html = await input.render(asked, at);
    statuses.push(status);
    for (const [src, chunk] of absent) if (html.includes(entryTag(chunk))) absent.delete(src);
    const measured = await measure(html);
    if (heaviest !== undefined && measured.jsBytes <= heaviest.jsBytes) continue;
    heaviest = { ...measured, at: at.path, html, status };
  }
  if (heaviest === undefined) return { rows: [], unmeasured: [] };
  const row = routeStatsRow(entry.path, heaviest, heaviestSource(islands, heaviest.entries));
  const ceiling = entry.config.budget.js ?? '';
  const other = (cause: string): Weighed => ({
    rows: [row],
    unmeasured: [
      {
        path: entry.path,
        code: 'X_BUDGET_UNMEASURED',
        reason: cause,
        cause,
        fix: editFor(entry),
      },
    ],
  });
  const weighed = `${entry.path} was weighed at ${heaviest.at}`;
  // One path that answered is one page weighed as served; a listed path with no row is not a gap.
  if (statuses.every((status) => status >= 400)) {
    return other(
      `${weighed}, where its load answered ${String(heaviest.status)}: ${formatBytes(heaviest.jsBytes)} is that state's weight and not the page's, so its ${ceiling} budget is not proven`,
    );
  }
  // With every island it left out: what the page can come to. Under the budget, the budget holds
  // whichever of them a visitor sees, and there is nothing to say.
  const limit = parseByteBudget(ceiling);
  if (absent.size > 0 && limit !== null && heaviest.jsBytes <= limit) {
    const tags = [...absent.values()].map((chunk) => `<i${entryTag(chunk)}></i>`).join('');
    const whole = (await measure(`${heaviest.html}${tags}`)).jsBytes;
    if (whole > limit) {
      return other(
        `${weighed} without ${[...absent.keys()].join(', ')}, which it declares and that render did not show: ${formatBytes(heaviest.jsBytes)} there and ${formatBytes(whole)} with it, over its ${ceiling} budget`,
      );
    }
  }
  return { rows: [row], unmeasured: [] };
}
