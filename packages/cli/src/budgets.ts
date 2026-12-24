// Per-route budgets. A blown budget is a build failure, not a Lighthouse report nobody read —
// and the finding names the import chain that caused it, because "your bundle got bigger" is not
// an actionable message for a human or an agent.
//
// Byte parsing and formatting come from `@ultimat3/render`, which owns the budget vocabulary the
// routes are declared in. The one thing that lives here is the comparison against MEASURED bytes:
// render checks a bundle graph, this checks what the build actually emitted.

// why: Bun ships no path API; `join` builds the host-separator path to the build-stats file.
import { join } from 'node:path';
import { errorDocsUrl, formatBytes } from '@ultimat3/core';
import type { Manifest, RouteFact } from '@ultimat3/manifest';
import { describePages, parseByteBudget } from '@ultimat3/render';
import { MANIFEST_FILE } from './app-root';
import type { ChargedFile } from './budgets-charged';
import { chargedClause, chargedMeta, heaviestFirst } from './budgets-charged';
import { frameworkVersions } from './budgets-inputs';
import type { MeasuredJs } from './budgets-measure';
import type { RouteRequests } from './budgets-requests';
import { routeRequests } from './budgets-requests';
import { splitBuildHint } from './budgets-split-hint';
import { builtUnmeasuredFinding } from './budgets-unmeasured';
import type { Finding } from './output';
import type { UnmeasuredRoute } from './static-report';

export const BUILD_STATS_FILE = join('.x', 'build-stats.json');

export interface RouteStats {
  /**
   * The route's DECLARED path — `/blog/:slug`, never `/blog/hello`. `checkBudgets` looks a row up
   * by `route.url` off the manifest, which is the pattern, so a row keyed by a filled path is a
   * row nothing can find: every dynamic static route read as `X_BUDGET_UNMEASURED`. A route that
   * prerenders many pages contributes ONE row, holding its heaviest.
   */
  readonly path: string;
  /** The APP's JavaScript, and only the app's — see `FRAMEWORK_SCRIPTS`. */
  readonly jsBytes: number;
  /**
   * The framework's own injected runtime, in bytes: reported, never budgeted. Optional because a
   * stats file written before 2026-09-11 has no such key, and absent is not zero — a row from an
   * older build simply did not count it, and `checkBudgets` reads `jsBytes` either way.
   */
  readonly frameworkJsBytes?: number;
  /** Import chain that pulled the heaviest module into this route. */
  readonly heaviestChain?: readonly string[];
  /**
   * Every app file `jsBytes` charged, heaviest first, at the URL the browser fetches. Optional
   * for `frameworkJsBytes`' reason: a row from an older build has none, and absent is not empty.
   */
  readonly charged?: readonly ChargedFile[];
  /** The app's inline script bytes inside `jsBytes` — the part no file in `charged` accounts for. */
  readonly inlineJsBytes?: number;
  /**
   * The fetches the document makes — itself, its script files, its stylesheets. A measurement,
   * never a budget. Optional for `frameworkJsBytes`' reason: an older row did not count them.
   */
  readonly requests?: RouteRequests;
}

export interface BuildStats {
  readonly routes: readonly RouteStats[];
  /** The measurement rules that wrote the file — `BUILD_STATS_RULES` at the time. */
  readonly measuredBy?: number;
  /** Set by `readBuildStats` on a file an earlier rule wrote: there are no numbers to read. */
  readonly stale?: true;
  /**
   * The newest source mtime (ms) the build read before it rendered (`source-mtime.ts`): `budgets`
   * calls the stats fresh only if no source is newer, so a save during the build is not missed.
   */
  readonly sourcesAt?: number;
  /**
   * The `@ultimat3/*` packages the build resolved (`budgets-inputs.ts`): an upgrade moves every
   * route's bytes while no app file moves, so `budgets` rebuilds when this differs from what is
   * installed now. Absent from a file an older build wrote, and then only the mtimes judge.
   */
  readonly frameworkVersions?: string;
}

/**
 * The version of the rules `measureDocumentJs` measures by. BUMP IT whenever what is charged
 * changes — a script exempted, a kind of tag excluded — so every stats file written under the old
 * rule stops being read as a measurement. `.x/` survives across framework upgrades, and
 * `examples/dummy` was charged 250 B for `/x-sw-register.js` by a file written before
 * `FRAMEWORK_SCRIPTS` exempted it. `2`: that exemption and the page-boot decision (ledger #28).
 * `3`: an island entry's imported chunks are charged, each once per document (shared chunks).
 * `4`: the exempt theme script's bytes moved — it also stamps `data-theme-default` (plan 101, 09).
 * `5`: a URL is weighed at the path a browser resolves it to (`\` is `/`, `//host` is another
 * origin), so two spellings of one fetch are charged once; and an app/ page is weighed as SERVED
 * — its page boot charged, the runtime chunk that boot makes unfetched not (plan 101 sweep 9).
 * `6`: a `<link rel="modulepreload">` is a fetch and is charged, deduped with every other (B4).
 * `7`: the exempt theme script's bytes moved again — it also stamps `html[data-motion="paused"]`
 * from the reader's stored motion pause before first paint (plan 101, 06 motion).
 */
