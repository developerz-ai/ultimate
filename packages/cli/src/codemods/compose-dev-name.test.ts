// The compose-dev-name codemod: the dev compose file 32.0.0 wrote (frozen, never re-rendered) comes
// back as x new writes it today, named after the app's package.json; a valid name stays, and a file
// it cannot place a name in is reported, never guessed at; data docker still holds under the old
// project `docker` refuses the rename, asked through a Runner that answers like docker does.

import { describe, expect, test } from 'bun:test';
// why: `node:fs`/`node:os` — Bun has no temp-directory or readdir API; `node:path` — no Bun joiner.
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UltimateError } from '@ultimat3/core';
import type { ExecResult, Runner } from '../exec';
import { quoteArg } from '../shell-quote';
import { names } from '../templates/naming';
import { docsFiles } from '../templates/scaffold-docs';
import { memoryCodemodApp } from './codemod';
import { composeDevName, DEV_COMPOSE_PATH } from './compose-dev-name';
import { FROZEN_DEV_COMPOSE_SHOP } from './compose-dev-name-frozen-fixture';
import { COPY_INTO_EMPTY, DevVolumesOrphanedError, DUMP_CHECK } from './compose-dev-name-refusal';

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
    // The images have moved since; the codemod writes a name, never an image.
    const held = [...FROZEN_DEV_COMPOSE_SHOP.matchAll(/image: \S+/g)].map(([line]) => line);
    expect(held).toHaveLength(3);
    const today = todayFor('shop').replace(/image: \S+/g, () => held.shift() ?? 'one too many');
    expect(app.files[DEV_COMPOSE_PATH]).toBe(today);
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

/** `docker ps` lines: name, compose service, the project directory that started it. */
const ps = (dir: string, ...services: readonly string[]): string =>
  services.map((service) => `docker-${service}-1\t${service}\t${dir}\n`).join('');

/** memoryCodemodApp's root is /app, so its dev compose project directory is /app/docker. */
const OWN = '/app/docker';

