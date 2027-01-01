// What a fixture owes before its directory goes, against a stand-in docker that records what it was
// asked, from where, and whether the compose file was still there to read.

import { expect, test } from 'bun:test';
// why: Bun has no chmod, and no existence check for a directory.
import { existsSync } from 'node:fs';
import { chmod } from 'node:fs/promises';
import { TEST_COMPOSE_PATH } from '../packages/cli/src/templates/scaffold-test-services';
import { tempTree } from '../packages/testing/src/temp-tree';
import { removeFixture } from './upgrade-fixtures-services';

/** `<path>/docker`, writing to `asked` beside itself: no path is spelt inside the script. */
const fakeDocker = async (path: string, exit: number): Promise<string> => {
  const docker = `${path}/docker`;
  await Bun.write(
    docker,
    `#!/bin/sh\n[ -f ${TEST_COMPOSE_PATH} ] && read=yes || read=no\necho "$PWD $* compose-file=$read" >> "$(dirname "$0")/asked"\necho refused\nexit ${String(exit)}\n`,
  );
  await chmod(docker, 0o755);
  return docker;
};
const asked = async (path: string): Promise<string> =>
  (await Bun.file(`${path}/asked`).exists()) ? Bun.file(`${path}/asked`).text() : '';

/** A fixture's work tree, holding its app. */
const fixture = async (path: string): Promise<string> => {
  await Bun.write(`${path}/work/app/${TEST_COMPOSE_PATH}`, 'name: fxapp-test\n');
  return `${path}/work/app`;
};

test('the stack is stopped from the app’s own directory, then the work tree goes', async () => {
  await using tree = tempTree('upgrade-fixtures-services-');
  const app = await fixture(tree.path);
  expect(await removeFixture(app, {}, await fakeDocker(tree.path, 0))).toBeUndefined();
  expect(await asked(tree.path)).toBe(
    `${app} compose -f ${TEST_COMPOSE_PATH} down --volumes compose-file=yes\n`,
  );
  expect(existsSync(`${tree.path}/work`)).toBe(false);
});

test('a stop that failed is said, with the command and what docker answered, and the tree goes', async () => {
  await using tree = tempTree('upgrade-fixtures-services-');
  const app = await fixture(tree.path);
  const said = await removeFixture(app, {}, await fakeDocker(tree.path, 1));
  expect(said).toContain('down --volumes');
  expect(said).toContain('refused');
  expect(existsSync(`${tree.path}/work`)).toBe(false);
});

test('an app that was never built, or a machine with no docker, has nothing to stop', async () => {
  await using tree = tempTree('upgrade-fixtures-services-');
  const docker = await fakeDocker(tree.path, 1);
  expect(await removeFixture(`${tree.path}/work/app`, {}, docker)).toBeUndefined();
  expect(await removeFixture(await fixture(tree.path), {}, 'no-such-docker')).toBeUndefined();
  expect(await asked(tree.path)).toBe('');
});
