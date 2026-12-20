// The compose-dev-name codemod: the dev compose file 32.0.0 wrote (frozen, never re-rendered) comes
// back as x new writes it today, named after the app's package.json; a valid name stays, and a file
// it cannot place a name in is reported, never guessed at; data docker still holds under the old
// project `docker` refuses the rename, asked through a Runner that answers like docker does.

import { describe, expect, test } from 'bun:test';
import { UltimateError } from '@ultimat3/core';
import type { ExecResult, Runner } from '../exec';
import { names } from '../templates/naming';
import { docsFiles } from '../templates/scaffold-docs';
import { memoryCodemodApp } from './codemod';
import { composeDevName, DEV_COMPOSE_PATH } from './compose-dev-name';
import { FROZEN_DEV_COMPOSE_SHOP } from './compose-dev-name-frozen-fixture';

const answer = (command: readonly string[], stdout: string, code = 0): ExecResult => ({
  command,
  code,
  ok: code === 0,
  stdout,
  stderr: code === 0 ? '' : 'Cannot connect to the Docker daemon',
  durationMs: 1,
});

/** docker as a Runner: `volume ls` and `ps` print what `held` says, and every call is kept. */
const docker = (held: { volumes?: string; containers?: string; code?: number } = {}) => {
  const asked: string[] = [];
  const runner: Runner = async (command) => {
    asked.push(command.join(' '));
    const out = command[1] === 'volume' ? (held.volumes ?? '') : (held.containers ?? '');
    return answer(command, out, held.code ?? 0);
  };
  return { asked, runner };
};

const codemod = composeDevName(docker().runner);

const todayFor = (name: string): string =>
  String(docsFiles(names(name)).find((file) => file.path === DEV_COMPOSE_PATH)?.contents);
const manifest = (name: string): string => JSON.stringify({ name, version: '0.1.0' });
const upgrade = (compose: string, name = 'shop') =>
  memoryCodemodApp({ [DEV_COMPOSE_PATH]: compose, 'package.json': manifest(name) });

