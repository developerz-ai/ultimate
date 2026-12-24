// The `manifest` step's query-ref rider: every client `QueryRef` against the query it names. A ref
// restates by hand what the declaration holds — its name, its `live`, the entity its rows are — and
// importing the declaration instead would bundle its read path, so the restatement is checked.
//
// On `main` a drift is a WARNING naming `X_QUERY_REF_DRIFT` (a red gate on an existing app is
// X_BREAKING_ON_MAIN); the refusal lands on `next`. The refs are read by `query-ref-scan.ts`.

import { errorDocsUrl, nearestName } from '@ultimat3/core';
import { projectionsIn } from '@ultimat3/entity';
import type { AnyQuery } from '@ultimat3/query';
import { listQueries } from '@ultimat3/query';
import { tryIntrospect } from '@ultimat3/schema';
import { readAppSources } from './app-boundaries';
import { loadApp } from './app-load';
import type { AppLoader } from './app-permissions';
import { commentSafe } from './comment-safe';
import type { Finding } from './output';
import type { InputSite, RefSite, RefUse } from './query-ref-scan';
import { queryRefUses } from './query-ref-scan';
import { quoteArg } from './shell-quote';

/** Where a fact is written, as both the cause and the fix spell it. */
const spot = (site: { readonly at: string; readonly line: number }): string =>
  `${commentSafe(site.at)}:${site.line}`;

const drifted = (at: string, cause: string, fix: string): Finding => ({
  code: 'X_QUERY_REF_DRIFT',
  cause,
  fix,
  docs: errorDocsUrl('X_QUERY_REF_DRIFT'),
  at,
});

/** No query answers to the name: a typo, or a query renamed under its refs. */
function nameDrift({ name }: RefSite, declared: readonly string[]): Finding {
  const near = nearestName(name.value, declared);
  return drifted(
    name.at,
    `${spot(name)} names the query "${name.value}", which this app does not register — useQuery on it answers failed and never a row`,
    near === undefined
      ? `x queries list --json   # then write the name it lists at ${spot(name)}`
      : `edit ${commentSafe(name.at)}:${name.line} — write '${near}' for '${name.value}'`,
  );
}

/**
 * The ref's `live` against the declaration's. `live: false` on a live query is a statement — one
 * HTTP read, `first` and `more()` included — so only the OMITTED `live` is a drift there.
 */
function liveDrift(ref: RefSite, target: AnyQuery): Finding | undefined {
  const { live, name } = ref;
  if (live === 'unread') return undefined;
  if (live?.value === true && !target.isLive) {
    return drifted(
      live.at,
      `${spot(live)} says live: true for the query "${name.value}", which is not declared live — the sync node refuses the subscription (X_LIVE_QUERY_UNKNOWN) and no row arrives`,
      `edit ${commentSafe(live.at)}:${live.line} — delete live: true   # or declare live: true on the query "${name.value}"`,
    );
  }
  if (live === undefined && target.isLive) {
    return drifted(
      ref.at,
      `${spot(ref)} omits live for the query "${name.value}", which is declared live: true — it is one HTTP read, and no change ever moves the list`,
      `edit ${commentSafe(ref.at)}:${ref.line} — add live: true   # or live: false, to say one HTTP read is meant`,
    );
  }
  return undefined;
}

/** A non-live ref's `entity` against the record types the read's `rows:` puts in its envelope. */
function entityDrift(ref: RefSite, target: AnyQuery): Finding | undefined {
  const { entity, name } = ref;
  if (entity === undefined || entity === 'unread' || target.isLive) return undefined;
  const types = projectionsIn(target.rows).map((projection) => projection.type);
  if (types.includes(entity.value)) return undefined;
  const [type] = types;
  return drifted(
    entity.at,
    `${spot(entity)} says the rows of the query "${name.value}" are "${entity.value}" records, and it answers ${types.length === 0 ? 'none' : types.map((one) => `"${one}"`).join(', ')} — the list holds its own rows and no write moves them`,
    type === undefined
      ? `edit ${spot(entity)} — delete entity: '${entity.value}'   # or declare rows: <Entity>.$schema on the query "${name.value}", when it answers whole rows`
      : `edit ${spot(entity)} — write entity: '${type}' for entity: '${entity.value}'`,
  );
}

/** The keys one call sends against the read's `input:`. A schema no provider can describe is silent. */
function inputDrift(input: InputSite, target: AnyQuery): Finding | undefined {
  const node = tryIntrospect(target.input);
  if (node?.kind !== 'object' || node.properties === undefined) return undefined;
  const { properties } = node;
  const stale = input.keys.filter((key) => !Object.hasOwn(properties, key));
  // A required ARRAY nobody sends is read as `[]` off a query string, so it is not missing.
  const missing = Object.entries(properties)
    .filter(([, one]) => one.optional !== true && one.hasDefault !== true && one.kind !== 'array')
    .map(([key]) => key)
    .filter((key) => !input.keys.includes(key));
  if (stale.length === 0 && missing.length === 0) return undefined;
  const reasons = [
    ...stale.map((key) => `${key} is not declared`),
    ...missing.map((key) => `${key} is required and not sent`),
  ];
  return drifted(
    input.at,
    `${spot(input)} reads the query "${target.name}" with an input its schema refuses (X_INPUT_INVALID): ${reasons.join(', ')}`,
    `x queries show ${quoteArg(target.name)} --json   # the input it declares; then edit ${spot(input)}`,
  );
}

function driftOf(use: RefUse, declared: ReadonlyMap<string, AnyQuery>): readonly Finding[] {
  const target = declared.get(use.ref.name.value);
  if (target === undefined) return [nameDrift(use.ref, [...declared.keys()])];
  // A download answers a signed URL, never rows: `useQuery` is not its caller.
  if (target.download === true) return [];
  return [
    liveDrift(use.ref, target),
    entityDrift(use.ref, target),
    use.input === undefined ? undefined : inputDrift(use.input, target),
  ].filter((finding) => finding !== undefined);
}

/** The findings the refusal on `next` will report — the same facts the warnings print. */
export async function queryRefFindings(
  root: string,
  load: AppLoader = loadApp,
  queries: () => readonly AnyQuery[] = listQueries,
): Promise<readonly Finding[]> {
  // A short registry is the load's finding: every ref would read as misspelt here.
  if ((await load(root)).findings.length > 0) return [];
  const declared = new Map(queries().map((target) => [target.name, target]));
  const found = new Map<string, Finding>();
  for (const use of queryRefUses(await readAppSources(root))) {
    // One ref read by three islands is one edit. A cause opens with its file:line, so it is the key.
    for (const finding of driftOf(use, declared)) found.set(finding.cause, finding);
  }
  return [...found.values()];
}

/**
 * What the `manifest` step carries on `main`: one line per drift — the code, the cause (which opens
 * with `file:line`) and the fix — advice in `StepOutcome.warnings`, never a failed step.
 */
export async function queryRefWarnings(
  root: string,
  load: AppLoader = loadApp,
  queries: () => readonly AnyQuery[] = listQueries,
): Promise<readonly string[]> {
  return (await queryRefFindings(root, load, queries)).map(
    (finding) => `${finding.code} ${finding.cause} — fix: ${finding.fix}`,
  );
}
