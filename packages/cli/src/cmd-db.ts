// `x db gen|migrate|rollback|reset|seed|studio|branch|backfill|diagnostics|recount|status` — everything that touches the
// database. One subcommand per line and no fall-through: a word this file does not know is refused,
// never re-read as an argument to the last branch. `branch` is `cmd-db-branch.ts`, `diagnostics`
// is `db-diagnostics.ts`, `status` is `cmd-db-status.ts`, `rollback` is `cmd-db-rollback.ts`.
//
// Every subcommand here runs `@ultimat3/db`'s own engine, which is the engine `ROLE=migrate` runs
// (`serve.ts`): one `x_migrations` ledger, one checksum rule, one advisory lock, from a laptop to
// a release phase. Until 1.2.0 these shelled out to `bunx drizzle-kit` — a second engine with a
// second journal, declared in no `package.json` and fetched unpinned at run time.

// why: `node:fs/promises` for `rm` — `Bun.file().delete()` takes one file, and `x db reset` removes
// a directory tree. `node:path` for `join` — Bun exposes no path joiner.
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { NotImplementedError, resolveEnvironment } from '@ultimat3/core';
import { type DriftReport, driftError, migrationForked, withTransaction } from '@ultimat3/db';
import { migrationFork } from '@ultimat3/db/schema-dump';
import { postgresDriver } from '@ultimat3/entity';
import { requireAppRoot } from './app-root';
import { runBackfillCommand } from './cmd-db-backfill';
import { runBranchCommand } from './cmd-db-branch';
import { runRecountCommand } from './cmd-db-recount';
import { runRollbackCommand } from './cmd-db-rollback';
import { DB_SUBCOMMANDS, dbSpec } from './cmd-db-spec';
import { runDbStatus } from './cmd-db-status';
import type { CliCommand, CommandContext } from './command';
import { refuseAppliedEdits } from './db-applied-edits';
import { runDiagnostics } from './db-diagnostics';
import { stepFinding } from './db-finding';
import {
  generateAppMigration,
  requiredColumns,
  unrenderedJson,
  unrenderedLines,
} from './db-generate';
import { migratePass } from './db-migrate-pass';
import { layTemplate } from './db-reset-template';
import { schemaDumpLines } from './db-schema-dump';
import { afterWrittenMigration, refreshSchemaDump, schemaDumpJson } from './db-schema-refresh';
import type { SeedPassRow } from './db-seed';
import {
  discoverSeeds,
  parseSeedTierFlag,
  renderSeedTable,
  runSeeds,
  seedPassToJson,
  seedTotals,
  selectSeeds,
} from './db-seed';
import { runGeneratedSeed } from './db-seed-generate';
import { warnUnnamedRemoteSeed } from './db-seed-target';
import { holdDataDir } from './dev-data-dir-lock';
import { refuseBesideDev, refuseEmbeddedWriteBesideDev } from './dev-lock-live';
import { MissingSubcommandError, UnknownCommandError } from './errors';
import { type HeavyChild, withCheckoutLock } from './heavy';
import { withJobDriver } from './jobs-driver';
import { readsAsProduction } from './mcp-db-target';
import { msg } from './messages';
import { readMigrations } from './migrations';
import type { CommandResult, Finding } from './output';
import { findingFrom, renderFinding } from './output';
import type { ReaderOptions } from './output-findings';
import { fixForReader } from './output-findings';
import { flagBool, flagString } from './parse';
import { resolveServices } from './runtime-bindings';
import { checkSnapshotDrift } from './schema-drift';
import { recordDumpRewrite, schemaTouchedAt } from './schema-dump-drift-rewrite';

export { DB_SUBCOMMANDS } from './cmd-db-spec';

