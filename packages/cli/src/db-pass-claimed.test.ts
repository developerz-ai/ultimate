// `x db migrate` and `x db rollback` started as an `x dev` starts: they look, find nobody, and meet
// its claim where the directory is opened. Nothing ran by then, so the `x dev` is asked, as it is
// when it was there first. Refused, an agent that saved an entity and migrated at once lost the
// command every second time (2026-12-24).

import { afterAll, beforeAll, expect, test } from 'bun:test';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { tempTrees } from '@ultimat3/testing';
import { migratePass } from './db-migrate-pass';
import { rollbackPass } from './db-rollback-pass';
import { lockPath } from './dev-lock';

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

/** An app an `x dev` claims between the look and the open: its config is read in between. */
async function claimedMeanwhile(): Promise<string> {
  const root = trees.make('claimed-');
  const lock = { pid: dev?.pid, port: 3111, url: 'http://localhost:3111', startedAt: '' };
  await Bun.write(
    join(root, 'app.config.ts'),
    `await Bun.write(${JSON.stringify(lockPath(join(root, '.x')))}, ${JSON.stringify(JSON.stringify(lock))});
export const config = { name: 'claimed' };
`,
  );
  return root;
}

test('x db migrate asks the x dev that claimed the checkout as it opened', async () => {
  const root = await claimedMeanwhile();
  const asked: string[] = [];
  const pass = await migratePass(root, {}, async (url) => {
    asked.push(url);
    const catalog = { schema: 'public', tables: [] };
    const report = { applied: ['0001_rooms'], skipped: 0, appVersion: 'dev', durationMs: 1 };
    return { ok: true, data: { ...report, drift: [], catalog, storage: [] } };
  });
  expect(pass.applied).toEqual(['0001_rooms']);
  expect(asked).toEqual(['http://localhost:3111/_x/db/migrate']);
  expect(await Bun.file(join(root, '.x/pgdata/PG_VERSION')).exists()).toBe(false);
});

test('and so does x db rollback, once', async () => {
  const root = await claimedMeanwhile();
  const asked: string[] = [];
  const reverted = await rollbackPass(root, {}, 2, async (url) => {
    asked.push(url);
    return { ok: true, data: { reverted: ['0002_b', '0001_a'] } };
  });
  expect(reverted).toEqual(['0002_b', '0001_a']);
  expect(asked).toEqual(['http://localhost:3111/_x/db/rollback?steps=2']);
});
