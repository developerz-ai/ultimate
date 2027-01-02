// How CI starts the test services (`docker/ci/test-services.sh`), run for real over a stand-in
// `docker` that writes down each call and which mirror was set when it came. Four jobs in two weeks
// were red because Docker Hub turned a pull away (December 2026).

import { describe, expect, test } from 'bun:test';
// why: Bun has no chmod.
import { chmod } from 'node:fs/promises';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { tempTree } from '@ultimat3/testing';
import { readWorkflow, text } from './lib/ci-workflow-read';
import { runScripts } from './lib/early-pipe';
import { repoRoot } from './lib/run';

const SCRIPT = `${repoRoot()}/docker/ci/test-services.sh`;
const MIRROR = 'https://mirror.gcr.io';
const PINNED = `redis:8@sha256:${'a'.repeat(64)}`;

/** `docker` answers `config` with IMAGES and refuses the first REFUSED pulls. */
const STAND_INS: Readonly<Record<string, string>> = {
  docker: `case "$*" in
  *' config '*) printf '%s\\n' "$IMAGES"; exit 0 ;;
esac
echo "$(jq -c '."registry-mirrors" // []' "$DOCKER_DAEMON_JSON") $*" >> "$LOG"
case "$*" in *' pull '*) [ "$(grep -c ' pull ' "$LOG")" -gt "$REFUSED" ] ;; esac`,
  sudo: 'exec "$@"',
  systemctl: 'echo "$*" >> "$LOG"',
  sleep: 'echo "sleep $*" >> "$LOG"',
};

interface Start {
  readonly images?: readonly string[];
  readonly refused?: number;
  readonly daemon?: string;
  readonly args?: readonly string[];
}

async function start({
  images = [PINNED],
  refused = 0,
  daemon = '{"dns":["1.1.1.1"]}',
  args = ['redis', 'postgres'],
}: Start) {
  await using tree = tempTree('test-services-');
  const at = (name: string): string => join(tree.path, name);
  const path = `${at('bin')}:${Bun.env['PATH'] ?? ''}`;
  for (const [name, body] of Object.entries(STAND_INS)) {
    await Bun.write(at(`bin/${name}`), `#!/usr/bin/env bash\n${body}\n`);
    await chmod(at(`bin/${name}`), 0o755);
    // Never the machine's own `docker` or `sudo`.
    expect(Bun.which(name, { PATH: path })).toBe(at(`bin/${name}`));
  }
  await Bun.write(at('daemon.json'), daemon);
  await Bun.write(at('log'), '');
  const run = Bun.spawnSync(['bash', SCRIPT, ...args], {
    cwd: tree.path,
    timeout: 30_000,
    env: {
      PATH: path,
      DOCKER_DAEMON_JSON: at('daemon.json'),
      LOG: at('log'),
      IMAGES: images.join('\n'),
      REFUSED: String(refused),
    },
  });
  return {
    code: run.exitCode,
    said: run.stdout.toString(),
    log: (await Bun.file(at('log')).text()).trimEnd().split('\n'),
    daemon: await Bun.file(at('daemon.json')).json(),
  };
}

const PULL = 'compose pull --quiet --include-deps redis postgres';
const UP = 'compose up -d --wait redis postgres';

describe.skipIf(process.platform === 'win32')('unit · how CI starts the test services', () => {
  test('the images come through the mirror, and nothing after them does', async () => {
    const { code, log, daemon } = await start({});
    expect(log).toEqual(['reload docker', `["${MIRROR}"] ${PULL}`, 'reload docker', `[] ${UP}`]);
    expect(code).toBe(0);
    // What the runner had in there is still in there.
    expect(daemon).toEqual({ dns: ['1.1.1.1'], 'registry-mirrors': [] });
  });

  test('with --pull they are there and nothing is started', async () => {
    const { code, log, daemon } = await start({ args: ['--pull', 'redis', 'postgres'] });
    expect(log).toEqual(['reload docker', `["${MIRROR}"] ${PULL}`, 'reload docker']);
    expect(code).toBe(0);
    expect(daemon).toEqual({ dns: ['1.1.1.1'], 'registry-mirrors': [] });
  });

  test('a mirror the machine had already is back afterwards', async () => {
    const { log } = await start({ daemon: '{"registry-mirrors":["https://own.example"]}' });
    expect(log.at(-1)).toBe(`["https://own.example"] ${UP}`);
  });

  // The digest is what is checked: without one, another image under the same tag would do.
  test('one image without a digest, and no mirror is asked for any', async () => {
    const { code, log, said } = await start({ images: [PINNED, 'postgres:16-alpine'] });
    expect(log).toEqual([`[] ${PULL}`, `[] ${UP}`]);
    expect(said).toContain('for want of a digest: postgres:16-alpine');
    expect(code).toBe(0);
  });

  test('a pull that breaks off is tried twice more', async () => {
    const { code, log } = await start({ refused: 2 });
    expect(log.filter((line) => line.endsWith(PULL))).toHaveLength(3);
    expect(log.filter((line) => line.startsWith('sleep'))).toEqual(['sleep 2', 'sleep 10']);
    expect(log.at(-1)).toBe(`[] ${UP}`);
    expect(code).toBe(0);
  });

  test('and no more: then it is red, says so, and starts nothing', async () => {
    const { code, log, said } = await start({ refused: 9 });
    expect(log.filter((line) => line.endsWith(PULL))).toHaveLength(3);
    expect(log.some((line) => line.endsWith(UP))).toBe(false);
    expect(said).toContain('could not be pulled in three tries');
    expect(code).toBe(1);
  });
});