describe('unit · codemod compose-dev-name, the old project docker still holds', () => {
  const HELD = {
    volumes: 'docker_s3bucket\ts3bucket\n',
    containers: ps(OWN, 'db', 'nats', 's3'),
  };
  const stepsFor = async (held: { volumes?: string; containers?: string }) => {
    const result = await composeDevName(docker(held).runner).run(upgrade(FROZEN_DEV_COMPOSE_SHOP));
    expect(result.changed).toEqual([]);
    const [skip] = result.skipped;
    return { reason: String(skip?.reason), steps: String(skip?.diff).split('\n') };
  };

  test('volumes under docker refuse the rename with the code and the commands, the file untouched', async () => {
    const { asked, runner } = docker(HELD);
    const app = upgrade(FROZEN_DEV_COMPOSE_SHOP);
    const result = await composeDevName(runner).run(app);
    expect(result.changed).toEqual([]);
    expect(app.files[DEV_COMPOSE_PATH]).toBe(FROZEN_DEV_COMPOSE_SHOP);
    expect(asked).toEqual([
      'docker volume ls --filter label=com.docker.compose.project=docker --format {{.Name}}\t{{.Label "com.docker.compose.volume"}}',
      'docker ps --all --filter label=com.docker.compose.project=docker --format {{.Names}}\t{{.Label "com.docker.compose.service"}}\t{{.Label "com.docker.compose.project.working_dir"}}',
    ]);
    const [skip] = result.skipped;
    expect(skip?.reason).toStartWith('X_UPGRADE_DEV_VOLUMES_ORPHANED: ');
    expect(skip?.reason).toContain('docker_s3bucket');
    expect(skip?.reason).toContain('docker-db-1');
    const steps = String(skip?.diff).split('\n');
    const at = (needle: string) =>
      steps.findIndex((line) => (line.split('#')[0] ?? '').includes(needle));
    // Dump before down, down before the name, the bucket copied into the NEW project's volume.
    expect(at('pg_dump')).toBeGreaterThan(-1);
    expect(at('pg_dump')).toBeLessThanOrEqual(at(' down '));
    expect(steps).toContain('name: shop-dev');
    expect(at('name: shop-dev')).toBeLessThan(at('pg_restore -U postgres -d'));
    expect(steps.find((line) => line.startsWith('docker run'))).toStartWith(
      'docker run --rm -v docker_s3bucket:/from -v shop-dev_s3bucket:/to alpine sh -c ',
    );
    const commands = steps.map((line) => line.split('#')[0] ?? '');
    expect(commands.some((line) => / down\b.*\s-v\b/.test(line))).toBe(false);
  });

  test('down is the tail of the dump chain: a failed, unreadable or pre-existing dump stops it', async () => {
    const { steps } = await stepsFor(HELD);
    const downs = steps.filter((line) => / down\b/.test(line.split('#')[0] ?? ''));
    expect(downs).toHaveLength(1);
    const [chain = ''] = downs;
    const order = ['mkdir dev-dump-private &&', 'pg_dump', 'x_dump_check', 'mv ', ') && '];
    const at = order.map((needle) => chain.indexOf(needle));
    expect(at.every((index) => index > -1)).toBe(true);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(chain.slice(chain.indexOf(') && '))).toStartWith(
      ') && docker compose -p docker -f docker/docker-compose.dev.yml down',
    );
  });

  test('the copy refuses a destination already holding data, and fills an empty one', async () => {
    const root = await mkdtemp(join(tmpdir(), 'x-cdn-copy-'));
    try {
      const [from, to] = [join(root, 'from'), join(root, 'to')];
      await Bun.write(join(from, 'shop', 'a.txt'), 'old');
      await Bun.write(join(to, 'keep.txt'), 'mine');
      const run = () =>
        Bun.spawnSync(['sh', '-c', COPY_INTO_EMPTY, 'sh', from, to, 'vol'], { timeout: 10_000 });
      const refused = run();
      expect(refused.exitCode).toBe(1);
      expect(refused.stderr.toString()).toContain('vol already holds data');
      expect(await readdir(to)).toEqual(['keep.txt']);
      await rm(join(to, 'keep.txt'));
      expect(run().exitCode).toBe(0);
      expect(await Bun.file(join(to, 'shop', 'a.txt')).text()).toBe('old');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('no db container held: no dump, no restore, still the copy', async () => {
    const { steps } = await stepsFor({ ...HELD, containers: ps(OWN, 'nats') });
    expect(steps.some((line) => /pg_dump|pg_restore| start db| db$/.test(line))).toBe(false);
    expect(steps.some((line) => line.startsWith('docker run'))).toBe(true);
  });

  test("another checkout's stack: no stop or copy is printed, only where to run it", async () => {
    const { reason, steps } = await stepsFor({ ...HELD, containers: ps('/srv/blog/docker', 'db') });
    expect(reason).toStartWith('X_UPGRADE_DEV_VOLUMES_ORPHANED: ');
    expect(reason).toContain('/srv/blog/docker');
    expect(steps.some((line) => /\b(down|start|exec|run)\b/.test(line.split('#')[0] ?? ''))).toBe(
      false,
    );
    expect(steps).toContain('name: shop-dev');
  });

  test('a mixed stack, one container from elsewhere, is withheld too', async () => {
    const containers = ps(OWN, 'db') + ps('/srv/blog/docker', 'nats');
    const { reason, steps } = await stepsFor({ ...HELD, containers });
    expect(reason).toContain('/srv/blog/docker');
    expect(steps.some((line) => / down\b/.test(line))).toBe(false);
  });

  test('volumes no container places: claimed only by an explicit create, never moved', async () => {
    const { reason, steps } = await stepsFor({ volumes: HELD.volumes });
    expect(reason).toContain('No container says which checkout made it');
    expect(steps).toContain('docker compose -p docker -f docker/docker-compose.dev.yml create');
    expect(steps.some((line) => /\b(down|run|pg_dump)\b/.test(line.split('#')[0] ?? ''))).toBe(
      false,
    );
  });

  test('a stack this app does not own is never offered down -v, in the cause or the fix', async () => {
    const owners = [
      ps('/srv/blog/docker', 'db'),
      ps(OWN, 'db') + ps('/srv/blog/docker', 'nats'),
      '',
    ];
    for (const containers of owners) {
      const { reason, steps } = await stepsFor({ ...HELD, containers });
      expect(reason, containers).not.toMatch(/down -v/);
      expect(steps.join('\n'), containers).not.toMatch(/down -v/);
    }
    expect(new DevVolumesOrphanedError({ cause: 'c', owned: false }).fix).not.toMatch(/down -v/);
    const own = await stepsFor(HELD);
    expect(own.reason).toContain('down -v');
    expect(new DevVolumesOrphanedError({ cause: 'c', owned: true }).fix).toContain('down -v');
  });

  test('the dump is proven by a full restore into a throwaway database before down', async () => {
    const { steps } = await stepsFor(HELD);
    const chain = steps.find((line) => line.includes('pg_dump')) ?? '';
    expect(chain).not.toContain('pg_restore --list');
    expect(chain).toContain(quoteArg(DUMP_CHECK));
    expect(chain).toContain(') && ');
    expect(chain).toContain('pg_dump');
    const check = chain.indexOf(quoteArg(DUMP_CHECK));
    expect(check).toBeGreaterThan(chain.indexOf('pg_dump'));
    expect(check).toBeLessThan(chain.indexOf(') && '));
    expect(DUMP_CHECK).toContain('pg_restore -U postgres --exit-on-error');
  });

  test('a db container alone (its data an anonymous volume) refuses too', async () => {
    const { runner } = docker({ containers: ps(OWN, 'db') });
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
