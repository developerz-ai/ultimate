// Single responsibility: every compose file this repo tracks, and every one `x new` writes, names
// its own Compose project with a top-level `name:`, and no two of them share one. Without it
// Compose names the project after the file's directory — `docker` for every file here — so two
// repositories' dev stacks on one machine are one project: the second `up` adopts or replaces the
// first one's containers, and both publish 127.0.0.1:5432 (#1722).

import { describe, expect, test } from 'bun:test';
// why: `join` builds host-separator paths to each compose file; Bun ships no path join.
import { join } from 'node:path';
import { planNewApp } from '@ultimat3/cli';
import { YAML } from 'bun';

const ROOT = join(import.meta.dir, '..');

/** A Compose file by name: `docker-compose*.yml`, `compose*.yaml` and the like, anywhere. */
const COMPOSE_FILE = /(^|\/)(docker-)?compose[^/]*\.ya?ml$/;

/** The project a compose document names, or `undefined` when Compose would derive one. */
const projectName = (source: string): string | undefined => {
  const document: unknown = YAML.parse(source);
  if (typeof document !== 'object' || document === null || Array.isArray(document)) return;
  const name = (document as Readonly<Record<string, unknown>>)['name'];
  return typeof name === 'string' && name.trim() !== '' ? name : undefined;
};

const trackedComposeFiles = (): readonly string[] => {
  const listed = Bun.spawnSync(['git', 'ls-files', '-z'], { cwd: ROOT, timeout: 60_000 });
  expect(listed.exitCode, `git ls-files failed: ${listed.stderr.toString()}`).toBe(0);
  return listed.stdout
    .toString()
    .split('\0')
    .filter((path) => COMPOSE_FILE.test(path));
};

/** Every unnamed file, and every name more than one file claims. */
const collisions = (files: readonly { path: string; source: string }[]) => {
  const unnamed: string[] = [];
  const owners = new Map<string, string[]>();
  for (const { path, source } of files) {
    const name = projectName(source);
    if (name === undefined) unnamed.push(path);
    else owners.set(name, [...(owners.get(name) ?? []), path]);
  }
  const shared = [...owners].filter(([, paths]) => paths.length > 1);
  return { unnamed, shared };
};

describe('compose project names', () => {
  test('every tracked compose file names its own project', async () => {
    const paths = trackedComposeFiles();
    expect(paths.length, 'no compose file found: the pattern no longer matches').toBeGreaterThan(5);
    const files = await Promise.all(
      paths.map(async (path) => ({ path, source: await Bun.file(join(ROOT, path)).text() })),
    );
    expect(collisions(files)).toEqual({ unnamed: [], shared: [] });
  });

  test('every compose file x new writes names its own project', () => {
    const files = planNewApp({ name: 'compose-names', example: false })
      .filter((file) => COMPOSE_FILE.test(file.path))
      .map((file) => ({ path: file.path, source: String(file.contents) }));
    expect(files.map((file) => file.path).sort()).toEqual([
      'docker/docker-compose.dev.yml',
      'docker/docker-compose.prod.yml',
      'docker/docker-compose.test.yml',
    ]);
    expect(collisions(files)).toEqual({ unnamed: [], shared: [] });
  });
});
