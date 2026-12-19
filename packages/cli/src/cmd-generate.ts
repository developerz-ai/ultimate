// `x g <primitive> <name>` — scaffolding with tests that pass on the first run. A generator that
// emits a TODO has moved the work, not done it; every file this writes typechecks, and every
// primitive arrives with the test that pins its distant invariants (policy, idempotency, budget).

// why: the follow-up filters ask "is it on disk?" synchronously, inside `.filter()`, and Bun's
// only existence check, `Bun.file().exists()`, is async.
import { existsSync } from 'node:fs';
import { MANIFEST_FILENAME } from '@ultimat3/manifest';
import { indexBindingFindings } from './api-registration';
import { writeAppArtifacts } from './app-artifacts';
import { loadAppConfig } from './app-config-load';
import { appManifest } from './app-manifest';
import { requireAppRoot } from './app-root';
import { generateSpec } from './cmd-generate-spec';
import type { CliCommand, CommandContext } from './command';
import { invocationOf } from './command';
import { localiseCatalogs, namedOrAppLocales } from './generate-catalog-locales';
import { isChartGenerator, refuseChartAlertsFlags, runChartAlerts } from './generate-chart-alerts';
import { appDisk, plannedDisk } from './generate-disk';
import { writtenExercises } from './generate-exercise';
import { assertFeatureExists } from './generate-feature';
import { assertSliceToRead } from './generate-feature-required';
import { DEFAULT_APP, generate, readEffect, sliceDir } from './generate-files';
import { followUpEdits } from './generate-follow-ups';
import { formatWritten } from './generate-format-written';
import { runInvite } from './generate-invite';
import type { Generator } from './generate-kinds';
import { readFeature, readKind, readName, readPermission, readSurface } from './generate-kinds';
import { refusePluralTable } from './generate-plural';
import { followReexports } from './generate-reexports';
import { manifestCanChange } from './generate-refresh';
import { refuseShadowedTypes, refuseShadowedValues } from './generate-shadow';
import { declaresOnlyOtherEntities } from './generate-sibling';
import { runSignIn } from './generate-sign-in';
import { refuseSignInFlags } from './generate-sign-in-mode';
import { isWorkspaceKind, readApp, runWorkspace } from './generate-workspace';
import { containedPath, planWrites, writeFiles } from './generate-write';
import { resolveDbModule } from './handle-registration';
import { resolveCatalogModule } from './i18n-audit';
import { reproducedFlags } from './invocation-flags';
import { msg } from './messages';
import type { CommandResult, Finding } from './output';
import { flagBool, flagList, flagString } from './parse';
import { quoteArg } from './shell-quote';
import type { GeneratedFile } from './templates';
import { kebab, names, resolveLocales } from './templates';
import { isEntityModule } from './templates/entity-module';
import { servedJobQueue } from './templates/job-queue';

// One import path for the generator, unchanged by the split: `index.ts`, `x new` and the scaffold
// fixture reach the kinds, the pure file list and the writer through this module, and a second path
// to any of them would be the ambiguity axiom 1 forbids.
export type { GenerateOptions } from './generate-files';
export { generate } from './generate-files';
export type { Generator } from './generate-kinds';
export { GENERATORS } from './generate-kinds';
export type { WriteReport } from './generate-write';
export { dedupe, writeFiles } from './generate-write';

/**
 * Names to suggest when the API index already holds the requested one, in order: the feature's
 * prefix, the kind's suffix, then that suffix numbered — kebab output, so each pastes into a shell
 * as one argument. The caller re-plans each and offers the first the index does not hold either.
 */
const freeNames = (
  kind: Generator,
  name: string,
  feature: string | undefined,
): readonly string[] => {
  const suffixed = `${kebab(name)}-${kind.split(':').at(-1) ?? kind}`;
  return [
    ...(feature === undefined ? [] : [`${kebab(feature)}-${kebab(name)}`]),
    suffixed,
    ...Array.from({ length: 8 }, (_unused, index) => `${suffixed}-${index + 2}`),
  ];
};