export const dbCommand: CliCommand = {
  spec: dbSpec,
  async run(ctx: CommandContext): Promise<CommandResult> {
    const root = requireAppRoot('db', ctx.cwd).dir;
    // No default, and no `?? 'migrate'` here either: `gen` writes a migration file and `reset`
    // drops the database, so "whatever the caller left out" is not a safe guess for any of the six.
    // The parser refuses a bare `x db`; this covers a `ParsedArgs` built by hand.
    const sub = ctx.args.subcommand;
    if (sub === undefined)
      throw new MissingSubcommandError({ command: 'db', known: DB_SUBCOMMANDS });
    const argument = ctx.args.positionals[0] ?? flagString(ctx.args, 'name');

    if (sub === 'gen') return runGen(ctx, root, argument ?? 'change');
    if (sub === 'migrate') return runMigrate(ctx, root, msg('cli.db.migrate.applied'));
    if (sub === 'rollback') return runRollbackCommand(ctx, root);
    if (sub === 'reset') return runReset(ctx, root);
    if (sub === 'seed') return runSeed(ctx, root);
    if (sub === 'backfill') return runBackfillCommand(ctx, root);
    if (sub === 'branch') return runBranchCommand(ctx, root);
    if (sub === 'diagnostics') return runDiagnostics(ctx, root);
    if (sub === 'recount') return runRecountCommand(ctx, root);
    if (sub === 'status') return runDbStatus(ctx, root);

    // Never a fall-through. This used to end `return runBranch(ctx, root, argument ?? 'preview')`,
    // so ANY subcommand the parser had not already refused was reinterpreted as a branch NAME and
    // cloned a database out of it. A word this command does not know is a refusal, not a guess.
    throw new UnknownCommandError({
      path: `db ${sub}`,
      known: DB_SUBCOMMANDS,
      // Help, and not the nearest name: `studio` is planned, and `branch`/`backfill` both need a
      // word this refusal does not have — a suggestion that refuses in turn is not a fix.
      suggestion: 'help db',
    });
  },
};

/**
 * Source in, files out — no database is opened, so this answers the same in CI and on a laptop
 * with nothing running. A diff that finds nothing writes no MIGRATION and still exits 0: "no
 * change" is an answer, and an empty migration would take a ledger row and a checksum forever. It
 * may still write the `.hash` sidecar `x verify`'s `drift` step reads, which is what makes
 * `X_DB_DRIFT`'s `fix:` — this command — a real instruction rather than a no-op.
 *
 * So there are THREE answers, not two, and `--json` carries `outcome` on every one: collapsing
 * `hash-recorded` into either neighbour tells the machine reading this output that a migration
 * exists when none does, or that nothing was written when the sidecar was.
 */
async function runGen(ctx: CommandContext, root: string, name: string): Promise<CommandResult> {
  // One at a time per checkout, from reading the newest sidecar to writing the dump. Two overlapping
  // runs each diffed the same sidecar and each wrote `create table` for every new entity: a chain
  // that cannot replay. The kernel drops the lock when its holder dies, so no stale file can wedge it.
  return withCheckoutLock({ name: 'db-gen', root, env: ctx.env }, NO_CHILD, () =>
    generateLocked(ctx, root, name),
  );
}

/** `x db gen` starts no process under the lock, so there is nothing to hand one. */
const NO_CHILD: HeavyChild = { env: {}, fds: [] };

