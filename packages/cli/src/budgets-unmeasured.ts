// Single responsibility: what the gate says of a budgeted route a build RAN and did not weigh, read
// off the static report's `unmeasured` entry. A finding under the failure's own code when that code
// is the instruction, as an actor edit when the measurement actor was refused, the report otherwise
// — and a warning for a page no build has a value to render at, which is nobody's failure.

import { errorDocsUrl } from '@ultimat3/core';
import type { RouteFact } from '@ultimat3/manifest';
import type { RouteFileOf } from './budgets';
import { servedEdit } from './measure-paths';
import type { Finding } from './output';
import type { UnmeasuredRoute } from './static-report';

/**
 * The ONE code a failed measurement is reported under by its own name rather than as
 * `X_BUDGET_UNMEASURED`. Its cause is complete — the island, the prop, its bytes, the cap — and
 * its fix is an edit to the page, so the step's own "run x build and read the list" would put a
 * second command between the author and a sentence the build had already composed. Every other
 * render failure keeps the generic finding: a `TypeError` from a `load` that wanted a request is
 * a reason to read the report, not an instruction.
 *
 * ONE code and not "any coded error", deliberately. `X_NO_CONTEXT` and `X_DB_UNAVAILABLE` from a
 * measurement render are facts about the BUILD's environment, and reporting them under their own
 * codes would tell the author to fix a database the gate never had. The list grows by a decision,
 * per code, here.
 */
const REPORTED_BY_OWN_CODE: ReadonlySet<string> = new Set([
  'X_ISLAND_PROPS_INVALID',
  // A dynamic route that lists no `prerender()` path: the edit is in the route, not the build.
  'X_BUDGET_PARAMS_UNDECLARED',
]);

/**
 * Refusals of WHO the render ran as. The actor is the app's own declaration (core's
 * `defineMeasurementActor`, in `app.config.ts`), so these ARE an instruction — but the refusal's
 * own `fix:` was written for a request ("sign in", "mint the actor with its tenant at the request
 * boundary") and names no build-time edit. The default actor is a service actor holding `*` with
 * no org and no roles: a page whose policy names a role, or whose `load` reads a tenant-scoped
 * entity, is refused under it (#675).
 */
const ACTOR_REFUSALS: ReadonlySet<string> = new Set([
  'X_FORBIDDEN',
  'X_UNAUTHENTICATED',
  'X_TENANCY_ACTOR_ORG_REQUIRED',
]);

/**
 * The render asked for a row nothing holds: the value the build was given names none. Its `fix` in
 * the report is the edit that names one (`prerender-weigh.ts`), so the finding carries it as is.
 */
export const NO_ROW = 'X_NOT_FOUND';

/**
 * The locator every finding here carries: `at` is the FILE an agent opens, never the route URL —
 * `output.ts`'s `Finding.at`, and `verify-checks.ts` reads it as the path to open. The URL is a
 * fact of its own and rides beside it in `meta.route`, so `--json` loses nothing by the move.
 *
 * OMITTED, not filled with something, when no file declares the route: a URL is not a path anyone
 * can open, and `at` that names nothing opens nothing. The cause and the fix both name the URL.
 */
const locatorOf = (file: string | undefined, url: string): Pick<Finding, 'at' | 'meta'> => ({
  ...(file === undefined ? {} : { at: file }),
  meta: { route: url },
});

function ownCodeFinding(url: string, file: string | undefined, entry: UnmeasuredRoute): Finding {
  const code = entry.code ?? 'X_BUDGET_UNMEASURED';
  return {
    code,
    cause: entry.cause ?? entry.reason,
    fix: entry.fix ?? `x build --target static --json   # its "unmeasured" list has ${url}`,
    docs: errorDocsUrl(code),
    ...locatorOf(file, url),
  };
}

/** `CODE: cause` when the failure had a code, its rendered reason otherwise. */
const refusalOf = (entry: UnmeasuredRoute): string =>
  entry.code === undefined ? entry.reason : `${entry.code}: ${entry.cause ?? entry.reason}`;