export const generateCommand: CliCommand = {
  spec: generateSpec,
  async run(ctx: CommandContext): Promise<CommandResult> {
    const root = requireAppRoot('g', ctx.cwd).dir;
    const kind = readKind(ctx.args.positionals[0], {
      name: ctx.args.positionals[1],
      feature: flagString(ctx.args, 'feature'),
    });
    refuseSignInFlags(kind, ctx.args);
    refuseChartAlertsFlags(kind, ctx.args);
    // One sign-in per app, named by a flag rather than a `<name>`, and edits no other kind makes.
    if (kind === 'sign-in') return await runSignIn(ctx, root);
    // One invite per app, no `<name>`: the files are `templates/invite.ts`'s, the edits beside them
    // the same follow-ups every generator makes.
    if (kind === 'invite') return await runInvite(ctx, root);
    // One chart per app, named by its `Chart.yaml`: the same shape, for the same reason.
    if (isChartGenerator(kind)) return await runChartAlerts(ctx, root, kind);
    // A workspace, not a slice: no feature, no surface, no follow-up edit (`generate-workspace.ts`).
    if (isWorkspaceKind(kind)) return await runWorkspace(ctx, root, kind);
    const name = readName(ctx.args.positionals[1], kind);
    const featureFlag = readFeature(flagString(ctx.args, 'feature'), kind);
    // Both flags are resolved before a single file is planned: a bad surface or a locale that is
    // really a path fails here, with nothing written and nothing to undo.
    const surface = readSurface(flagString(ctx.args, 'surface'), kind, name);
    const locales = resolveLocales(await namedOrAppLocales(root, flagList(ctx.args, 'locales')));
    const at = flagString(ctx.args, 'at');
    const effect = readEffect(flagString(ctx.args, 'effect'), kind);
    // The app workspace the slice lands in; `web` unless an app-local generator names another.
    const app = readApp(flagString(ctx.args, 'app'), root, kind, name);
    // Read with the two above, and refused here for their reason: the value is spliced into the
    // emitted source three times, and a value that is not a `<resource>:<verb>` is a page the app
    // cannot compile — found after the files are on disk, which is the worst place to find it.
    const permission = readPermission(flagString(ctx.args, 'permission'), kind);
    // Read before a file is planned, like the flags above: which module a generated component
    // imports `useT()` from is a fact about THIS app, and `generate` is a pure function.
    const catalogModule = await resolveCatalogModule(root);
    // And for the same reason: which package a generated `repo.ts` imports the typed handle from.
    const dbModule = await resolveDbModule(root);
    // And whether the app has the frame a resource's page sits in.
    const shell = existsSync(containedPath(root, SHELL_MODULE));
    // Read for the same reason: which errors the slice declares is written on THIS app's disk.
    const slice = sliceDir(surface, kebab(featureFlag ?? name), app);
    // A named slice that is not there is refused, never invented (X_FEATURE_UNKNOWN).
    assertFeatureExists(root, kind, featureFlag, slice, name);
    // And a read with no table to read, never handed one (X_FEATURE_REQUIRED).
    assertSliceToRead(root, {
      kind,
      name,
      feature: featureFlag,
      slice,
      flags: reproducedFlags(generateCommand.spec, ctx.args),
    });
    const sliceErrors = await readSliceErrors(root, kind, slice);
    // And its `policy.ts`, for the same two kinds and the same reason: the action imports from it.
    const slicePolicy = await followReexports(
      root,
      slice,
      await readSliceErrors(root, kind, slice, 'policy.ts'),
    );
    // Same reason again: whether `job`/`task` may assume the tenant-scoped shape is a fact about
    // THIS feature's own `entity.ts`/`repo.ts`, not a default the template gets to assume.
    const sliceEntity = await readSliceFile(root, kind, slice, 'entity.ts');
    const sliceRepo = await readSliceFile(root, kind, slice, 'repo.ts');
    // And which queue a job lands on: one THIS app's worker serves (`templates/job-queue.ts`).
    const jobQueue =
      kind === 'job' || kind === 'task'
        ? servedJobQueue((await loadAppConfig(root))?.jobs.queues)
        : undefined;
    // A feature's SECOND entity: `entity.ts` is another table's, so this one lands beside it.
    const sibling =
      kind === 'entity' &&
      featureFlag !== undefined &&
      (await holdsAnotherEntity(root, slice, name));
    const planFor = (planned: string) =>
      generate({
        kind,
        name: planned,
        ...(featureFlag === undefined ? {} : { feature: featureFlag }),
        ...(sliceErrors === undefined ? {} : { sliceErrors }),
        ...(slicePolicy === undefined ? {} : { slicePolicy }),
        ...(sliceEntity === undefined ? {} : { sliceEntity }),
        ...(sliceRepo === undefined ? {} : { sliceRepo }),
        ...(jobQueue === undefined ? {} : { jobQueue }),
        ...(at === undefined ? {} : { at }),
        ...(effect === undefined ? {} : { effect }),
        ...(app === DEFAULT_APP ? {} : { app }),
        ...(permission === undefined ? {} : { permission }),
        surface,
        live: flagBool(ctx.args, 'live'),
        admin: flagBool(ctx.args, 'admin'),
        locales,
        ...(catalogModule === undefined ? {} : { catalogModule }),
        ...(dbModule === undefined ? {} : { dbModule }),
        shell,
        sibling,
      });
    // A non-default locale's strings arrive marked, and a locale with no catalog yet is refused
    // with `x i18n add <locale>` — before a dry run answers, so it answers the same files.
    const files = await localiseCatalogs(root, planFor(name));
    // On the planned files, before a dry run answers or anything lands: a name whose type spelling
    // the emitted code also uses as a global is a slice that does not compile.
    refuseShadowedTypes(files, kind, name);
    // And one whose binding a planned file both imports and declares (`x g job job`).
    refuseShadowedValues(files, kind, name);
    // And a plural slice name that an `entity.ts` this run writes would pluralise again.
    refusePluralTable(files, kind, name, featureFlag, (path) =>
      existsSync(containedPath(root, path)),
    );
    // The caller's own invocation, EVERY flag it set included: without `--feature` the fix wrote
    // a second slice beside the one that conflicted.
    const flags = reproducedFlags(generateCommand.spec, ctx.args);
    const invocation = [invocationOf(ctx, 'g'), kind, quoteArg(name), ...flags].join(' ');
    // A module the API index would list under a name it already holds: refused before anything is
    // written, with the same run under a name that is free — re-planned and re-checked, so the
    // suggestion is never itself a conflict.
    const pathsOf = (planned: readonly GeneratedFile[]) => planned.map((file) => file.path);
    const held = await indexBindingFindings(root, pathsOf(files), '');
    let bindings: readonly Finding[] = [];
    if (held.length > 0) {
      let free = freeNames(kind, name, featureFlag).at(-1) ?? name;
      for (const candidate of freeNames(kind, name, featureFlag)) {
        if ((await indexBindingFindings(root, pathsOf(planFor(candidate)), '')).length > 0)
          continue;
        free = candidate;
        break;
      }
      const renamed = [invocationOf(ctx, 'g'), kind, quoteArg(free), ...flags].join(' ');
      bindings = held.map((finding) => ({ ...finding, fix: renamed }));
    }
    const force = flagBool(ctx.args, 'force');
    if (flagBool(ctx.args, 'dry-run')) {
      // The write plan, never the bare file list: what the real run would write, skip and refuse.
      const plan = await planWrites(root, files, force, invocation, name);
      const refused = [...plan.conflicts, ...bindings];
      // And the edits OUTSIDE the slice — role map, handle, API index, manifests, catalog index —
      // run for real against the plan held in memory: the same code, so the same list. A dry run
      // that named five new files while the run rewrote four the caller owns was no plan.
      const planned = new Map(
        files.flatMap((file) =>
          plan.written.includes(file.path) && typeof file.contents === 'string'
            ? [[file.path, file.contents] as const]
            : [],
        ),
      );
      const follow =
        refused.length > 0
          ? { edited: [], findings: [] }
          : await followUpEdits(
              root,
              plan.written,
              dbModule,
              plannedDisk(root, planned),
              writtenExercises(files, plan.written),
            );
      const findings = [...refused, ...follow.findings];
      const touched = refused.length === 0 ? [...plan.written, ...follow.edited] : [];
      // Re-projected after a real write, from the loaded app: named, since their bytes are not
      // knowable without the files on disk.
      // By the rule the run follows (`generate-refresh.ts`): files that cannot move a manifest
      // fact name no refresh, because the run will not load the app to make one.
      const refreshes =
        plan.written.length === 0 ||
        refused.length > 0 ||
        !(await manifestCanChange(root, [...plan.written, ...follow.edited], planned))
          ? []
          : [MANIFEST_FILENAME, 'openapi.json'].filter((file) =>
              existsSync(containedPath(root, file)),
            );
      return {
        ok: findings.length === 0,
        command: 'g',
        summary: msg('cli.generate.planned', { count: touched.length, kind, name }),
        data: {
          files: touched,
          // The subset that already exists and would be EDITED, never created.
          edits: follow.edited.filter((path) => existsSync(containedPath(root, path))),
          ...(refreshes.length === 0 ? {} : { refreshes }),
          dryRun: true,
        },
        lines: touched.map((file) => msg('cli.file.added', { path: file })),
        findings,
      };
    }
    const report =
      bindings.length > 0
        ? { written: [], conflicts: bindings }
        : await writeFiles(root, files, force, invocation, name);
    // The edits a generated primitive needs outside its own slice, performed rather than left as
    // findings (`generate-follow-ups.ts`). Before the manifest load below, so the projection sees
    // them all — a repo reading a table the handle lacks would not load at all.
    const follow = await followUpEdits(
      root,
      report.written,
      dbModule,
      appDisk(root),
      writtenExercises(files, report.written),
    );
    const edited = follow.edited;
    // Before the manifest reads a byte of it. Only what this run created: an edited file is its
    // author's, and a run that reformatted one would hand them a diff they never asked for.
    await formatWritten(root, report.written, ctx.runner);
    // Facts, not prose: every `x g` run leaves the route/action/entity/job/policy table current,
    // the same guarantee `x manifest` makes on its own — an agent reading it after `x g` never
    // sees a resource that exists on disk but not in the manifest.
    //
    // REFRESHED, never introduced. An app that has not run `x manifest` has no committed contract
    // to keep current, and writing one here hands the repo a generated file it never asked to
    // maintain — `x g island` in such an app created `x.manifest.json` out of nothing.
    let buildId: string | undefined;
    // A module that would not load is omitted from the registries, so a manifest written over a
    // partial load would replace the compatibility contract with a subset of the app. The scaffold
    // stays on disk — only the projection is withheld, and the load failures travel as findings.
    const loadFailures: Finding[] = [];
    // `openapi.json` rides with it (`writeAppArtifacts`): refreshing one contract and not the other
    // made this command's own output fail the `contract-diff` step.
    const artifacts: string[] = [];
    // And only when the run's files can move one of its facts: the load is the whole app, the one
    // step of a scaffold that grows with it, and an island, a test or a stylesheet moves nothing
    // it projects (`generate-refresh.ts`).
    if (
      report.written.length > 0 &&
      existsSync(containedPath(root, MANIFEST_FILENAME)) &&
      (await manifestCanChange(root, [...report.written, ...edited]))
    ) {
      const { manifest, findings } = await appManifest(root);
      if (findings.length === 0) {
        artifacts.push(
          ...(await writeAppArtifacts(root, manifest, { openapi: true, onlyExisting: true })),
        );
        buildId = manifest.buildId;
      } else loadFailures.push(...findings);
    }
    const findings = [...report.conflicts, ...follow.findings, ...loadFailures];
    // One list behind all three renderings. The manifest was printed as a `+` line while the count
    // beside it came from `report.written` alone, so `x g island` said "wrote 2 file(s)" over three
    // lines — and `--json` carried the shorter list, which is the drift `--json` exists to prevent.
    const written = [...report.written, ...edited, ...artifacts];
    // Named only over a clean run: with a finding, the finding's own `fix:` is the next command.
    const table = names(isEntityKind(kind) ? name : (featureFlag ?? name)).table;
    // `cronJob()` pins its schedule as `<kebab name>.schedule` (`templates/generate-cron-job.ts`).
    const schedule = kind === 'cron-job' ? `${kebab(name)}.schedule` : undefined;
    const next = findings.length === 0 ? nextSteps(report.written, edited, table, schedule) : [];
    return {
      ok: findings.length === 0,
      command: 'g',
      summary:
        next.length === 0
          ? msg('cli.generate.wrote', { count: written.length, kind, name })
          : msg('cli.generate.wroteNext', {
              count: written.length,
              kind,
              name,
              next: next.join(' && '),
            }),
      data: {
        files: written,
        ...(next.length === 0 ? {} : { next }),
        ...(buildId === undefined ? {} : { manifest: { buildId } }),
      },
      lines: written.map((path) => msg('cli.file.added', { path })),
      findings,
    };
  },
};

