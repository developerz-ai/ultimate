// Single responsibility: what an `x db reset` or `x db migrate` tells the gate it ran under about the
// schema dump. Both rewrite `packages/db/schema/` to what the migrations produce, and an app's e2e
// step runs one before `drift` reads that directory: a stale dump was repaired unseen, and green.
//
// So the command leaves a record of what it rewrote, and the step that ran it warns. A record, not a
// comparison of the directory before and after: that cannot tell the reset's write from a person's.
// A warning, not a finding: such an app is green, and refusing it is X_BREAKING_ON_MAIN.

// why: Bun ships no recursive synchronous listing, no stat of a directory and no directory removal.
import { readdirSync, rmdirSync, statSync } from 'node:fs';
// why: Bun ships no path joiner.
import { join } from 'node:path';
import type { Infer } from '@ultimat3/schema';
import { parse, t } from '@ultimat3/schema';
import { SCHEMA_DUMP_DIR, type SchemaDumpWrite } from './db-schema-dump';
import { MIGRATIONS_DIR } from './migrations';
import { STEP_TAG_ENV } from './verify-tagged';

const RECORDS_DIR = '.x/dump-rewrites';

/** `<step>@<run>`, as `runVerify` spells it. It names a file, so nothing else is one. */
const STEP_TAG = /^[a-z0-9-]+@[0-9a-f]{8}$/;

const recordSchema = t.object({
  files: t.array(t.string),
  /** `schemaTouchedAt` before the rewrite. */
  touchedAt: t.number,
});

const recordPath = (root: string, tag: string): string => join(root, RECORDS_DIR, `${tag}.json`);

/**
 * When the app's migrations or its dump last changed, in epoch ms; 0 with neither. Directories
 * count: a deleted file leaves no time of its own.
 */
export function schemaTouchedAt(root: string): number {
  let newest = 0;
  for (const dir of [join(root, MIGRATIONS_DIR), join(root, SCHEMA_DUMP_DIR)]) {
    let paths: readonly string[];
    try {
      paths = readdirSync(dir, { recursive: true, encoding: 'utf8' });
    } catch {
      continue; // Not there: nothing in it changed.
    }
    for (const path of [dir, ...paths.map((one) => join(dir, one))]) {
      newest = Math.max(newest, statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0);
    }
  }
  return newest;
}

/**
 * Leave the record, when a gate's step started this command and something was rewritten. The LAST
 * word of the tag is the gate that ran it: one inside another carries both. `touchedAt` is
 * `schemaTouchedAt(root)`, read before the rewrite.
 */
export async function recordDumpRewrite(
  root: string,
  env: Readonly<Record<string, string | undefined>>,
  write: Pick<SchemaDumpWrite, 'written' | 'removed'>,
  touchedAt: number,
): Promise<void> {
  const tag = env[STEP_TAG_ENV]?.split(' ').at(-1) ?? '';
  const files = [...write.written, ...write.removed];
  if (files.length === 0 || !STEP_TAG.test(tag)) return;
  const record: Infer<typeof recordSchema> = { files, touchedAt };
  await Bun.write(recordPath(root, tag), JSON.stringify(record));
}

const NAMES_SHOWN = 3;

/**
 * The step's warnings, and the record gone. None when the migrations or the dump changed after
 * `startedAt`, the run's own start: somebody is working on the schema, and the next run judges it.
 */
export async function takeDumpRewrite(
  root: string,
  tag: string,
  startedAt: number,
): Promise<readonly string[]> {
  const file = Bun.file(recordPath(root, tag));
  if (!(await file.exists())) return [];
  const text = await file.text();
  await file.delete();
  try {
    rmdirSync(join(root, RECORDS_DIR));
  } catch {
    // Another gate's record is in it.
  }
  let record: Infer<typeof recordSchema>;
  try {
    record = parse(recordSchema, JSON.parse(text));
  } catch {
    return []; // Cut short by a command killed as it wrote: that step is red already.
  }
  if (record.touchedAt >= startedAt) return [];
  const { files } = record;
  const more = files.length - NAMES_SHOWN;
  const names = `${files.slice(0, NAMES_SHOWN).join(', ')}${more > 0 ? ` and ${String(more)} more` : ''}`;
  return [
    `X_SCHEMA_DUMP_DRIFT ${SCHEMA_DUMP_DIR}: the schema dump was not what the migrations produce (${names}). An x db command this step ran rewrote it, so drift does not refuse it — fix: x db gen   # then commit ${SCHEMA_DUMP_DIR}`,
  ];
}
