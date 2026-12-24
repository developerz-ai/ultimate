// `x db migrate` with an entity ahead of the migrations printed "✓ migrations applied" and nothing
// else (33.2.0): true, and read as "the database has my column". The difference is said beside the
// verdict, a warning on `main`, and its printed command is run here until the next pass is silent.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { entity, text, uuid } from '@ultimat3/entity';
import { tempTrees } from '@ultimat3/testing';
import { isolateEntityRegistry } from '@ultimat3/testing/registry-isolation';
import { REQUIRED_BUN } from './app-root';
import { dbCommand } from './cmd-db';
import type { CommandContext } from './command';
import { exec } from './exec';
import { parseArgs } from './parse';
import { SPECS } from './registry';

/** A scratch replay per `gen` and an embedded boot per `migrate`: a hang detector, not a budget. */
const EMBEDDED_MS = 180_000;
const trees = tempTrees();
afterAll(() => trees.dispose());

const ctxFor = (argv: readonly string[], cwd: string, env = {}): CommandContext => ({
  args: parseArgs(argv, SPECS),
  cwd,
  runner: exec,
  env,
  bunVersion: REQUIRED_BUN,
});

const aheadOf = (data: unknown): readonly { code: string; fix: string }[] =>
  (data as { ahead: readonly { code: string; fix: string }[] }).ahead;

/** A printed `x db gen '<name>'` as argv: one quoted argument, no shell needed. */
const argvOf = (fix: string): readonly string[] => {
  const [, command = '', name = ''] = /^x (db gen) '([^']+)'/.exec(fix) ?? [];
  return [...command.split(' '), name];
};

describe('unit · x db migrate says when an entity is ahead', () => {
  test(
    'the pass is green, names the column and the command, and is silent once that ran',
    async () => {
      const root = trees.make('migrate-ahead-');
      await Bun.write(join(root, 'app.config.ts'), "export const config = { name: 'ahead' };\n");
      await Bun.write(join(root, 'apps/web/shared/app-name.ts'), "export const APP = 'ahead';\n");
      const restore = isolateEntityRegistry();
      try {
        entity('ahead_runs', { columns: { id: uuid().primaryKey(), status: text({ max: 20 }) } });
        await dbCommand.run(ctxFor(['db', 'gen', 'create runs'], root));
        const level = await dbCommand.run(ctxFor(['db', 'migrate'], root));
        expect(aheadOf(level.data)).toEqual([]);
        expect(level.lines?.join('\n')).not.toContain('X_DB_SCHEMA_UNMIGRATED');
      } finally {
        restore();
      }
      const restoreAhead = isolateEntityRegistry();
      try {
        entity('ahead_runs', {
          columns: {
            id: uuid().primaryKey(),
            status: text({ max: 20 }),
            note: text({ max: 20 }).nullable(),
          },
        });
        const ahead = await dbCommand.run(ctxFor(['db', 'migrate'], root));
        // A warning: what this command was asked to do, it did.
        expect(ahead.ok).toBe(true);
        expect(ahead.lines?.join('\n')).toContain('"note"');
        const [difference] = aheadOf(ahead.data);
        expect(difference?.code).toBe('X_DB_SCHEMA_UNMIGRATED');

        // A deploy step runs what the image ships and reads no entity: nothing to compare there.
        const deployed = await dbCommand.run(
          ctxFor(['db', 'migrate'], root, { ULTIMATE_ENV: 'production' }),
        );
        expect(aheadOf(deployed.data)).toEqual([]);

        await dbCommand.run(ctxFor(argvOf(difference?.fix ?? ''), root));
        const caught = await dbCommand.run(ctxFor(['db', 'migrate'], root));
        const [applied] = (caught.data as { applied: readonly string[] }).applied;
        expect(applied).toEndWith('_record_note');
        expect(aheadOf(caught.data)).toEqual([]);
      } finally {
        restoreAhead();
      }
    },
    EMBEDDED_MS,
  );
});
