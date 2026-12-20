// The hop's schema dump: the release a hop installs may add framework tables (32.1.0's
// `x_webhook_*`), and `packages/db/schema/` must hold them in that hop's diff, not the next one's
// (#1807). Written by the INSTALLED CLI's `refreshSchemaDump` — its framework tables are the
// target's — and only the dump: no migration is generated, whatever the entities say.

// why: Bun has no directory probe — `Bun.file().exists()` answers about a file.
import { existsSync } from 'node:fs';
// why: Bun ships no path joiner.
import { join } from 'node:path';
import { t } from '@ultimat3/schema';
import { SCHEMA_DUMP_DIR } from './db-schema-dump';
import type { Runner } from './exec';
import { execOutput } from './exec';
import { MIGRATIONS_DIR } from './migrations';
import { quoteArg } from './shell-quote';
import { documentIn } from './upgrade-document';
import type { GateFinding } from './upgrade-gate';

export interface HopSchemaDump {
  /** `refreshSchemaDump`'s status, or `unread` when the installed CLI answered nothing readable. */
  readonly status: 'written' | 'unchanged' | 'skipped' | 'failed' | 'unread';
  /** App-root-relative paths the refresh wrote or created: they belong in this hop's commit. */
  readonly written: readonly string[];
  readonly removed: readonly string[];
  /** Why it failed or went unread; the `drift` step says the same of a dump left stale. */
  readonly finding?: GateFinding;
}

/** The package the script asks: the app's installed CLI. A test passes a path to this source. */
const INSTALLED = '@ultimat3/cli';

/**
 * One JSON line on stdout, the shape `DOCUMENT` reads; run with the app root as its cwd. One line
 * of statements, so the same text pastes into a `fix:` as the dump-only refresh.
 */
export const schemaDumpScript = (from: string = INSTALLED): string =>
  [
    `const { refreshSchemaDump } = await import(${JSON.stringify(from)});`,
    'const r = await refreshSchemaDump(process.cwd());',
    'const finding = r.finding === undefined ? {} : { finding: { code: r.finding.code, cause: r.finding.cause, fix: r.finding.fix } };',
    'console.log(JSON.stringify({ schemaDump: { status: r.status, written: r.written, removed: r.removed, ...finding } }));',
  ].join(' ');

const FINDING = t.object({ code: t.string, cause: t.string, fix: t.string });
const DOCUMENT = t.object({
  schemaDump: t.object({
    status: t.enum(['written', 'unchanged', 'skipped', 'failed']),
    written: t.array(t.string),
    removed: t.array(t.string),
    finding: t.optional(FINDING),
  }),
});

/** Owed where `refreshSchemaDump` would not skip: a migrations directory, or a dump already kept. */
const owesDump = (root: string): boolean =>
  existsSync(join(root, MIGRATIONS_DIR)) || existsSync(join(root, SCHEMA_DUMP_DIR));

/** The refresh, by the installed CLI in `root`; undefined for an app that keeps no schema. */
export async function refreshHopSchemaDump(
  runner: Runner,
  root: string,
  onStart: () => void = () => undefined,
): Promise<HopSchemaDump | undefined> {
  if (!owesDump(root)) return undefined;
  onStart();
  const result = await runner([process.execPath, '--eval', schemaDumpScript()], { cwd: root });
  const parsed = DOCUMENT.safeParse(documentIn(result.stdout));
  if (result.ok && parsed.issues === undefined) {
    return (parsed.value as { readonly schemaDump: HopSchemaDump }).schemaDump;
  }
  return {
    status: 'unread',
    written: [],
    removed: [],
    finding: {
      code: 'X_SCHEMA_DUMP_DRIFT',
      cause: `the installed CLI's schema dump refresh exited ${String(result.code)} with no report, so ${SCHEMA_DUMP_DIR} may still lack a table this release added: ${execOutput(result).slice(-800) || 'no output'}`,
      // Dump only, as the hop does: `x db gen` would also write a migration for any entity edit.
      fix: `bun --eval ${quoteArg(schemaDumpScript())}   # in the app root: rewrites ${SCHEMA_DUMP_DIR} from the migrations and this release alone, no migration generated; commit it with the hop`,
    },
  };
}
