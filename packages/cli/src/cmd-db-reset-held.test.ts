// `x db reset` deletes the embedded database and lays another down. An MCP session keeps it open a
// while between two calls, and any other command may have it: deleted under one, its close wrote
// into the new directory, which did not open 2 times of 3 (2026-12-24).

import { afterAll, expect, test } from 'bun:test';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { tempTrees } from '@ultimat3/testing';
import { REQUIRED_BUN } from './app-root';
import { dbCommand } from './cmd-db';
import type { CommandContext } from './command';
import { dataDirWanted, holdDataDir } from './dev-data-dir-lock';
import { exec } from './exec';
import { flockBinding } from './heavy-flock';
import { parseArgs } from './parse';
import { SPECS } from './registry';

const trees = tempTrees();
afterAll(() => trees.dispose());

// flock(2) does not exist on Windows (`heavy-flock.ts`).
test.skipIf(!(await flockBinding()).ok)(
  'x db reset waits for whoever has the database open, and deletes nothing until then',
  async () => {
    const root = trees.make('reset-held-');
    await Bun.write(join(root, 'app.config.ts'), "export const config = { name: 'held' };\n");
    const dataDir = join(root, '.x/pgdata');
    const mark = join(dataDir, 'open-here');
    await Bun.write(mark, '');
    const hold = await holdDataDir(dataDir);
    const args = parseArgs(['db', 'reset'], SPECS);
    const ctx: CommandContext = {
      args,
      cwd: root,
      runner: exec,
      env: {},
      bunVersion: REQUIRED_BUN,
    };
    const reset = dbCommand.run(ctx);
    while (!(await dataDirWanted(dataDir))) await Bun.sleep(5); // real-clock: the wait is a poll
    expect(await Bun.file(mark).exists()).toBe(true);
    hold.release();
    expect((await reset).findings ?? []).toEqual([]);
    expect(await Bun.file(mark).exists()).toBe(false);
  },
  60_000,
);
