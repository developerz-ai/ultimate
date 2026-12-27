// A dump the gate's own `x db reset` rewrote before `drift` could judge it is said on the step that
// ran it, and never refused: driven through the real runner and the real command.
// slow: a rewritten dump is judged through the real gate with a real `x db reset` as its child, each case over an embedded database of its own.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// why: Bun ships no way to set an mtime, no synchronous read and no directory listing.
import { existsSync, readdirSync, readFileSync, statSync, utimesSync } from 'node:fs';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { entity, uuid } from '@ultimat3/entity';
import { tempTrees } from '@ultimat3/testing';
// Its own entry point, not the barrel: see `cmd-db.test.ts`.
import { isolateEntityRegistry } from '@ultimat3/testing/registry-isolation';
import { REQUIRED_BUN } from './app-root';
import { dbCommand } from './cmd-db';
import { exec } from './exec';
import type { StepResult } from './output';
import { parseArgs } from './parse';
import { SPECS } from './registry';
import { recordDumpRewrite, schemaTouchedAt, takeDumpRewrite } from './schema-dump-drift-rewrite';
import { runVerify } from './verify-run';
import type { VerifyStep } from './verify-step';

const trees = tempTrees();
afterAll(() => trees.dispose());

const TABLE = 'packages/db/schema/04_tables/notes.sql';
const MIGRATIONS = 'packages/db/migrations';
const BIN = join(import.meta.dir, 'bin.ts');

/** Every file under `packages/db` as a checkout leaves it: older than any gate that reads it. */
const settle = (root: string): void => {
  const past = new Date(Date.UTC(2020, 0, 1));
  const dir = join(root, 'packages/db');
  for (const path of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
    utimesSync(join(dir, path), past, past);
  }
  utimesSync(dir, past, past);
};

/** An app with one generated migration and the dump that is right for it, older than the gate. */
async function app(): Promise<string> {
  const root = trees.make('dump-rewrite-');
  await Bun.write(join(root, 'app.config.ts'), "export const config = { name: 'dumped' };\n");
  await Bun.write(join(root, 'apps/web/shared/app-name.ts'), "export const APP_NAME = 'dumped';\n");
  const restore = isolateEntityRegistry();
  try {
    entity('notes', { columns: { id: uuid().primaryKey() } });
    const args = parseArgs(['db', 'gen', 'initial'], SPECS);
    const gen = { args, cwd: root, runner: exec, env: {}, bunVersion: REQUIRED_BUN };
    expect((await dbCommand.run(gen)).ok).toBe(true);
  } finally {
    restore();
  }
  settle(root);
  return root;
}

const stale = async (root: string, file = TABLE): Promise<void> => {
  await Bun.write(join(root, file), `${readFileSync(join(root, file), 'utf8')}-- stale\n`);
  settle(root);
};

/** A gate whose one step does what the e2e harness does: `x db reset`, as a child of its runner. */
const gate = async (root: string, first?: () => Promise<void>): Promise<StepResult> => {
  const step: VerifyStep = {
    name: 'e2e',
    summary: 'resets the database, as the e2e harness does',
    run: async (ctx) => {
      await first?.();
      const env = { ULTIMATE_STATE_DIR: join(root, '.x/e2e'), DATABASE_URL: undefined };
      const reset = await ctx.runner(['bun', BIN, 'db', 'reset', '--json'], { cwd: root, env });
      expect(reset.stdout).toContain('"ok":true');
      return { ok: true, findings: [] };
    },
  };
  const result = await runVerify([step], { root, runner: exec, env: {} });
  const [only] = result.steps ?? [];
  if (only === undefined) return expect.unreachable('the gate reported no step');
  expect(result.exitCode).toBe(0);
  return only;
};

describe('the dump an e2e reset rewrote', () => {
  let root = '';
  beforeAll(async () => {
    root = await app();
  }, 60_000);

  test('a stale one is a warning naming the file and the command, on a green step', async () => {
    await stale(root);
    const step = await gate(root);
    expect(step.ok).toBe(true);
    expect(step.findings).toEqual([]);
    expect(step.warnings).toHaveLength(1);
    expect(step.warnings?.[0]).toStartWith('X_SCHEMA_DUMP_DRIFT packages/db/schema: ');
    expect(step.warnings?.[0]).toContain(TABLE);
    expect(step.warnings?.[0]).toContain('— fix: x db gen');
    // As before this check: the dump is right on disk once the reset has run.
    expect(readFileSync(join(root, TABLE), 'utf8')).not.toContain('stale');
    expect(existsSync(join(root, '.x/dump-rewrites'))).toBe(false);
  }, 60_000);

  test('a right one says nothing', async () => {
    settle(root);
    expect((await gate(root)).warnings).toBeUndefined();
  }, 60_000);

  test('one whose migrations somebody is editing while the gate runs says nothing', async () => {
    await stale(root);
    const [migration = ''] = readdirSync(join(root, MIGRATIONS)).filter((f) => f.endsWith('.sql'));
    const step = await gate(root, async () => {
      const path = join(root, MIGRATIONS, migration);
      await Bun.write(path, readFileSync(path, 'utf8'));
    });
    expect(step.warnings).toBeUndefined();
    // Not a vacuous pass: the reset did rewrite the stale file.
    expect(readFileSync(join(root, TABLE), 'utf8')).not.toContain('stale');
  }, 60_000);
});