/**
 * A build ran and has no row for `url`. `entry` is the report's account of why, when it has one:
 * an instruction under its own code, an actor edit, or — for a failure that is a fact about the
 * build's environment — the report, with the refusal already in the cause.
 *
 * `file` is the file that declares `url`, resolved by the caller (`budgets.ts` asks the loaded
 * route table); `undefined` when no route file claims it, and the finding then carries no locator
 * rather than a URL that opens nothing.
 */
export function builtUnmeasuredFinding(
  url: string,
  declared: string,
  statsFile: string,
  entry: UnmeasuredRoute | undefined,
  file: string | undefined,
): Finding {
  if (entry?.code !== undefined && REPORTED_BY_OWN_CODE.has(entry.code)) {
    return ownCodeFinding(url, file, entry);
  }
  const base = `${url} declares a ${declared} budget and ${statsFile} has no row for it, so the build ran and could not weigh it`;
  if (entry?.code !== undefined && ACTOR_REFUSALS.has(entry.code)) {
    const actor = entry.actor ?? 'the measurement actor';
    return {
      code: 'X_BUDGET_UNMEASURED',
      cause: `${base}: rendered as ${actor}, it was refused ${refusalOf(entry)}`,
      // The paste: one declaration in the one file every build imports.
      fix: "defineMeasurementActor(() => userActor({ id: 'measure', orgId: '<an org your dev seed creates>', roles: ['<the role this page requires>'] }))   # in app.config.ts",
      docs: errorDocsUrl('X_BUDGET_UNMEASURED'),
      ...locatorOf(file, url),
    };
  }
  return {
    code: 'X_BUDGET_UNMEASURED',
    cause: entry === undefined ? base : `${base}: ${refusalOf(entry)}`,
    // When a build already ran, the report is where the rest of the answer is — it names every
    // route it could not weigh, and why.
    fix:
      entry?.code === NO_ROW && entry.fix !== undefined
        ? entry.fix
        : `x build --target static --json   # its "unmeasured" list says why ${url} could not be weighed`,
    docs: errorDocsUrl('X_BUDGET_UNMEASURED'),
    ...locatorOf(file, url),
  };
}

/** `:id` and `*rest`, in the order the path names them. */
const paramsOf = (url: string): readonly string[] =>
  url
    .split('/')
    .filter((segment) => /^[:*]./.test(segment))
    .map((segment) => segment.slice(1));

/**
 * One warning per page whose JS budget is not proven. Two ways: nothing ever compares it — rendered
 * per request, with a param, and no `budget.params` (`measure-paths.ts`, `weighable: false`) — or the
 * build weighed another state of the page than the one it serves (`prerender-weigh.ts`, listed under
 * `X_BUDGET_UNMEASURED` beside its row). Never a finding — an app that passed yesterday would go red
 * on upgrade — but counted: 71 of 79 such pages in real apps declared a budget, one of them 59000kb,
 * and the note that said so was printed only on a red run.
 */
export function unweighedBudgetWarnings(
  unmeasured: readonly UnmeasuredRoute[],
  routes: readonly RouteFact[],
  fileOf: RouteFileOf,
): readonly string[] {
  const declared = new Map(routes.map((route) => [route.url, route.budget?.js]));
  return unmeasured.flatMap((entry) => {
    const js = declared.get(entry.path);
    if (js === undefined) return [];
    const file = fileOf(entry.path);
    const at = file === undefined ? '' : `${file}: `;
    if (entry.code === 'X_BUDGET_UNMEASURED') {
      return [`${entry.code} ${at}${entry.cause ?? entry.reason} — fix: ${entry.fix ?? ''}`];
    }
    if (entry.weighable !== false) return [];
    const edit = servedEdit({
      js,
      keys: paramsOf(entry.path),
      file: file ?? `the file declaring ${entry.path}`,
      listed: false,
    });
    return [
      `X_BUDGET_PARAMS_UNDECLARED ${at}${entry.path} declares a ${js} JS budget that nothing weighs: it renders per request with a param, and gives the build no value to render it at — fix: ${edit}, then x build --target static`,
    ];
  });
}
