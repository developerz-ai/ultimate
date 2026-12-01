// `x db gen`, on the framework's own engine. The app's registered entities diffed against what the
// migration files already declare, written as one reversible `.sql` plus the two sidecars the gate
// reads back — the snapshot the next generation diffs against, and the schema hash `drift` checks.

// why: `node:path` — Bun ships no path joiner of its own, and these paths are built, not opened.
import { join } from 'node:path';
import type {
  GeneratedMigration,
  Migration,
  SchemaDescription,
  UnrenderedDeclaration,
} from '@ultimat3/db';
import {
  DESTRUCTIVE_MARKER,
  declaredSchema,
  generateMigration,
  migrationForked,
  migrationSnapshotMissing,
  ROLLING_UNSAFE_MARKER,
  snapshotJson,
} from '@ultimat3/db';
import { migrationFork } from '@ultimat3/db/schema-dump';
import { registeredEntities } from '@ultimat3/entity';
import { describeQueries } from '@ultimat3/query';
import { loadApp } from './app-load';
import { replicaIdentityTables } from './db-subscribes';
import { reconcileSchemaHash, writeSchemaHash } from './drift';
import { hashFileName, MIGRATIONS_DIR, readMigrations, snapshotFileName } from './migrations';
import type { Finding } from './output';
import { settledDescriptions } from './redundant-indexes';
import { appRowSecurity, type RowSecurityWanted } from './row-security-wanted';

export interface GenerateMigrationOptions {
  readonly name: string;
  /** `x db gen "…" --allow-destructive`. A DROP whose `down` cannot restore the rows. */
  readonly allowDestructive?: boolean | undefined;
  /** `x db gen "…" --rolling-unsafe`. A drop never retired, for an app that stops before it starts. */
  readonly rollingUnsafe?: boolean | undefined;
  /**
   * `x db gen "…" --drop-redundant`. Each implicit index another already leads with
   * (`RegistryEntry.coveredIndexes`) is left out of the diff, so the follow-up drops it
   * concurrently. Never a default; once dropped, a plain run does not rebuild it.
   */
  readonly dropRedundant?: boolean | undefined;
  /**
   * `x db gen --merge-fork`, the fix `X_MIGRATION_FORKED` prints. Rewrites the newest sidecar to what
   * the merged chain builds, and goes on as any run does from there. No `.sql` is touched.
   */
  readonly mergeFork?: boolean | undefined;
  /** `database.rowSecurity` and the tenant columns. The app's own unless a test injects one. */
  readonly rowSecurity?: RowSecurityWanted | undefined;
}

/**
 * What this run actually did — five different things, and `--json` has to tell them apart. A
 * `hash-recorded` run wrote a file and generated no migration; reporting it as `generated` would
 * claim a migration nobody can apply, and reporting it as `unchanged` would hide the one write.
 * `fork-merged` is the same honesty for `--merge-fork`: a sidecar moved and no migration exists.
 */
export type GenerateOutcome =
  | 'generated'
  | 'hash-recorded'
  | 'fork-merged'
  | 'unchanged'
  | 'blocked';

export interface GeneratedFiles {
  readonly outcome: GenerateOutcome;
  /** Absent unless `outcome` is `generated` — the other three write no migration. */
  readonly migration?: GeneratedMigration | undefined;
  /** App-root-relative paths written, in write order. Empty when there was nothing to write. */
  readonly files: readonly string[];
  /** The tables `migration` creates, changes or drops, so a shared checkout can see whose they are. */
  readonly tables?: readonly string[] | undefined;
  /** The newest migration on disk once this run ended: what an empty diff was measured against. */
  readonly newest?: string | undefined;
  /** How many objects `--merge-fork` put right in the newest sidecar. Absent when it merged none. */
  readonly forkRepairs?: number | undefined;
  /** What the source hashes to, whenever this run was in a position to record it. */
  readonly schemaHash?: string | undefined;
  /**
   * Every declaration the generator could not write down, on EVERY branch that got as far as
   * running it — a `.default('draft')` the description carries no expression for is unrendered
   * whether or not this run had a diff to write. Required, not optional: a caller that forgets to
   * project it is a type error, which is the only reason the field was silent for as long as it
   * was.
   */
  readonly unrendered: readonly UnrenderedDeclaration[];
  /** Modules that would not load. Non-empty means nothing was generated. */
  readonly findings: readonly Finding[];
}

/**
 * The header every generated migration carries. It names the id rather than interpolating the
 * caller's own message: a `name` is free text from argv, and a newline in it would end the comment
 * and turn prose into SQL.
 *
 * A destructive `up` carries the marker `x verify` demands, written here rather than hand-added
 * later: the marker is part of the SQL the checksum covers, so a migration that earns it after it
 * has been applied is an edited migration and `X_MIGRATION_CONFLICT` — correctly — says so.
 */