async function generateLocked(
  ctx: CommandContext,
  root: string,
  name: string,
): Promise<CommandResult> {
  let generated: Awaited<ReturnType<typeof generateAppMigration>>;
  let unchecked: string | undefined;
  try {
    // First, and before any file is written: over an applied migration edited since, this command
    // rewrote the schema dump to match the edit and exited 0 (`db-applied-edits.ts`).
    unchecked = await refuseAppliedEdits(root, ctx.env);
    generated = await generateAppMigration(root, {
      name,
      allowDestructive: flagBool(ctx.args, 'allow-destructive'),
      rollingUnsafe: flagBool(ctx.args, 'rolling-unsafe'),
      mergeFork: flagBool(ctx.args, 'merge-fork'),
    });
  } catch (error) {
    return {
      ok: false,
      command: 'db',
      summary: msg('cli.db.gen.failed'),
      findings: [stepFinding(error, 'X_DB_GEN_FAILED')],
    };
  }
  // Loud on BOTH branches, and never an exit code. `x db gen` is the `fix:` on `X_DB_DRIFT` and on
  // four other shipped errors, so a run that exits 1 whenever the description carries a default
  // this build cannot project would make every one of those instructions unfollowable — the
  // `x i18n add fr` failure, repeated. The count is the verdict; the gate's own `drift` step is
  // where a red belongs, and it reads the same list to decide that `x db gen` is not the fix.
  const lost = [
    ...unrenderedLines(generated.unrendered),
    ...(unchecked === undefined ? [] : [msg('cli.db.gen.editsUnchecked', { reason: unchecked })]),
  ];
  // After the migration, from the migrations alone: the dump is what replaying them produces, so
  // it is rewritten on all three outcomes — `unchanged` included, which is what makes this
  // command the `fix:` on `X_SCHEMA_DUMP_DRIFT` when a framework table or a hand edit moved it.
  const dump = await refreshSchemaDump(root, ctx.env);
  const dumpFindings = dump.finding === undefined ? [] : [dump.finding];
  const migration = generated.migration;
  const newest = generated.newest;
  if (migration === undefined) {
    const newestLine =
      newest === undefined || generated.outcome === 'blocked'
        ? []
        : [msg('cli.db.gen.newest', { id: newest })];
    return {
      ok: generated.findings.length === 0 && dumpFindings.length === 0,
      command: 'db',
      // The sidecar path, never a bare id: `hash-recorded` writes exactly one, and it is the file
      // the `drift` step reads back.
      // `blocked` FIRST: the app did not load, so nothing was diffed, and every sentence below
      // it is a claim about a comparison that never ran. It read "entities and migrations agree"
      // over an exit 1.
      summary:
        generated.outcome === 'blocked'
          ? msg('cli.db.gen.blocked', { count: generated.findings.length })
          : generated.outcome === 'fork-merged'
            ? msg('cli.db.gen.forkMerged', {
                count: generated.forkRepairs ?? 0,
                id: newest ?? '',
              })
            : generated.outcome === 'hash-recorded'
              ? msg('cli.db.gen.recorded', { file: generated.files[0] ?? '' })
              : dump.status === 'written'
                ? msg('cli.db.gen.dumped', {
                    count: dump.written.length + dump.removed.length,
                    newest: newest ?? msg('cli.db.status.none'),
                  })
                : msg('cli.db.gen.unchanged'),
      findings: [...generated.findings, ...dumpFindings],
      // `files` is what this command WROTE, so the empty array here was a false claim.
      lines: [
        ...generated.files.map((file) => `  ${file}`),
        ...schemaDumpLines(dump),
        ...newestLine,
        ...lost,
      ],
      data: {
        outcome: generated.outcome,
        migration: null,
        newest: newest ?? null,
        forkRepairs: generated.forkRepairs ?? 0,
        files: [...generated.files],
        schemaHash: generated.schemaHash ?? null,
        unrendered: unrenderedJson(generated.unrendered),
        schemaDump: schemaDumpJson(dump),
      },
    };
  }
  const tables = generated.tables ?? [];
  // Every migration written, never the first alone: the follow-up is a file to apply too.
  const followUp = migration.followUp?.id;
  const required = requiredColumns(migration);
  const written = (): string =>
    followUp === undefined
      ? tables.length === 0
        ? msg('cli.db.gen.written', { id: migration.id })
        : msg('cli.db.gen.writtenTables', { id: migration.id, tables: tables.join(', ') })
      : tables.length === 0
        ? msg('cli.db.gen.writtenPair', { id: migration.id, followUp })
        : msg('cli.db.gen.writtenPairTables', {
            id: migration.id,
            followUp,
            tables: tables.join(', '),
          });
  return {
    ok: dumpFindings.length === 0,
    command: 'db',
    summary:
      dumpFindings.length > 0
        ? msg('cli.db.gen.writtenDumpFailed', {
            id: followUp === undefined ? migration.id : `${migration.id} and ${followUp}`,
          })
        : written(),
    // Exit 1 with a migration on disk: the finding has to say so, or the next move is a duplicate.
    findings: dumpFindings.map((finding) => afterWrittenMigration(finding, migration.id)),
    lines: [
      ...generated.files.map((file) => `  ${file}`),
      ...schemaDumpLines(dump),
      ...required.map((each) => msg('cli.db.gen.required', each)),
      ...lost,
    ],
    data: {
      outcome: generated.outcome,
      migration: migration.id,
      // The `-- transaction: false` step written beside it, when the diff needed one.
      followUp: migration.followUp?.id ?? null,
      name: migration.name,
      tables: [...tables],
      newest: newest ?? migration.id,
      forkRepairs: generated.forkRepairs ?? 0,
      files: [...generated.files],
      schemaHash: generated.schemaHash ?? null,
      required: required.map((each) => ({ ...each })),
      unrendered: unrenderedJson(generated.unrendered),
      schemaDump: schemaDumpJson(dump),
    },
  };
}

/**
 * The post-migrate report, rendered. Through `driftError` rather than a second literal: the
 * three-line `X_DB_DRIFT` output is pinned by the framework contract, and this command must not be
 * where a copy of it drifts from the one `x verify` prints.
 */
