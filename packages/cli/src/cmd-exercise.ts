// `x exercise [<name>] [--seed n|random]` — every action, query, job and route `load` run once on rows
// with no test written: load the app, read `apps/web/exercise.ts`, run `@ultimat3/testing`'s pass
// on a scratch database, write `.x/exercise.json`. CLI wiring only: the pass is testing's, the
// verdict is `exercise-findings.ts`'s, so the gate step and this command read one rule.

// why: Bun ships no path joiner.
import { join } from 'node:path';
import { describeEntities, registeredEntities } from '@ultimat3/entity';
import { registeredSubjects } from '@ultimat3/jobs';
import type { NamedActor } from '@ultimat3/policy';
import type {
  ExercisePhaseMs,
  ExerciseRecord,
  RouteLoadRecord,
  SeedEntity,
} from '@ultimat3/testing';
import {
  entitySeedWriter,
  planSweepLines,
  routeLoadSubjects,
  runExercisePass,
  tenantFindingLines,
} from '@ultimat3/testing';
import { loadApp } from './app-load';
import { requireAppRoot } from './app-root';
import { exerciseSpec } from './cmd-exercise-spec';
import type { CliCommand, CommandContext } from './command';
import { registeredEntityCores } from './db-seed-generate';
import { devActors } from './dev-policy';
import { withExerciseDatabase, withExerciseProcess } from './exercise-database';
import {
  crashFindingLines,
  exerciseFindings,
  exercisePhaseLine,
  exerciseReport,
  renderExerciseTable,
  slowestProofLines,
  usersLeakWarnings,
} from './exercise-findings';
import { exerciseFloorVerdict } from './exercise-floor-verdict';
import { readExerciseOverrides } from './exercise-overrides';
import { withSimulatedCrashesFolded } from './exercise-quiet';
import { EXERCISE_APP_URL, servedInProcess } from './exercise-route-api';
import { emptyReachWarnings, routeLoadWarnings } from './exercise-routes';
import { readExerciseSeed } from './exercise-seed';
import { readExerciseShard, shardReportFile } from './exercise-shard-flag';
import { entityTenantFindings, viewTenantWarnings } from './exercise-static';
import { subjectFindings, subjectProofFindings } from './exercise-subject';
import { withAppUrl } from './measure-scope';
import { msg } from './messages';
import { withOfflinePorts } from './offline-ports';
import type { CommandResult, JsonValue } from './output';
import { readVerifyFloor } from './verify-floor';

/**
 * The actors `x policy explain` evaluates — `devActors()`, the `/_x` panel's own set — each a
 * member of `tenant`. Never a second "every role" builder: the pass picks among exactly these.
 */
export const exerciseRoles = (tenant: string): readonly NamedActor[] =>
  devActors().map((named) =>
    named.actor === null ? named : { ...named, actor: { ...named.actor, orgId: tenant } },
  );

export const exerciseCommand: CliCommand = {
  spec: exerciseSpec,
  async run(ctx: CommandContext): Promise<CommandResult> {
    const root = requireAppRoot('exercise', ctx.cwd).dir;
    const seed = readExerciseSeed(ctx.args);
    // Read before anything loads: a refused split runs nothing.
    readExerciseShard(ctx.args, ctx.args.positionals[0]);
    return withSimulatedCrashesFolded(ctx.env, () =>
      withExerciseProcess(root, ctx.env, () => exercise(ctx, root, seed)),
    );
  },
};

async function exercise(ctx: CommandContext, root: string, seed: number): Promise<CommandResult> {
  const loaded = await loadApp(root);
  // `runtime.ts`'s ports, as a boot reads them — an `auditSink` declared there is what lets an
  // `audit: true` primitive run — through `offline-ports.ts`, so the pass reaches no real backend.
  // `APP_URL` named when the env names none: a load's typed client is answered in process.
  return withAppUrl(EXERCISE_APP_URL, () =>
    withOfflinePorts(root, () => exercisePass(ctx, root, seed, loaded)),
  );
}