describe('the record between the reset and the gate', () => {
  const REWRITE = { written: [TABLE], removed: [] };
  const NOTHING = { written: [], removed: [] };
  const TAG = 'e2e@0123abcd';
  const env = { ULTIMATE_VERIFY_STEP: TAG };
  const long = Array.from({ length: 5 }, (_, at) => `packages/db/schema/04_tables/t${at}.sql`);

  test('read once, by the run and the step it was written under', async () => {
    const root = trees.make('dump-record-');
    await recordDumpRewrite(root, env, REWRITE, 5);
    expect(await takeDumpRewrite(root, 'e2e@ffffffff', 10)).toEqual([]);
    expect(await takeDumpRewrite(root, 'live@0123abcd', 10)).toEqual([]);
    expect(await takeDumpRewrite(root, TAG, 10)).toHaveLength(1);
    expect(await takeDumpRewrite(root, TAG, 10)).toEqual([]);
  });

  test('a later reset of the same step that changed nothing does not take it back', async () => {
    const root = trees.make('dump-record-');
    await recordDumpRewrite(root, env, REWRITE, 5);
    await recordDumpRewrite(root, env, NOTHING, 5);
    expect(await takeDumpRewrite(root, TAG, 10)).toHaveLength(1);
  });

  test('outside a gate, or under a tag no gate writes, nothing is recorded', async () => {
    const root = trees.make('dump-record-');
    for (const tag of [undefined, '', 'x-upgrade-12', '../../../etc@0123abcd', 'e2e@nothex']) {
      await recordDumpRewrite(root, { ULTIMATE_VERIFY_STEP: tag }, REWRITE, 5);
    }
    expect(existsSync(join(root, '.x'))).toBe(false);
  });

  test('under two gates, one inside the other, the inner one is told', async () => {
    const root = trees.make('dump-record-');
    await recordDumpRewrite(root, { ULTIMATE_VERIFY_STEP: `unit@aaaaaaaa ${TAG}` }, REWRITE, 5);
    expect(await takeDumpRewrite(root, 'unit@aaaaaaaa', 10)).toEqual([]);
    expect(await takeDumpRewrite(root, TAG, 10)).toHaveLength(1);
  });

  test('a schema file changed since the run began says nothing, and the record is gone', async () => {
    const root = trees.make('dump-record-');
    await recordDumpRewrite(root, env, REWRITE, 10);
    expect(await takeDumpRewrite(root, TAG, 10)).toEqual([]);
    expect(existsSync(join(root, '.x/dump-rewrites'))).toBe(false);
  });

  test('the newest change counts, in the migrations and in the dump, a deletion included', async () => {
    const root = trees.make('dump-touched-');
    expect(schemaTouchedAt(root)).toBe(0);
    await Bun.write(join(root, MIGRATIONS, 'one.sql'), '');
    await Bun.write(join(root, TABLE), '');
    settle(root);
    const settled = schemaTouchedAt(root);
    expect(settled).toBe(Date.UTC(2020, 0, 1));
    for (const change of [join(MIGRATIONS, 'one.sql'), TABLE]) {
      await Bun.write(join(root, change), 'x');
      expect(schemaTouchedAt(root)).toBe(statSync(join(root, change)).mtimeMs);
      settle(root);
    }
    await Bun.file(join(root, TABLE)).delete();
    expect(schemaTouchedAt(root)).toBeGreaterThan(settled);
  });

  test('a whole dump is a few names and a count; a record nobody can read is no warning', async () => {
    const root = trees.make('dump-record-');
    await recordDumpRewrite(root, env, { written: long.slice(1), removed: long.slice(0, 1) }, 5);
    const [line = ''] = await takeDumpRewrite(root, TAG, 10);
    expect(line).toContain('t1.sql');
    expect(line).toContain('and 2 more');
    expect(line).not.toContain('t4.sql');
    await Bun.write(join(root, `.x/dump-rewrites/${TAG}.json`), '{"written":');
    expect(await takeDumpRewrite(root, TAG, 10)).toEqual([]);
  });
});