describe('unit · codemod compose-dev-name', () => {
  test('the file 32.0.0 wrote comes back as x new writes it today, and stays', async () => {
    expect(FROZEN_DEV_COMPOSE_SHOP).not.toMatch(/^name:/m);
    const app = upgrade(FROZEN_DEV_COMPOSE_SHOP);
    expect(await codemod.run(app)).toEqual({ changed: [DEV_COMPOSE_PATH], skipped: [] });
    expect(app.files[DEV_COMPOSE_PATH]).toBe(todayFor('shop'));
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
  });

  test("the name is the app's own, never its database's: two apps on POSTGRES_DB postgres differ", async () => {
    const shared = FROZEN_DEV_COMPOSE_SHOP.replaceAll('POSTGRES_DB: shop', 'POSTGRES_DB: postgres');
    const first = upgrade(shared, 'billing');
    const second = upgrade(shared, 'billing-admin');
    await codemod.run(first);
    await codemod.run(second);
    expect(first.files[DEV_COMPOSE_PATH]).toMatch(/^name: billing-dev$/m);
    expect(second.files[DEV_COMPOSE_PATH]).toMatch(/^name: billing-admin-dev$/m);
  });

  test('a services: line with a trailing comment still takes the name', async () => {
    const app = upgrade(FROZEN_DEV_COMPOSE_SHOP.replace('\nservices:\n', '\nservices: # local\n'));
    expect((await codemod.run(app)).changed).toEqual([DEV_COMPOSE_PATH]);
    expect(app.files[DEV_COMPOSE_PATH]).toMatch(/^name: shop-dev\n\nservices: # local$/m);
  });

  test('a valid name of its own is left alone', async () => {
    const own = FROZEN_DEV_COMPOSE_SHOP.replace('\nservices:', '\nname: mine_1\nservices:');
    const app = upgrade(own);
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
    expect(app.files[DEV_COMPOSE_PATH]).toBe(own);
  });

  test('no dev compose file, no change', async () => {
    expect(await codemod.run(memoryCodemodApp({}))).toEqual({ changed: [], skipped: [] });
  });

  test('each file it cannot name is reported with its own reason, and left alone', async () => {
    const cases: readonly [string, Record<string, string>, RegExp][] = [
      [
        'empty name',
        upgrade(FROZEN_DEV_COMPOSE_SHOP.replace('\nservices:', "\nname: ''\nservices:")).files,
        /not a Compose project name/,
      ],
      [
        'invalid name',
        upgrade(FROZEN_DEV_COMPOSE_SHOP.replace('\nservices:', "\nname: '!!!'\nservices:")).files,
        /not a Compose project name/,
      ],
      [
        'no package name',
        { [DEV_COMPOSE_PATH]: FROZEN_DEV_COMPOSE_SHOP },
        /package\.json declares no usable name/,
      ],
      [
        'flow-style services',
        upgrade('{ services: { db: { image: postgres } } }\n').files,
        /no top-level services: line/,
      ],
      ['not a mapping', upgrade('- a\n- b\n').files, /does not parse as a YAML mapping/],
    ];
    for (const [label, files, reason] of cases) {
      const before = files[DEV_COMPOSE_PATH];
      const app = memoryCodemodApp(files);
      const result = await codemod.run(app);
      expect(result.changed, label).toEqual([]);
      expect(result.skipped.map((one) => one.reason).join(), label).toMatch(reason);
      expect(app.files[DEV_COMPOSE_PATH], label).toBe(before);
    }
  });
});

describe('unit · codemod compose-dev-name, the old project docker still holds', () => {
  const HELD = {
    volumes: 'docker_s3bucket\ts3bucket\n',
    containers: 'docker-db-1\ndocker-nats-1\ndocker-s3-1\n',
  };

  test('volumes under docker refuse the rename with the code and the commands, the file untouched', async () => {
    const { asked, runner } = docker(HELD);
    const app = upgrade(FROZEN_DEV_COMPOSE_SHOP);
    const result = await composeDevName(runner).run(app);
    expect(result.changed).toEqual([]);
    expect(app.files[DEV_COMPOSE_PATH]).toBe(FROZEN_DEV_COMPOSE_SHOP);
    expect(asked).toEqual([
      'docker volume ls --filter label=com.docker.compose.project=docker --format {{.Name}}\t{{.Label "com.docker.compose.volume"}}',
      'docker ps --all --filter label=com.docker.compose.project=docker --format {{.Names}}',
    ]);
    const [skip] = result.skipped;
    expect(skip?.reason).toStartWith('X_UPGRADE_DEV_VOLUMES_ORPHANED: ');
    expect(skip?.reason).toContain('docker_s3bucket');
    expect(skip?.reason).toContain('docker-db-1');
    const steps = String(skip?.diff).split('\n');
    const at = (needle: string) => steps.findIndex((line) => line.includes(needle));
    // Dump before down, down before the name, the bucket copied into the NEW project's volume.
    expect(at('pg_dump')).toBeGreaterThan(-1);
    expect(at('pg_dump')).toBeLessThan(at(' down '));
    expect(steps).toContain('name: shop-dev');
    expect(at('name: shop-dev')).toBeLessThan(at('pg_restore'));
    expect(steps).toContain(
      'docker run --rm -v docker_s3bucket:/from -v shop-dev_s3bucket:/to alpine cp -a /from/. /to/',
    );
    const commands = steps.map((line) => line.split('#')[0] ?? '');
    expect(commands.some((line) => / down\b.*\s-v\b/.test(line))).toBe(false);
  });

  test('a db container alone (its data an anonymous volume) refuses too', async () => {
    const { runner } = docker({ containers: 'docker-db-1\n' });
    const result = await composeDevName(runner).run(upgrade(FROZEN_DEV_COMPOSE_SHOP));
    expect(result.changed).toEqual([]);
    expect(result.skipped[0]?.reason).toMatch(/^X_UPGRADE_DEV_VOLUMES_ORPHANED: .*volumes: none/);
  });

  test('the escape hatch: the name added by hand, as the commands say, is left alone and docker is not asked', async () => {
    const { asked, runner } = docker(HELD);
    const named = FROZEN_DEV_COMPOSE_SHOP.replace('\nservices:', '\nname: shop-dev\nservices:');
    const app = upgrade(named);
    expect(await composeDevName(runner).run(app)).toEqual({ changed: [], skipped: [] });
    expect(app.files[DEV_COMPOSE_PATH]).toBe(named);
    expect(asked).toEqual([]);
  });

  test('a docker that does not answer renames nothing on a guess', async () => {
    const { runner } = docker({ code: 1 });
    const app = upgrade(FROZEN_DEV_COMPOSE_SHOP);
    const result = await composeDevName(runner).run(app);
    expect(result.changed).toEqual([]);
    expect(result.skipped[0]?.reason).toContain('Cannot connect to the Docker daemon');
    expect(result.skipped[0]?.diff).toBe('+name: shop-dev');
    expect(app.files[DEV_COMPOSE_PATH]).toBe(FROZEN_DEV_COMPOSE_SHOP);
  });

  test('no docker on this machine holds no volume: the name goes in', async () => {
    const absent: Runner = async () => {
      throw new UltimateError({
        code: 'X_CLI_UNEXPECTED',
        cause: 'the CLI could not run "docker"',
        fix: 'bun --print \'Bun.which("docker")\'',
      });
    };
    const app = upgrade(FROZEN_DEV_COMPOSE_SHOP);
    expect(await composeDevName(absent).run(app)).toEqual({
      changed: [DEV_COMPOSE_PATH],
      skipped: [],
    });
  });
});