const isEntityKind = (kind: Generator): boolean => kind === 'entity' || kind === 'resource';

/**
 * What a run that declared a table owes before the app can read it, in the order it has to
 * happen — each one a command that runs as printed. `bunx x`, never a bare `x`: `bun install`
 * links the binary into `./node_modules/.bin` and nowhere on PATH.
 *
 * `bun install` leads when a manifest gained a workspace edge: the handle imports the entity from
 * the web workspace, and an edge only a manifest declares is not linked until the install runs.
 * `x db gen` then writes the migration AND `packages/db/schema/`, which the `drift` step holds.
 */
export function nextSteps(
  written: readonly string[],
  edited: readonly string[],
  table: string,
  /** A schedule this run declared (`x g cron-job`): fired now, so its first run is not its cron. */
  task?: string,
): readonly string[] {
  const fire = task === undefined ? [] : [`bunx x tasks run ${quoteArg(task)}`];
  if (!written.some(isEntityModule)) return fire;
  return [
    ...fire,
    ...(edited.some((path) => path.endsWith('package.json')) ? ['bun install'] : []),
    `bunx x db gen "create ${table}"`,
    'bunx x db migrate',
    // A page that mounts an island has a byte budget only a build can weigh — measured on `x new`'s
    // app (`RESOURCE_PAGE_BUDGET`), and an app that charges more per document is over it on this
    // run rather than on the next full gate. The step builds itself: the page is newer than the stats.
    ...(written.some((path) => path.endsWith('/page.tsx')) ? [MEASURE_PAGE] : []),
  ];
}