export const BUILD_STATS_RULES = 7;

const chainOf = (stats: RouteStats): string =>
  stats.heaviestChain === undefined ? 'unknown import chain' : stats.heaviestChain.join(' -> ');

const jsBudgetOf = (route: RouteFact): number | null => parseByteBudget(route.budget?.js);

/** Which file declares a route, by URL — the loaded app's route table, read when the step runs. */
export type RouteFileOf = (url: string) => string | undefined;

export const declaredFileOf: RouteFileOf = (url) =>
  describePages().find(
    (route) => route.path === url && (route.mount === undefined || route.mount.claimed === true),
  )?.file;

const KB = 1024;

/**
 * The paste, not the advice: the file, the literal to set (the measured bytes rounded UP to a
 * whole kb, so the raise is the smallest that clears) and the comment `bun run budget-raises`
 * reads above it. The other way out stays beside it — a raise is axiom 9's to allow, not to force.
 */
function exceededJsFix(url: string, file: string | undefined, bytes: number, hint = ''): string {
  const where = file ?? `the file declaring ${url}`;
  const kb = Math.ceil(bytes / KB);
  return `edit ${where} — set budget: { js: '${String(kb)}kb' } with // measured: ${String(bytes)} B (x build --target static) — why: <the function it buys> directly above it, then x manifest (${MANIFEST_FILE} carries the budget); or x routes --json for the chain and move the heavy import behind hydrate: 'interaction'${hint}`;
}

/** What `checkBudgets` knows of the app beyond its manifest. */
export interface BudgetCheckOptions {
  /** `islands.sharedChunks` from `app.config.ts`: on, there is no split build left to suggest. */
  readonly sharedChunks?: boolean | undefined;
}

/**
 * Compare declared budgets against measured stats. A declared budget with no measurement is a
 * finding, never a pass: a route that clears the gate without ever being weighed is exactly the
 * false green axiom 5 exists to prevent. Only a route that declares nothing is skipped.
 */
/**
 * Two ways a budget goes unweighed, and they are not one instruction.
 *
 * `undefined` stats is "no build has ever run in this repo" — one command closes every route at
 * once, and `.x/` is gitignored, so this is the state a fresh clone and a fresh scaffold are in.
 * A stats file that exists and has no row for this route is the other thing entirely: a build DID
 * run and could not weigh this one, which is `PrerenderReport.unmeasured`'s question and not a
 * second build's. Reporting the first as the second is what sends a reader to re-run a build that
 * already did everything it was going to do.
 *
 * `fileOf` names the file an agent opens to fix this route, exactly as it does for
 * `X_BUDGET_EXCEEDED`: `Finding.at` is a PATH, never a URL (`output.ts`, `verify-checks.ts`),
 * so the route rides beside it in `meta.route` and every cause below still spells the URL.
 */
function unmeasuredFinding(
  url: string,
  declared: string,
  stats: BuildStats | undefined,
  unmeasured: readonly UnmeasuredRoute[],
  fileOf: RouteFileOf,
): Finding {
  const file = fileOf(url);
  if (stats?.stale === true) {
    return {
      code: 'X_BUDGET_UNMEASURED',
      cause: `${url} declares a ${declared} budget and ${BUILD_STATS_FILE} was written by an earlier measurement rule than this gate's (v${String(BUILD_STATS_RULES)}), so its numbers are not this gate's to read`,
      fix: 'x build --target static --json && x verify --json',
      docs: errorDocsUrl('X_BUDGET_UNMEASURED'),
      ...(file === undefined ? {} : { at: file }),
      meta: { route: url },
    };
  }
  // A build ran: the report's account of this route decides the instruction
  // (`budgets-unmeasured.ts`) — its own code, an actor edit, or the report.
  if (stats !== undefined) {
    const entry = unmeasured.find((one) => one.path === url);
    return builtUnmeasuredFinding(url, declared, BUILD_STATS_FILE, entry, file);
  }
  return {
    code: 'X_BUDGET_UNMEASURED',
    // Inside the gate this is a build that ran and still wrote nothing: `x verify`'s budgets step
    // builds whenever the file is missing (`verify-budgets-build.ts`), so the cause names the one
    // writer that did not run. The fix is the build alone, which prints why.
    cause: `${url} declares a ${declared} budget and no build has written ${BUILD_STATS_FILE} in this repo — x verify builds when it is missing, so a static build that ran wrote none: apps/web/prerender.ts must call prerenderSite()`,
    // `--target static` is load-bearing and `x build` alone was a fix that changes nothing: the
    // flag defaults to `docker`, and only the static target runs `apps/web/prerender.ts`, which is
    // the one caller of `writeBuildStats`.
    fix: 'x build --target static --json && x verify --json',
    docs: errorDocsUrl('X_BUDGET_UNMEASURED'),
    ...(file === undefined ? {} : { at: file }),
    meta: { route: url },
  };
}