export function migrationSql(migration: GeneratedMigration): string {
  return [
    `-- ${migration.id}`,
    "-- GENERATED by `x db gen` from the app's entities — do not edit.",
    '-- Editing an applied migration changes its checksum: X_MIGRATION_CONFLICT on the next apply.',
    ...(migration.destructive ? [DESTRUCTIVE_MARKER] : []),
    ...(migration.rollingUnsafe === true ? [ROLLING_UNSAFE_MARKER] : []),
    '',
    migration.up,
    '',
    '-- down',
    migration.down,
    '',
  ].join('\n');
}

/** Every table whose recorded shape differs between two snapshots, in name order. */
function tablesBetween(before: SchemaDescription, after: SchemaDescription): readonly string[] {
  const shape = (schema: SchemaDescription): Map<string, string> =>
    new Map(schema.tables.map((table) => [table.name, JSON.stringify(table)]));
  const was = shape(before);
  const now = shape(after);
  return [...new Set([...was.keys(), ...now.keys()])]
    .filter((name) => was.get(name) !== now.get(name))
    .sort();
}

interface SettledChain {
  readonly migrations: readonly Migration[];
  readonly files: readonly string[];
  readonly repairs: number;
}

/**
 * Before any diff: against a forked chain the diff is wrong in both directions, asking for a second
 * `create table` the replay refuses. Merging only rewrites a sidecar, which no checksum covers; a
 * collision has no such repair, so it is refused even under `--merge-fork`.
 */
async function settleFork(
  root: string,
  migrations: readonly Migration[],
  mergeFork: boolean,
): Promise<SettledChain> {
  const fork = migrationFork(migrations);
  if (fork === undefined) return { migrations, files: [], repairs: 0 };
  if (!mergeFork || fork.collisions.length > 0 || fork.unresolvedIndexes !== undefined) {
    throw migrationForked(fork);
  }
  const file = `${MIGRATIONS_DIR}/${snapshotFileName(fork.newest)}`;
  await Bun.write(join(root, file), snapshotJson(fork.merged));
  return {
    migrations: migrations.map((migration) =>
      migration.id === fork.newest ? { ...migration, snapshot: fork.merged } : migration,
    ),
    files: [file],
    repairs: fork.lost.length + fork.stale.length + (fork.staleIndexes?.length ?? 0),
  };
}

/**
 * Generation reads source and writes files; it never opens a database. The previous migration's
 * snapshot is what it diffs against (`declaredSchema`), so `x db gen` answers the same in CI, on a
 * laptop with no Postgres running, and against a database three migrations behind.
 *
 * An app that would not load generates nothing. `registeredEntities()` is the registry a failed
 * import leaves short, and a diff against a short registry is a migration that drops the tables
 * whose module happened to throw — the one destructive edit no `--allow-destructive` was asked for.
 */
