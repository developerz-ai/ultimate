// `x db branch create` copies the embedded directory file by file, so nobody may open or close it
// meanwhile: a close in the middle failed the copy on a file that was gone (`postmaster.pid`), and
// left half of one that `x db branch list` showed as a branch (6 of 8 tries, 2026-12-24).

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// why: Bun has no synchronous existence check of a directory.
import { existsSync } from 'node:fs';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { pgliteDataDir } from '@ultimat3/db';
import { tempTrees } from '@ultimat3/testing';
import { copyEmbedded } from './cmd-db-branch';
import { createPgliteBranch } from './db-branch';
import { dataDirWanted, holdDataDir } from './dev-data-dir-lock';
import { writeLock } from './dev-lock';
import { flockBinding } from './heavy-flock';
import { resolveServices } from './runtime-bindings';

const FLOCK = (await flockBinding()).ok;
const trees = tempTrees();
let dev: Bun.Subprocess | undefined;
// Another live process, standing for the `x dev`.
beforeAll(() => {
  dev = Bun.spawn([process.execPath, '-e', 'setInterval(() => {}, 60_000)'], {
    stdio: ['ignore', 'ignore', 'ignore'],
  });
});
afterAll(async () => {
  dev?.kill();
  await dev?.exited;
  await trees.dispose();
});

async function app(options: { readonly withDev?: true } = {}) {
  const services = resolveServices(trees.make('db-branch-held-'), {});
  const dataDir = pgliteDataDir(services.db.url);
  const control = join(dataDir, 'global/pg_control');
  await Bun.write(control, 'opened once');
  if (options.withDev === true) {
    const pid = dev?.pid ?? expect.unreachable('no other process');
    await writeLock(services.stateDir, { pid, port: 1, url: 'http://x', startedAt: '' });
  }
  return { services, dataDir, control, branch: `${dataDir}-feat` };
}

describe('unit · x db branch create over a database somebody has open', () => {
  test.skipIf(!FLOCK)('waits for the command or the session that has it', async () => {
    const { services, dataDir, branch } = await app();
    const hold = await holdDataDir(dataDir);
    const copying = copyEmbedded(services, 'feat');
    while (!(await dataDirWanted(dataDir))) await Bun.sleep(1); // real-clock: the wait is a poll
    expect(existsSync(branch)).toBe(false);
    hold.release();
    expect(await copying).toMatchObject({ name: 'feat', location: branch });
    // Given back: the next opener does not wait.
    (await holdDataDir(dataDir, undefined, 0)).release();
  });

  test('beside an x dev it copies: the copy is what a kill would have left', async () => {
    const { services, branch } = await app({ withDev: true });
    expect(await copyEmbedded(services, 'feat')).toMatchObject({ location: branch });
  });

  test.each([
    ['ends whole', undefined],
    ['fails on a file that is gone', new TypeError('ENOENT: postmaster.pid')],
  ])(
    'an x dev that closes it while the copy %s: refused, with no half branch left',
    async (_what, failure) => {
      const { services, control, branch } = await app({ withDev: true });
      const refused = await copyEmbedded(services, 'feat', async (url, name) => {
        const made = await createPgliteBranch(url, name);
        await Bun.write(control, 'closed meanwhile');
        if (failure !== undefined) throw failure;
        return made;
      }).catch((error: unknown) => error);
      expect(refused).toBeUltimateError('X_DEV_ALREADY_RUNNING');
      expect(refused).toMatchObject({
        fix: expect.stringContaining('x stop --json && x db branch create feat && x dev'),
      });
      expect(existsSync(branch)).toBe(false);
    },
  );

  test('a branch that was there is refused as before, and stays', async () => {
    const { services, branch } = await app({ withDev: true });
    await Bun.write(join(branch, 'mine'), 'kept');
    const refused = await copyEmbedded(services, 'feat').catch((error: unknown) => error);
    expect(refused).toBeUltimateError('X_BRANCH_EXISTS');
    expect(await Bun.file(join(branch, 'mine')).text()).toBe('kept');
  });
});