/**
 * `undefined` stats means no build has run; `{ routes: [] }` means one ran and emitted nothing.
 * The parameter is widened rather than defaulted, because collapsing the two here is exactly the
 * distinction the finding above exists to make.
 *
 * `unmeasured` is the static report's list of routes the build rendered and could not weigh, with
 * each failure's code when it had one. Optional because the report is written beside the stats
 * and can be absent for the same reason; with it, a route whose measurement failed on a code in
 * `REPORTED_BY_OWN_CODE` (`budgets-unmeasured.ts`) is reported under that code, with the build's own cause and fix.
 *
 * `fileOf` names the file an agent opens for a route's finding — the locator `Finding.at` carries
 * and the file `X_BUDGET_EXCEEDED`'s fix edits: the step runs after the app loaded, so render's
 * route table already holds it. A test hands its own.
 */
export function checkBudgets(
  manifest: Manifest,
  stats: BuildStats | undefined,
  unmeasured: readonly UnmeasuredRoute[] = [],
  fileOf: RouteFileOf = declaredFileOf,
  options: BudgetCheckOptions = {},
): readonly Finding[] {
  const byPath = new Map((stats?.routes ?? []).map((route) => [route.path, route]));
  // Routes no build can weigh by construction (`UnmeasuredRoute.weighable`): printed by the step,
  // never a finding — an instruction with no edit behind it is noise.
  const unweighable = new Set(
    unmeasured.filter((one) => one.weighable === false).map((one) => one.path),
  );
  const findings: Finding[] = [];
  for (const route of manifest.routes) {
    if (unweighable.has(route.url)) continue;
    const measured = byPath.get(route.url);
    const js = jsBudgetOf(route);
    if (measured === undefined) {
      if (js !== null) {
        findings.push(unmeasuredFinding(route.url, 'JS', stats, unmeasured, fileOf));
      }
      continue;
    }
    if (js !== null && measured.jsBytes > js) {
      // `at` is the file an agent opens — the SAME resolution `exceededJsFix` edits, so the
      // locator and the instruction name one place. The route URL it belongs to is in `cause`
      // (`budgets-charged.test.ts` holds the per-file breakdown in `meta` only when a row carries
      // one — adding a `route` key would conflict with that contract).
      const file = fileOf(route.url);
      const charged = chargedMeta(measured.jsBytes, measured.charged, measured.inlineJsBytes);
      findings.push({
        code: 'X_BUDGET_EXCEEDED',
        cause: `${route.url} ships ${formatBytes(measured.jsBytes)} of JS (minified, uncompressed) over a ${formatBytes(js)} budget via ${chainOf(measured)}${chargedClause(measured.charged, measured.inlineJsBytes)}`,
        fix: exceededJsFix(
          route.url,
          file,
          measured.jsBytes,
          splitBuildHint(measured.charged, options.sharedChunks === true),
        ),
        docs: errorDocsUrl('X_BUDGET_EXCEEDED'),
        ...(file === undefined ? {} : { at: file }),
        ...(charged === undefined ? {} : { meta: charged }),
      });
    }
  }
  return findings;
}

export async function readBuildStats(root: string): Promise<BuildStats | undefined> {
  const path = join(root, BUILD_STATS_FILE);
  const file = Bun.file(path);
  if (!(await file.exists())) return undefined;
  const read = (await file.json()) as BuildStats;
  // A file the current rules did not write carries no numbers this gate may read.
  return read.measuredBy === BUILD_STATS_RULES ? read : { routes: [], stale: true };
}

/**
 * The stats row for one measured document — the ONE place a row is assembled, so the static and
 * the weigh-only branch of the build cannot record different facts about the same kind of page.
 */
export function routeStatsRow(
  path: string,
  measured: MeasuredJs,
  chain: readonly string[] | undefined,
): RouteStats {
  return {
    path,
    jsBytes: measured.jsBytes,
    frameworkJsBytes: measured.frameworkBytes,
    ...(chain === undefined ? {} : { heaviestChain: chain }),
    charged: heaviestFirst(measured.entries),
    inlineJsBytes: measured.inlineBytes,
    requests: routeRequests(measured.scriptRequests, measured.styleRequests),
  };
}

/**
 * The file `checkBudgets` reads. Written by the build and by nothing else — a stats file produced
 * anywhere but from real output is the false green this gate exists to prevent.
 */
export async function writeBuildStats(root: string, stats: BuildStats): Promise<string> {
  const path = join(root, BUILD_STATS_FILE);
  // Stamped here, not by each caller: every build records the framework it measured, so an
  // upgrade alone makes the budgets step rebuild (`framework-changed`).
  const framework = stats.frameworkVersions ?? (await frameworkVersions(root));
  const stamped: BuildStats = {
    ...stats,
    ...(framework === undefined ? {} : { frameworkVersions: framework }),
    measuredBy: BUILD_STATS_RULES,
  };
  await Bun.write(path, `${JSON.stringify(stamped, null, 2)}\n`);
  return path;
}