export async function generateAppMigration(
  root: string,
  options: GenerateMigrationOptions,
): Promise<GeneratedFiles> {
  const app = await loadApp(root);
  if (app.findings.length > 0) {
    return { outcome: 'blocked', files: [], findings: app.findings, unrendered: [] };
  }

  const onDisk = await readMigrations(root);
  const settled = await settleFork(root, onDisk, options.mergeFork === true);
  const migrations = settled.migrations;
  const forkFields = settled.repairs === 0 ? {} : { forkRepairs: settled.repairs };
  const current = declaredSchema(migrations);
  // Refused, never defaulted to the empty schema: with nothing to diff against, every table the
  // database already holds looks new and the generated `up` is `create table` for all of them.
  if (current === undefined) {
    const newest = migrations[migrations.length - 1];
    const id = newest?.id ?? '';
    throw migrationSnapshotMissing(id, join(MIGRATIONS_DIR, snapshotFileName(id)));
  }

  const entities = settledDescriptions(
    registeredEntities(),
    migrations,
    options.dropRedundant === true,
  );
  // Read AFTER the findings check above, never before: a module that would not import leaves the
  // registry short, and every `subscribes:` name whose entity lives in that module would then look
  // like a typo. The refusal below is only sound over a whole registry.
  //
  // `describeQueries()` is the manifest's own source — `frameworkSources` copies this exact field
  // onto `QueryFact.subscribes` and changes nothing — so this is the manifest fact one hop earlier.
  // Building the manifest here would re-load the app and demand a `package.json`, which `x db gen`
  // has never needed: generation reads declarations and writes files.
  const replicaIdentityFull = replicaIdentityTables(
    describeQueries(),
    new Set(entities.map((entity) => entity.table)),
  );

  const migration = generateMigration({
    entities,
    current,
    name: options.name,
    replicaIdentityFull,
    rowSecurity: await (options.rowSecurity ?? appRowSecurity)(root),
    ...(options.allowDestructive === true ? { allowDestructive: true } : {}),
    ...(options.rollingUnsafe === true ? { rollingUnsafe: true } : {}),
  });
  // An empty diff writes no MIGRATION — one with no statement still takes a ledger row, a checksum
  // and a place in the apply order, a permanent record that nothing changed. It re-records the
  // sidecar instead, and that is what makes `X_DB_DRIFT`'s `fix:` a real instruction: the hash
  // covers every non-test file under `packages/db/src`, so editing a seed or a helper moves it with
  // no DDL behind it, and the command the error names used to write nothing at all.
  //
  // Nothing is masked, because of what has already been proved above: `loadApp` reported no
  // findings, so the registry is whole rather than short; `declaredSchema` returned a real snapshot
  // rather than `undefined`, so the diff had something to run against; and the emptiness is the
  // generator's OWN verdict — the same call, the same classifier — as the written path. A DDL
  // change that reaches here is a `generateMigration` that missed it, and the sidecar was never the
  // thing that caught that: an author following the fix simply stayed red with nothing left to run.
  if (migration.up.trim().length === 0) {
    const newest = migrations[migrations.length - 1];
    // No migration to record against, which in this branch means no entity is declared either —
    // a registry against zero migrations is `create table` for all of it, never an empty diff.
    if (newest === undefined) {
      return { outcome: 'unchanged', files: [], findings: [], unrendered: migration.unrendered };
    }
    const reconciled = await reconcileSchemaHash(root, newest.id);
    const hashFiles = reconciled.written ? [`${MIGRATIONS_DIR}/${hashFileName(newest.id)}`] : [];
    const quietOutcome = reconciled.written ? 'hash-recorded' : 'unchanged';
    return {
      outcome: settled.repairs > 0 ? 'fork-merged' : quietOutcome,
      schemaHash: reconciled.hash,
      files: [...settled.files, ...hashFiles],
      newest: newest.id,
      ...forkFields,
      findings: [],
      unrendered: migration.unrendered,
    };
  }

  // One migration, or two: a diff that also builds or drops indexes concurrently carries that step
  // as `followUp` — its own `.sql` marked `-- transaction: false`, its own sidecars, sorting right
  // after this one. Each file is a ledger row of its own; see `@ultimat3/db`'s `generate-steps.ts`.
  const steps = [migration, ...(migration.followUp === undefined ? [] : [migration.followUp])];
  const dir = join(root, MIGRATIONS_DIR);
  const files: string[] = [...settled.files];
  let schemaHash = '';
  for (const step of steps) {
    const sql = `${step.id}.sql`;
    const snapshot = snapshotFileName(step.id);
    await Bun.write(join(dir, sql), migrationSql(step));
    // `snapshotJson`, never `JSON.stringify`: the sidecar is the one migration artefact a
    // scaffolded app's `biome check .` reads, and its bytes carry their own trailing newline.
    await Bun.write(join(dir, snapshot), snapshotJson(step.snapshot));
    schemaHash = await writeSchemaHash(root, step.id);
    files.push(
      ...[sql, snapshot, hashFileName(step.id)].map((file) => `${MIGRATIONS_DIR}/${file}`),
    );
  }

  return {
    outcome: 'generated',
    migration,
    schemaHash,
    files,
    tables: tablesBetween(current, steps[steps.length - 1]?.snapshot ?? migration.snapshot),
    newest: steps[steps.length - 1]?.id ?? migration.id,
    ...forkFields,
    findings: [],
    unrendered: migration.unrendered,
  };
}

/**
 * The loss, on the human path. `-- UNRENDERED` in the emitted SQL is a comment, and a comment in a
 * file nobody opens is not a verdict — this is what `x db gen` PRINTS, so the count is read the
 * moment the migration is written rather than at the review that may not happen.
 *
 * Empty in, empty out: a header on every run marks none of them, the rule `unrenderedComment` and
 * `destructive.ts` both already state for their own markers.
 */
export function unrenderedLines(entries: readonly UnrenderedDeclaration[]): readonly string[] {
  if (entries.length === 0) return [];
  return [
    `  ${entries.length} declaration${entries.length === 1 ? '' : 's'} reached no SQL — this migration is smaller than the entities declare`,
    ...entries.flatMap((entry) => [
      `    ${entry.kind} on "${entry.table}"."${entry.name}": ${entry.cause}`,
      `      fix: ${entry.fix}`,
    ]),
  ];
}

/**
 * The same list under `--json`, field for field. Spread into plain objects because `data` is a
 * `JsonValue` and the payload has to carry the same facts the human lines do — a `--json` reader
 * that had to parse a rendered sentence back is the drift `renderHuman` exists to prevent.
 */
export function unrenderedJson(
  entries: readonly UnrenderedDeclaration[],
): readonly Record<string, string>[] {
  return entries.map((entry) => ({
    kind: entry.kind,
    table: entry.table,
    name: entry.name,
    cause: entry.cause,
    fix: entry.fix,
  }));
}
