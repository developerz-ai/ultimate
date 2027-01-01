// The stop a fixture owes before its directory goes, against a stand-in docker that records what it
// was asked and from where.

import { expect, test } from 'bun:test';
// why: Bun has no chmod of its own.
import { chmod } from 'node:fs/promises';
import { TEST_COMPOSE_PATH } from '../packages/cli/src/templates/scaffold-test-services';
import { tempTree } from '../packages/testing/src/temp-tree';
import { stopFixtureServices } from './upgrade-fixtures-services';

const fakeDocker = async (path: string, exit: number): Promise<string> => {
  const docker = `${path}/docker`;
  await Bun.write(
    docker,
    `#!/bin/sh\necho "$PWD $*" >> ${path}/asked\necho refused\nexit ${String(exit)}\n`,
  );
  await chmod(docker, 0o755);
  return docker;
};
const asked = async (path: string): Promise<string> =>
  (await Bun.file(`${path}/asked`).exists()) ? Bun.file(`${path}/asked`).text() : '';

test('the stack is stopped from the app’s own directory, volumes and network included', async () => {
  await using tree = tempTree('upgrade-fixtures-services-');
  await Bun.write(`${tree.path}/app/${TEST_COMPOSE_PATH}`, 'name: fxapp-test\n');
  const docker = await fakeDocker(tree.path, 0);
  expect(await stopFixtureServices(`${tree.path}/app`, {}, docker)).toBeUndefined();
  expect(await asked(tree.path)).toBe(
    `${tree.path}/app compose -f ${TEST_COMPOSE_PATH} down --volumes\n`,
  );
});

test('a stop that failed is said, with the command and what docker answered', async () => {
  await using tree = tempTree('upgrade-fixtures-services-');
  await Bun.write(`${tree.path}/app/${TEST_COMPOSE_PATH}`, 'name: fxapp-test\n');
  const said = await stopFixtureServices(`${tree.path}/app`, {}, await fakeDocker(tree.path, 1));
  expect(said).toContain('down --volumes');
  expect(said).toContain('refused');
});

test('an app that was never built, or a machine with no docker, has nothing to stop', async () => {
  await using tree = tempTree('upgrade-fixtures-services-');
  const docker = await fakeDocker(tree.path, 1);
  expect(await stopFixtureServices(`${tree.path}/app`, {}, docker)).toBeUndefined();
  await Bun.write(`${tree.path}/app/${TEST_COMPOSE_PATH}`, 'name: fxapp-test\n');
  expect(await stopFixtureServices(`${tree.path}/app`, {}, 'no-such-docker')).toBeUndefined();
  expect(await asked(tree.path)).toBe('');
});
