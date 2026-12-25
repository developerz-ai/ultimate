// What `upgrade.e2e.test.ts` leaves behind, proven without its hop: the stack of a scaffolded app
// goes with the test, half started and with its gate still running too, and no other project does.
// Skipped with no Docker, or without the Postgres image the framework's own test services pull.
//
//   bun test ./packages/cli/e2e/scaffold-services.e2e.test.ts

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// why: Bun has no realpath.
import { realpathSync } from 'node:fs';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { paced } from '@ultimat3/core/test-pace';
import type { TempTree } from '@ultimat3/testing';
import { tempTree } from '@ultimat3/testing';
import { names } from '../src/templates/naming';
import { TEST_COMPOSE_PATH, testProjectName } from '../src/templates/scaffold-test-services';
import { scaffoldServices } from './scaffold-services-fixture';

const SERVICES = await Bun.file(
  new URL('../../../docker/docker-compose.test.yml', import.meta.url),
).text();
/** It declares a volume, so each container of it also makes one that carries no project label. */
const IMAGE = /image: (pgvector\/pgvector:\S+)/.exec(SERVICES)?.[1] ?? '';

const docker = (...args: readonly string[]): string => {
  const run = Bun.spawnSync(['docker', ...args], { stderr: 'pipe', timeout: 60_000 });
  if (run.exitCode !== 0) {
    return expect.unreachable(`docker ${args.join(' ')}: ${run.stderr.toString()}`);
  }
  return run.stdout.toString().trim();
};
const ready =
  Bun.which('docker') !== null &&
  Bun.spawnSync(['docker', 'image', 'inspect', IMAGE], { timeout: 20_000 }).exitCode === 0;

/** Every container, network and volume of the project, and the volumes its containers mount. */
const resourcesOf = (project: string): readonly string[] => {
  const mine = ['--filter', `label=com.docker.compose.project=${project}`];
  const lines = [
    docker('ps', '--all', '--no-trunc', ...mine, '--format', '{{.Names}} {{.Mounts}}'),
    docker('network', 'ls', ...mine, '--format', '{{.Name}}'),
    docker('volume', 'ls', ...mine, '--format', '{{.Name}}'),
  ];
  return lines.flatMap((text) => text.split(/[\s,]+/)).filter((name) => name !== '');
};
const everything = (): ReadonlySet<string> =>
  new Set(
    [
      docker('ps', '--all', '--format', '{{.Names}}'),
      docker('network', 'ls', '--format', '{{.Name}}'),
      docker('volume', 'ls', '--quiet'),
    ].flatMap((text) => text.split('\n')),
  );

let tree: TempTree;
let root = '';
let project = '';
/** Another project, whose name starts with this one's: what a match by prefix would take too. */
let neighbour = '';

const composeFile = (name: string): string => `name: ${name}
services:
  one: &idle
    image: ${IMAGE}
    command: ['sleep', 'infinity']
    stop_signal: SIGKILL
    volumes: ['kept:/kept']
  two: *idle
volumes:
  kept:
`;
const up = (name: string, ...services: readonly string[]): string =>
  docker('compose', '-p', name, '-f', join(root, TEST_COMPOSE_PATH), 'up', '-d', ...services);

describe.skipIf(!ready)('a scaffolded app’s services end with the test', () => {
  beforeAll(async () => {
    tree = tempTree('ultimate-scaffold-services-');
    root = join(realpathSync(tree.path), 'hopper');
    project = testProjectName(names('hopper'), root);
    neighbour = `${project}-neighbour`;
    await Bun.write(join(root, TEST_COMPOSE_PATH), composeFile(project));
    up(neighbour, 'one');
  }, paced(60_000));

  afterAll(async () => {
    for (const name of [project, neighbour]) {
      docker('compose', '-p', name, '-f', join(root, TEST_COMPOSE_PATH), 'down', '--volumes');
    }
    await tree.dispose();
  }, paced(60_000));

  test(
    'half started and with its gate still running, all of it goes; a neighbour stays',
    async () => {
      const services = scaffoldServices('hopper');
      const kept = resourcesOf(neighbour);
      expect(kept.length).toBeGreaterThan(3);
      up(project, 'one');
      const made = resourcesOf(project);
      expect(made.length).toBeGreaterThan(3);
      // A test that ran out of time leaves the app's gate behind, about to bring the rest up. Bun ends
      // the command it was awaiting and nothing that one started: here a process and its child.
      const gate = tree.spawn(['sh', '-c', "sh -c 'echo up; exec sleep 300' & wait"], {
        env: services.env,
        timeout: 300_000,
      });
      const output = gate.stdout.getReader();
      expect((await output.read()).done).toBe(false);

      await services.stop(root);

      const left = everything();
      expect(made.filter((name) => left.has(name))).toEqual([]);
      expect(kept.filter((name) => !left.has(name))).toEqual([]);
      // Both processes hold the pipe, so it ends only once the grandchild is gone too.
      // real-clock: another process's exit, bounded so one that lives on fails here and by name.
      const ended = await Promise.race([output.read(), Bun.sleep(paced(5_000))]);
      expect(ended?.done).toBe(true);
    },
    paced(60_000),
  );

  test(
    'a config that names another project stops nothing',
    async () => {
      const kept = resourcesOf(neighbour);
      await Bun.write(join(root, TEST_COMPOSE_PATH), composeFile(neighbour));
      await expect(scaffoldServices('hopper').stop(root)).rejects.toThrow(neighbour);
      const left = everything();
      expect(kept.filter((name) => !left.has(name))).toEqual([]);
    },
    paced(60_000),
  );

  test('an app that never got as far as its config has nothing to stop', async () => {
    await scaffoldServices('hopper').stop(join(root, 'never-made'));
  });
});
