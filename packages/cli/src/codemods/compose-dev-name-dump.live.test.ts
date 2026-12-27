// DUMP_CHECK against a real Postgres: a custom-format dump whose data section is cut short still
// lists (its table of contents comes first), yet fails the full restore into a throwaway database
// the 32.0.1 move now runs before `down`; the whole dump passes it. A database of the user's named
// like the scratch one survives every check. Skipped only with no Docker daemon.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { paced } from '@ultimat3/core/test-pace';
import { DUMP_CHECK } from './compose-dev-name-refusal';

// Both Postgres images the test services pull: some shards start only the pgvector primary.
// Compose can leave only the pinned reference locally, while a developer may hold only its tag.
const COMPOSE = await Bun.file(
  new URL('../../../../docker/docker-compose.test.yml', import.meta.url),
).text();
const IMAGES = [...COMPOSE.matchAll(/image: ((?:postgres:|pgvector\/pgvector:)\S+)/g)].flatMap(
  (match) => {
    const pinned = match[1] ?? '';
    return [pinned, pinned.replace(/@sha256:[0-9a-f]{64}$/, '')];
  },
);

const TIMEOUT = 60_000;

const docker = (args: readonly string[], stdin?: Uint8Array) =>
  Bun.spawnSync(['docker', ...args], {
    stdin: stdin ?? 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: TIMEOUT,
  });

const hasImage = (image: string) =>
  image !== '' &&
  Bun.which('docker') !== null &&
  docker(['image', 'inspect', image]).exitCode === 0;
// A digest-pinned reference can be absent while the same tag is present locally; take the first
// reference this box holds. One image is all the test ever runs.
const selectImage = (inspect: (image: string) => boolean): string | undefined =>
  IMAGES.find(inspect);
let IMAGE = selectImage(hasImage);
const requireImage = (image: string | undefined): string => {
  if (image === undefined || image === '')
    expect.unreachable(`No usable Postgres image; checked: ${IMAGES.join(', ')}`);
  return image;
};

// Skipped, and why: no docker binary or a daemon that does not answer. The canary below fails
// loudly when docker is up but no declared postgres image is present, rather than skipping the
// dump proof behind a silent `ready` false.
const ready =
  Bun.which('docker') !== null && docker(['info', '--format', '{{.ID}}']).exitCode === 0;
const name = `xtest-dump-${crypto.randomUUID()}`;
let started = false;

// Coverage shards have a daemon but start no test services. Provision the same pinned image,
// rather than depending on another suite having pulled it first. Never pull a floating tag.
beforeAll(
  () => {
    if (!ready || IMAGE !== undefined) return;
    const pinned = requireImage(IMAGES[0]);
    const pulled = docker(['pull', pinned]);
    expect(
      pulled.exitCode,
      `docker pull ${pinned}: ${pulled.stderr.toString()}; checked: ${IMAGES.join(', ')}`,
    ).toBe(0);
    IMAGE = selectImage(hasImage);
    requireImage(IMAGE);
  },
  paced(2 * TIMEOUT),
);

// By the name alone, never only after a clean start: a `run` cut short may still have made it. And
// with its volume, which the image declares: `rm --force` alone left one Postgres cluster a run.
afterAll(() => {
  if (!started) return;
  const mounts = docker(['inspect', '--format', '{{range .Mounts}}{{println .Name}}{{end}}', name]);
  docker(['rm', '--force', '--volumes', name]);
  const volumes = mounts.stdout.toString().trim().split('\n');
  expect(volumes.filter((one) => docker(['volume', 'inspect', one]).exitCode === 0)).toEqual([]);
}, paced(TIMEOUT));

test('declared Postgres images remain usable by digest or by tag', () => {
  const tags = [...new Set(IMAGES.filter((image) => !image.includes('@')))];
  expect(tags.length).toBeGreaterThan(0);
  for (const tag of tags) {
    const inspected: string[] = [];
    expect(
      selectImage((image) => {
        inspected.push(image);
        return image === tag;
      }),
    ).toBe(tag);
    expect(inspected.some((image) => image.startsWith(`${tag}@sha256:`))).toBe(true);
  }
  expect(selectImage(() => false)).toBeUndefined();
});

test('an unresolved image fails with every checked reference before run', () => {
  expect(() => requireImage(undefined)).toThrow(`checked: ${IMAGES.join(', ')}`);
  expect(() => requireImage('')).toThrow('No usable Postgres image');
});

test('the test services pin a plain postgres image this test can run', () => {
  expect(IMAGES.map((image) => image.startsWith('postgres:'))).toContain(true);
  if (!ready) return; // no docker here: the live case skips by design
  expect(hasImage(requireImage(IMAGE))).toBe(true);
});

describe('live · compose-dev-name, the dump is proven before down', () => {
  // Its own deadline: a dozen `docker` calls and a cold Postgres run just under bun's 5 s default on
  // an idle machine and up to 10 s on a loaded one, where bun killed whichever call was running.
  test.skipIf(!ready)(
    'a truncated dump lists but fails the check; the whole one passes',
    () => {
      const image = requireImage(IMAGE);
      started = true;
      const run = docker(['run', '-d', '--rm', '--name', name, '-e', 'POSTGRES_PASSWORD=x', image]);
      expect(run.exitCode).toBe(0);
      // The image's init server listens on its socket only: TCP answering is the real server.
      const wait = 'until pg_isready -q -h 127.0.0.1 -U postgres; do sleep 0.2; done';
      expect(docker(['exec', name, 'sh', '-c', wait]).exitCode).toBe(0);
      const psql = (db: string, sql: string) =>
        docker(['exec', name, 'psql', '-U', 'postgres', '-h', '127.0.0.1', '-d', db, '-Atc', sql]);
      // The user's own databases, named as the scratch one is or starting like it, each with a row.
      const theirs = ['x_dump_check', 'x_dump_check_keep'];
      for (const db of theirs) {
        expect(psql('postgres', `create database ${db}`).exitCode).toBe(0);
        expect(psql(db, "create table sentinel as select 'mine' as v").exitCode).toBe(0);
      }
      const seed =
        'create table rows as select g as id, md5(g::text) as body from generate_series(1, 20000) g';
      expect(
        docker(['exec', name, 'psql', '-U', 'postgres', '-h', '127.0.0.1', '-c', seed]).exitCode,
      ).toBe(0);
      const dump = docker([
        'exec',
        name,
        'pg_dump',
        '-U',
        'postgres',
        '-h',
        '127.0.0.1',
        '-Fc',
        'postgres',
      ]);
      expect(dump.exitCode).toBe(0);
      const whole = new Uint8Array(dump.stdout);
      const cut = whole.slice(0, Math.floor(whole.length * 0.6));

      const list = docker(['exec', '-i', name, 'pg_restore', '--list'], cut);
      expect(list.exitCode).toBe(0);
      expect(docker(['exec', '-i', name, 'sh', '-c', DUMP_CHECK], cut).exitCode).not.toBe(0);
      expect(docker(['exec', '-i', name, 'sh', '-c', DUMP_CHECK], whole).exitCode).toBe(0);
      for (const db of theirs)
        expect(psql(db, 'select v from sentinel').stdout.toString()).toBe('mine\n');
      // Each check dropped the one database it created, and no other.
      const left = psql(
        'postgres',
        "select datname from pg_database where datname like 'x_dump_check%' order by 1",
      );
      expect(left.stdout.toString()).toBe(`${theirs.join('\n')}\n`);
    },
    paced(2 * TIMEOUT),
  );
});
