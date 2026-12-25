// One `x db migrate` pass and who applies it: this process through `serve.ts`'s `runMigrations`,
// or — beside a live `x dev` holding the embedded database — that process, asked over `/_x`.
// PGlite takes no lock of its own: a second opener's tables are gone at the holder's next write.

import type { DriftDifference, DriftReport } from '@ultimat3/db';
import type { CatalogDescription } from '@ultimat3/db/schema-dump';
import { unexpectedObjects } from '@ultimat3/db/schema-dump';
import { migrateThroughDev, type PostJson } from './db-migrate-through-dev';
import { liveObjectDrift } from './db-object-drift';
import type { DevLock } from './dev-lock-file';
import { besideDev } from './dev-lock-live';
import { resolveServices } from './runtime-bindings';
import { runMigrations } from './serve';

type Env = Readonly<Record<string, string | undefined>>;

export interface MigratePass {
  readonly applied: readonly string[];
  readonly skipped: number;
  readonly appVersion: string;
  readonly durationMs: number;
  /** The live schema against the ledger, after the apply. */
  readonly drift: DriftReport;
  /** What the live database holds that `expected` (the replayed migrations) does not create. */
  objects(expected: CatalogDescription): Promise<readonly DriftDifference[]>;
}

export async function migratePass(root: string, env: Env, post?: PostJson): Promise<MigratePass> {
  const services = resolveServices(root, env);
  const ask = async (holder: DevLock): Promise<MigratePass> => {
    const { drift, catalog, storage, ...report } = await migrateThroughDev(
      holder,
      services.stateDir,
      post,
    );
    return {
      ...report,
      drift: { ok: drift.length === 0, differences: drift },
      objects: async (expected) => [...unexpectedObjects(catalog, expected), ...storage],
    };
  };
  const own = async (): Promise<MigratePass> => {
    const { report, drift } = await runMigrations({ root, env });
    return {
      applied: report.applied.map((entry) => entry.id),
      skipped: report.skipped.length,
      appVersion: report.appVersion,
      durationMs: report.durationMs,
      drift,
      // A second open: an `x dev` that waited for the first has the directory by now, and answers
      // with a pass that has nothing left to apply.
      objects: (expected) =>
        besideDev(services, {
          ask: async (holder) => (await ask(holder)).objects(expected),
          own: () => liveObjectDrift(root, env, expected),
        }),
    };
  };
  return besideDev(services, { ask, own });
}