/**
 * The command that weighs a page against its budget. One command: `budgets` runs the static build
 * itself when the stats are older than the source, and a just-written page is (plan 101, 21).
 */
export const MEASURE_PAGE = 'bunx x verify --only budgets';

/** The frame `x new` writes: a resource's page renders inside it when the app has one. */
export const SHELL_MODULE = 'apps/web/shared/shell.tsx';

/**
 * The slice's `errors.ts`, for the two generators whose template throws from it. Only those two:
 * a route or an island names no slice, and the "feature" the fallback derives for them is a path
 * that exists nowhere — reading it would be answering a question nobody asked.
 */
async function readSliceErrors(
  root: string,
  kind: Generator,
  slice: string,
  name: 'errors.ts' | 'policy.ts' = 'errors.ts',
): Promise<string | undefined> {
  // A read imports its rule from `policy.ts` too (`can<Feature>Read`), and throws nothing of the
  // slice's — so `query` reads the policy and never the errors.
  const reads =
    kind === 'action' || kind === 'mutator' || (kind === 'query' && name === 'policy.ts');
  if (!reads) return undefined;
  const file = containedPath(root, `${slice}/${name}`);
  return existsSync(file) ? await Bun.file(file).text() : undefined;
}

/**
 * Whether the slice's `entity.ts` is there and readably declares only tables OTHER than `name`'s
 * (`generate-sibling.ts`). The same entity again — or one this cannot read — is the conflict it
 * always was (`--force` regenerates it); a different one is a second table for the feature, which
 * `--force` would have written OVER the first.
 */