async function exercisePass(
  ctx: CommandContext,
  root: string,
  seed: number,
  loaded: Awaited<ReturnType<typeof loadApp>>,
): Promise<CommandResult> {
  const only = ctx.args.positionals[0];
  const shard = readExerciseShard(ctx.args, only);
  // The pass-wide halves — static findings, the subject proof — are the first slice's alone.
  const whole = only === undefined && (shard === undefined || shard.index === 1);
  const overrides = await readExerciseOverrides(root);
  const cores = registeredEntityCores();
  const entities: readonly SeedEntity[] = Object.values(cores);
  // Static before any row: a subject whose plan is refused is not proved, it is reported.
  const subjectStatic = whole ? subjectFindings(registeredSubjects(), registeredEntities()) : [];
  const proved = registeredSubjects().filter(
    (subject) => whole && !subjectStatic.some((f) => f.at === subject.entity),
  );
  let pass: ExercisePhaseMs | undefined;
  let routes: readonly RouteLoadRecord[] = [];
  const routeSubjects = await routeLoadSubjects();
  const records: readonly ExerciseRecord[] = await withExerciseDatabase(root, ctx.env, (client) =>
    runExercisePass({
      entities,
      writer: entitySeedWriter({ entities: cores, client }),
      seed,
      ...(overrides === undefined ? {} : { overrides }),
      ...(only === undefined ? {} : { only }),
      ...(shard === undefined ? {} : { shard }),
      roles: exerciseRoles,
      // Every `app/` and `site/` route's `load`, after the primitives: a page read is measured too.
      // Served by the app's own API in process: a load reading its typed client is measured too.
      ...(only === undefined ? { routes: servedInProcess(routeSubjects) } : {}),
      onPhases: (ms) => {
        pass = ms;
      },
      onRoutes: (got) => {
        routes = got;
      },
    }),
  );
  const subjectStarted = performance.now();
  // The subject proof (`exercise-subject.ts`) on a scratch database of its own: the pass's rows
  // are committed, and a second seed graph beside them collides on every small unique domain.
  const subjectProofs =
    proved.length === 0
      ? []
      : await withExerciseDatabase(root, ctx.env, (client) =>
          subjectProofFindings(proved, cores, client, overrides?.factories),
        );
  const subject = Math.round(performance.now() - subjectStarted);
  const phases = pass === undefined ? undefined : { ...pass, subject };
  // `routes` beside `records`, never in it: every reader of `records` reads a primitive's.
  const report = {
    ...exerciseReport(records, seed, phases),
    ...(routes.length === 0 ? {} : { routes }),
  };
  // `x.verify.json`'s `exercise` key: red where the app opted in, a warning line where it has not.
  // A whole-pass floor, so never judged on a `<name>` run's slice: 1 of 1 unproven is no ratio.
  const floor =
    only === undefined && shard === undefined
      ? exerciseFloorVerdict(records, (await readVerifyFloor(root))?.exercise)
      : { findings: [], warnings: [] };
  // Warnings, never red on `main`: no floor key opts a page read in yet (`exercise-routes.ts`).
  // First: the lines here that are a leak, whatever slice ran — a member directory every tenant is
  // shown, then a view every tenant reads whole.
  const leaks = [
    ...usersLeakWarnings(records),
    ...(whole ? viewTenantWarnings(describeEntities()) : []),
  ];
  const warnings = [
    ...leaks,
    ...floor.warnings,
    ...routeLoadWarnings(routes),
    ...(only === undefined ? emptyReachWarnings(records) : []),
  ];
  // One document, the file's and `--json`'s, its warnings in it (`lines` never holds what it lacks).
  const document = warnings.length === 0 ? report : { ...report, warnings };
  // The whole pass, not a one-primitive run's slice of it, is what the file is for — but a
  // one-primitive run is still a fact worth keeping, so it is written either way.
  const reportFile = shardReportFile(shard);
  await Bun.write(join(root, reportFile), `${JSON.stringify(document, null, 2)}\n`);
  const findings = [
    ...loaded.findings,
    // The static half of the tenant proof (`exercise-static.ts`): the pass's own question,
    // asked of the declarations before any row is written.
    ...(whole ? entityTenantFindings(describeEntities()) : []),
    ...subjectStatic,
    ...subjectProofs,
    // The fix pastes into the file the app has, hands it the file it lacks, or — for an entry the
    // file already holds — edits that entry: a second key is TS1117.
    ...exerciseFindings(records, overrides),
    ...floor.findings,
  ];
  return {
    ok: findings.length === 0,
    command: 'exercise',
    summary:
      records.length === 0
        ? msg('cli.exercise.none')
        : msg('cli.exercise.summary', { ...report.counts, file: reportFile }),
    lines: [
      ...leaks.map((warning) => `! ${warning}`),
      msg('cli.exercise.seed', { seed }),
      ...renderExerciseTable(records),
      ...(phases === undefined ? [] : [exercisePhaseLine(phases)]),
      ...slowestProofLines(records),
      ...tenantFindingLines(records),
      ...crashFindingLines(records),
      ...planSweepLines(records),
      ...warnings.slice(leaks.length).map((warning) => `! ${warning}`),
    ].map((line) => `  ${line}`),
    findings,
    // The warning lines ride in `--json` too (`lines` never holds what the document lacks).
    data: document as unknown as JsonValue,
  };
}
