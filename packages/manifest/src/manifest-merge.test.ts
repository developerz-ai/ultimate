// Two branches that change different facts merge with plain `git merge`, the only merge a code host
// runs. `buildId` was a line of the file and a hash of all the others, so any two conflicted (#1899).

import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises'; // why: Bun ships no temp-directory primitive.
import { tmpdir } from 'node:os'; // why: only node:os answers the platform temp root.
import { join } from 'node:path'; // why: Bun exposes no path-join primitive.
import { buildManifest } from './build';
import { MANIFEST_FILENAME, manifestJson, readManifest } from './emit';
import type { ActionFact, Manifest } from './schema';

const action = (name: string, mutator?: true): ActionFact => ({
  name,
  input: { id: 'uuid' },
  output: { id: 'uuid' },
  policy: `post:${name}`,
  permissions: [`post:${name}`],
  cacheInvalidates: ['post'],
  mcp: { expose: true },
  ...(mutator === undefined ? {} : { mutator }),
});

const NAMES = ['archivePost', 'deletePost', 'publishPost'];
const built = (mutators: readonly string[]): Manifest =>
  buildManifest({
    app: { name: 'acme', version: '1.4.2' },
    actions: NAMES.map((name) => action(name, mutators.includes(name) ? true : undefined)),
  });

/** The file as releases before #1899 wrote it: the id on its second line. */
const withId = (manifest: Manifest): string =>
  manifestJson(manifest).replace(
    '"manifestVersion": 1,',
    `"manifestVersion": 1,\n  "buildId": "${manifest.buildId}",`,
  );

/** One branch changes the first action, the other the last; then `git merge`. */
async function mergeTwoBranches(dir: string, text: (manifest: Manifest) => string) {
  const git = async (...args: readonly string[]): Promise<number> => {
    const who = { NAME: 'test', EMAIL: 'test@example.com' };
    const env = {
      ...Bun.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: who.NAME,
      GIT_AUTHOR_EMAIL: who.EMAIL,
      GIT_COMMITTER_NAME: who.NAME,
      GIT_COMMITTER_EMAIL: who.EMAIL,
    };
    return await Bun.spawn(['git', ...args], { cwd: dir, env, stdout: 'ignore', stderr: 'ignore' })
      .exited;
  };
  const commit = async (mutators: readonly string[]): Promise<void> => {
    await Bun.write(join(dir, MANIFEST_FILENAME), text(built(mutators)));
    expect(await git('add', '-A')).toBe(0);
    expect(await git('commit', '-qm', `mutators: ${mutators.join(', ')}`)).toBe(0);
  };
  expect(await git('init', '-q', '-b', 'main', '.')).toBe(0);
  await commit([]);
  expect(await git('switch', '-qc', 'other')).toBe(0);
  await commit(['publishPost']);
  expect(await git('switch', '-q', 'main')).toBe(0);
  await commit(['archivePost']);
  return await git('merge', '-q', '--no-edit', 'other');
}

test.each([
  ['merge clean, into the manifest of both', manifestJson, 0],
  ['conflicted while the id was in the file', withId, 1],
] as const)('changes to two different entries %s', async (_how, text, exit) => {
  const dir = await mkdtemp(join(tmpdir(), 'ultimate-manifest-merge-'));
  try {
    expect(await mergeTwoBranches(dir, text)).toBe(exit);
    // Clean is not enough: the merged file has to be the manifest of both changes.
    if (exit === 0)
      expect(await readManifest(join(dir, MANIFEST_FILENAME))).toEqual(
        built(['archivePost', 'publishPost']),
      );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
