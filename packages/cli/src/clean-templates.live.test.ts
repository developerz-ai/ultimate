// `x clean` on a running test stack (#1886): it said it removes "migrated test templates", and named
// two files while hundreds of template databases filled the server. The whole command, on a real one.
//
// The app here reaches the server as a role of its own, and `x clean` drops only what its role owns:
// no other run's template is in reach of this file.

import { expect } from 'bun:test';
// why: Bun has no mkdtemp, no mkdir and no recursive remove.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path joiner.
import { join } from 'node:path';
import { probeDatabaseName } from '@ultimat3/core';
import { acquireWorkerDatabase, liveTest, urlFor } from '@ultimat3/testing';
import { REQUIRED_BUN } from './app-root';
import { cleanCommand } from './cmd-clean';
import type { CommandContext } from './command';
import { parseArgs } from './parse';
import { TEST_ENV_PATH } from './templates/scaffold-test-services';

const serverUrl = Bun.env['TEST_DATABASE_URL'] ?? '';

liveTest(
  'x clean --dry-run names a leftover template of the running stack, and x clean drops it',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'x-clean-templates-'));
    const server = new Bun.SQL(serverUrl, { max: 1 });
    const role = probeDatabaseName('x_clean_role');
    const stem = probeDatabaseName('x_clean').slice(0, -8);
    const [leftover, open, elsewhere] = [`${stem}3f9a1c2b`, `${stem}a07b5d1e`, `${stem}c41d7e90`];
    const asRole = new URL(serverUrl);
    [asRole.username, asRole.password] = [role, 'x'];
    const adminUrl = asRole.toString();
    const reader = new Bun.SQL(urlFor(serverUrl, open), { max: 1 });
    const present = async (): Promise<readonly string[]> =>
      (
        await server`select datname from pg_database where datname like ${`${stem.replaceAll('_', '\\_')}%`} order by 1`
      ).map((row: { datname: string }) => row.datname);
    /** The clock moved: the mark says a use of long ago. */
    const age = async (name: string): Promise<void> => {
      const [row] =
        await server`select shobj_description(oid, 'pg_database') as mark from pg_database where datname = ${name}`;
      const aged = row.mark.replace(/("used"\s*:\s*)"[^"]+"/, '$1"2020-01-01T00:00:00Z"');
      await server.unsafe(`comment on database "${name}" is '${aged}'`);
    };
    // No TEST_DATABASE_URL in the shell: the app's own env file says where its stack is.
    const clean = (...argv: readonly string[]) =>
      cleanCommand.run({
        args: parseArgs(['clean', ...argv], [cleanCommand.spec]),
        cwd: root,
        env: {},
        bunVersion: REQUIRED_BUN,
      } as CommandContext);
    try {
      await server.unsafe(`create role "${role}" login createdb password 'x'`);
      mkdirSync(join(root, 'docker'));
      await Bun.write(join(root, 'app.config.ts'), '');
      await Bun.write(join(root, TEST_ENV_PATH), `TEST_DATABASE_URL=${adminUrl}\n`);
      const env = { ULTIMATE_TEST_WORKER: '1' };
      await (await acquireWorkerDatabase({ adminUrl, templateName: leftover }, { env })).drop();
      await (await acquireWorkerDatabase({ adminUrl, templateName: open }, { env })).drop();
      const other = { adminUrl: serverUrl, templateName: elsewhere };
      await (await acquireWorkerDatabase(other, { env })).drop();
      await reader`select 1`;

      // Used a moment ago: a run may be between two of its files, and stay green only with its template.
      const early = await clean();
      expect(early.data).toMatchObject({ databases: [], templates: { recent: [leftover] } });
      expect(early.lines?.join('\n')).toContain(leftover);
      for (const name of [leftover, open, elsewhere]) await age(name);

      const dry = await clean('--dry-run');
      expect(dry.data).toMatchObject({ dryRun: true, databases: [leftover] });
      expect(await present()).toEqual([leftover, open, elsewhere]);

      const real = await clean();
      expect(real.ok).toBe(true);
      expect(real.data).toMatchObject({ dryRun: false, databases: [leftover] });
      expect(await present()).toEqual([open, elsewhere]);

      await reader.close();
      expect((await clean()).data).toMatchObject({ databases: [open] });
      expect((await clean()).data).toMatchObject({ databases: [] });
    } finally {
      await reader.close();
      for (const name of [leftover, open, elsewhere]) {
        await server.unsafe(`drop database if exists "${name}" with (force)`);
      }
      await server.unsafe(`drop role "${role}"`);
      await server.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
  { needs: ['postgres'], timeoutMs: 60_000 },
);