async function holdsAnotherEntity(root: string, slice: string, name: string): Promise<boolean> {
  const file = containedPath(root, `${slice}/entity.ts`);
  return existsSync(file) && declaresOnlyOtherEntities(await Bun.file(file).text(), name);
}

/** The generators whose output depends on what the slice's `entity.ts` / `repo.ts` declare. */
const READS_SLICE: ReadonlySet<Generator> = new Set([
  'job',
  'task',
  'action',
  'mutator',
  'query',
  'backfill',
  'export-rows',
  'import-rows',
]);

/**
 * The slice's `entity.ts`/`repo.ts` as they stand on disk, absent when the generator's kind reads
 * neither or the file does not exist yet. `readSliceErrors`'s reason — whichever generator reads
 * it decides on THIS app's disk, not on a default the template assumes. `query` reads them for its
 * test alone: whether it may store a row is a fact about the entity an author may have reshaped.
 * Exported so a test can ask which kinds read the disk without running a whole generation.
 */
export async function readSliceFile(
  root: string,
  kind: Generator,
  slice: string,
  name: 'entity.ts' | 'repo.ts',
): Promise<string | undefined> {
  if (!READS_SLICE.has(kind)) return undefined;
  const file = containedPath(root, `${slice}/${name}`);
  return existsSync(file) ? await Bun.file(file).text() : undefined;
}