test('no workflow starts them any other way', async () => {
  const around: string[] = [];
  let through = 0;
  for await (const file of new Bun.Glob('*.yml').scan(`${repoRoot()}/.github/workflows`)) {
    const text = await Bun.file(`${repoRoot()}/.github/workflows/${file}`).text();
    for (const run of runScripts(Bun.YAML.parse(text))) {
      if (/docker-compose\.test\.yml\b.*\bup\b/.test(run)) around.push(file);
      if (run.includes('docker/ci/test-services.sh')) through += 1;
    }
  }
  expect(around).toEqual([]);
  expect(through).toBe(8);
});

// Its own gate starts them from Docker Hub, whose limit for anonymous pulls it met twice in December.
test('scaffold-smoke has the new app’s images before that app’s own gate runs', async () => {
  const ci = await readWorkflow('ci.yml');
  const runs = (ci.jobs?.['scaffold-smoke']?.steps ?? []).map(({ run }) => text(run));
  const pulled = runs.findIndex((run) => run.includes('docker/ci/test-services.sh --pull'));
  expect(runs[pulled]).toContain('COMPOSE_FILE="$RUNNER_TEMP/$APP/docker/docker-compose.test.yml"');
  const created = runs.findIndex((run) => run.includes('x -- new'));
  expect(created).toBeGreaterThanOrEqual(0);
  expect(created).toBeLessThan(pulled);
  expect(runs.findIndex((run) => run.includes('scaffold-smoke-steps.ts'))).toBeGreaterThan(pulled);
});

// It answered connections for 15 hours with no word from its primary, which had recycled the WAL it
// still needed, and `up --wait` called it healthy: a suite then waits for a row that never comes.
describe('unit · the standby of the test services', () => {
  interface Service {
    readonly command?: readonly string[];
    readonly healthcheck?: { readonly test?: readonly string[] };
  }
  const serviceOf = async (name: string): Promise<Service> => {
    const file = await Bun.file(`${repoRoot()}/docker/docker-compose.test.yml`).text();
    const { services } = Bun.YAML.parse(file) as { services: Readonly<Record<string, Service>> };
    return services[name] ?? {};
  };

  test('is healthy only while it streams from its primary', async () => {
    const [kind, check = ''] = (await serviceOf('postgres-standby')).healthcheck?.test ?? [];
    expect(kind).toBe('CMD-SHELL');
    await using tree = tempTree('standby-health-');
    const healthy = async (ready: number, status: string): Promise<boolean> => {
      for (const [name, body] of [
        ['pg_isready', `exit ${String(ready)}`],
        ['psql', `case "$*" in *pg_stat_wal_receiver*) printf '%s' "${status}" ;; esac`],
      ] as const) {
        await Bun.write(join(tree.path, 'bin', name), `#!/bin/sh\n${body}\n`);
        await chmod(join(tree.path, 'bin', name), 0o755);
      }
      const ran = Bun.spawnSync(['sh', '-c', check.replaceAll('$$', '$')], {
        env: { PATH: `${join(tree.path, 'bin')}:${Bun.env['PATH'] ?? ''}` },
        timeout: 30_000,
      });
      return ran.exitCode === 0;
    };
    expect(await healthy(0, 'streaming\n')).toBe(true);
    // No receiver at all is an empty answer; one that waits for its primary has another word.
    for (const status of ['', 'waiting\n', 'stopping\n'])
      expect(await healthy(0, status), status).toBe(false);
    // One that streams and takes no connection is of no use to a suite either.
    expect(await healthy(1, 'streaming\n')).toBe(false);
  });

  test('its primary keeps the WAL of a while, so a pause of the machine does not cut it off', async () => {
    const setting = ((await serviceOf('postgres')).command ?? []).find((word) =>
      word.startsWith('wal_keep_size='),
    );
    expect(Number(/=(\d+)MB$/.exec(setting ?? '')?.[1] ?? 0)).toBeGreaterThanOrEqual(256);
  });
});