export const driftFindings = (report: DriftReport): readonly Finding[] =>
  report.differences.map((difference) => findingFrom(driftError(difference)));

/**
 * What the entities declare and no migration records: "✓ migrations applied" over one of these was
 * read as "the database has my column". Advice on `main`, so the verdict stays the pass's own. Not
 * asked in production, where this command is a release step over the migrations an image ships.
 */
const entitiesAhead = (ctx: CommandContext, root: string): Promise<readonly Finding[]> =>
  readsAsProduction(ctx.env) ? Promise.resolve([]) : checkSnapshotDrift(root);

/** A finding as plain lines: these skip the printer that spells `x` as its reader runs it. */
const advice = (finding: Finding, reader?: ReaderOptions): readonly string[] =>
  renderFinding({ ...finding, fix: fixForReader(finding.fix, reader) }, '  ').split('\n');

/**
 * `runMigrations` is `serve.ts`'s, unchanged and unwrapped: the developer applying a migration and
 * the release-phase container applying it run the same function, over the same file list, through
 * the same ledger, and verify the same post-condition — the live schema against that ledger. A
 * database that migrated cleanly and still disagrees is the failure this command exists to
 * surface, and only a check that opened the connection can see it.
 *
 * The *source* half — an entity edited with no migration generated — is `x verify`'s `drift` step.
 * Here it is `entitiesAhead`: that step's own finding, said beside the verdict and never part of it.
 */
async function runMigrate(
  ctx: CommandContext,
  root: string,
  summary: string,
): Promise<CommandResult> {
  try {
    // Before anything is applied: a forked chain either stops halfway through a replay or finishes
    // and reports its own table as drift, and neither result says what happened.
    const fork = migrationFork(await readMigrations(root));
    if (fork !== undefined) throw migrationForked(fork);
    // Applied here, or by the `x dev` that holds the embedded database (`db-migrate-pass.ts`).
    const pass = await migratePass(root, ctx.env);
    // A hand-written or pulled migration reaches the dump here, with no `x db gen` in between.
    const touchedAt = schemaTouchedAt(root);
    const dump = await refreshSchemaDump(root, ctx.env);
    // Under a gate's step, which `drift` follows: the gate says what this repaired.
    await recordDumpRewrite(root, ctx.env, dump, touchedAt);
    // The half a snapshot cannot hold: a trigger, function, view, type or sequence this database
    // carries and no migration creates. Asked only when the replay produced a catalog to ask
    // against — without one there is nothing that says what the migrations create.
    const objects = dump.catalog === undefined ? [] : await pass.objects(dump.catalog);
    const findings = [
      ...driftFindings(pass.drift),
      ...objects.map((difference) => findingFrom(driftError(difference))),
      ...(dump.finding === undefined ? [] : [dump.finding]),
    ];
    const ahead = await entitiesAhead(ctx, root);
    return {
      ok: findings.length === 0,
      command: 'db',
      summary,
      findings,
      lines: [...schemaDumpLines(dump), ...ahead.flatMap((finding) => advice(finding, ctx.reader))],
      data: {
        applied: [...pass.applied],
        skipped: pass.skipped,
        appVersion: pass.appVersion,
        durationMs: pass.durationMs,
        schemaDump: schemaDumpJson(dump),
        ahead: ahead.map(({ code, cause, fix }) => ({ code, cause, fix })),
      },
    };
  } catch (error) {
    return {
      ok: false,
      command: 'db',
      summary: msg('cli.db.migrate.failed'),
      findings: [stepFinding(error, 'X_DB_MIGRATE_FAILED')],
    };
  }
}

/**
 * Embedded only: `rm -rf` against a database this process does not own is not a reset, it is an
 * outage. The data directory goes before the migrator starts, so the run that follows is a fresh
 * database rather than a re-apply over a live one — laid down from the migrated template when one
 * can be had, its ledger already full, else an empty one the migrator fills.
 */
async function runReset(ctx: CommandContext, root: string): Promise<CommandResult> {
  const services = resolveServices(root, ctx.env);
  if (services.db.mode === 'external') {
    throw new NotImplementedError({
      // The usual way here is an EXPORTED `DATABASE_URL` (an integration suite's Postgres) that
      // the shell handed down, so the variable is named and the embedded reset is one command (#674).
      cause:
        'DATABASE_URL is set, so x db reset would target an external Postgres — dropping a database this process does not own is not implemented in this build',
      fix: 'env -u DATABASE_URL x db reset   # resets the embedded database instead — or drop and recreate the external one yourself, then run: x db migrate',
    });
  }
  // A running `x dev` has this directory open: deleting it under a live embedded Postgres is data
  // loss mid-write, not a reset. The dev lock is the one fact that says someone holds it.
  await refuseBesideDev(services.stateDir);
  const dataDir = join(services.stateDir, 'pgdata');
  // And so has any other command, and an MCP session between two calls: each is waited for, or its
  // close would write into the directory laid down below.
  const hold = await holdDataDir(dataDir);
  try {
    await rm(dataDir, { recursive: true, force: true });
    // From the migrated template when it can be had (`db-reset-template.ts`); the migrate below runs
    // either way, so a template that could not be laid down costs time, never a different database.
    await layTemplate(root, dataDir);
  } finally {
    hold.release();
  }
  return runMigrate(ctx, root, msg('cli.db.reset.done'));
}

/**
 * `x db seed [<name>]` — the fixture graph, applied and replayable.
 *
 * The environment is resolved BEFORE anything is imported or connected: a run this environment does
 * not take must refuse without having opened a connection to the database it was refusing to write
 * to. `selectSeeds` asks the same question a second time, on the seeds themselves, because seeding
 * is the one irreversible thing this command does (`db-seed.ts`).
 *
 * `withJobDriver` is the boot, though nothing here claims a job: it is the CLI's one answer to
 * "which database is this command talking to", and it also puts a real queue behind any
 * `handle.enqueue()` a seeded write triggers. A second boot path would be a second answer.
 */
async function runSeed(ctx: CommandContext, root: string): Promise<CommandResult> {
  if (flagBool(ctx.args, 'generate')) return runGeneratedSeed(ctx, root);
  const environment = resolveEnvironment({ env: ctx.env });
  const requested = parseSeedTierFlag(
    flagString(ctx.args, 'tier') ?? ctx.env['ULTIMATE_SEED_TIER'],
  );
  const name = ctx.args.positionals[0] ?? flagString(ctx.args, 'name');
  const dryRun = flagBool(ctx.args, 'dry-run');
  const discovery = await discoverSeeds(root);
  const chosen = selectSeeds({
    discovered: discovery.seeds,
    ...(name === undefined ? {} : { name }),
    environment,
    requested,
  });
  if (chosen.length === 0) {
    return {
      // A seed module that would not import may hold the seed that was asked for.
      ok: discovery.findings.length === 0,
      command: 'db',
      summary: msg('cli.db.seed.none'),
      findings: discovery.findings,
      data: seedPassToJson([]),
    };
  }
  // A seed writes through this command's own boot: beside an `x dev` holding the embedded
  // database that is a second PGlite writer, whose rows the holder's next write replaces.
  await refuseEmbeddedWriteBesideDev(root, ctx.env, [
    'db',
    'seed',
    ...(name === undefined ? [] : [name]),
  ]);
  if (!dryRun) warnUnnamedRemoteSeed(ctx.env, resolveServices(root, ctx.env).db);
  return withJobDriver(root, ctx, async () => {
    const rows = await runSeeds({
      seeds: chosen,
      driver: postgresDriver(),
      dryRun,
      env: ctx.env,
      // One transaction per seed, so a seed that throws takes only its own rows with it.
      transaction: (work) => withTransaction(() => work()),
    });
    return seedPassResult(rows, dryRun, discovery.findings);
  });
}

function seedPassResult(
  rows: readonly SeedPassRow[],
  dryRun: boolean,
  findings: readonly Finding[],
): CommandResult {
  const totals = seedTotals(rows);
  const failures = rows.flatMap((row) => (row.finding === null ? [] : [row.finding]));
  return {
    ok: failures.length === 0 && findings.length === 0,
    command: 'db',
    summary:
      totals.failed > 0
        ? msg('cli.db.seed.failed', { failed: totals.failed, count: rows.length })
        : dryRun
          ? msg('cli.db.seed.dryRun', { count: rows.length })
          : msg('cli.db.seed.done', {
              count: rows.length,
              inserted: totals.inserted,
              updated: totals.updated,
              skipped: totals.skipped,
            }),
    findings: [...failures, ...findings],
    lines: renderSeedTable(rows).map((line) => `  ${line}`),
    data: seedPassToJson(rows),
  };
}
