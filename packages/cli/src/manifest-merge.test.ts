// Two branches that change different facts merge with plain `git merge`, the only merge a code host
// runs. `buildId` was a line of the file and a hash of all the others, so any two conflicted (#1899).

import { expect, test } from 'bun:test';
import { join } from 'node:path'; // why: Bun exposes no path-join primitive.
import type { ActionFact, Manifest } from '@ultimat3/manifest';
import { buildManifest, emitManifest, MANIFEST_FILENAME, readManifest } from '@ultimat3/manifest';
import { type TempTree, tempTree } from '@ultimat3/testing';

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

type Write = (manifest: Manifest, path: string) => Promise<unknown>;

/** The file as `x manifest` writes it. */
const written: Write = (manifest, path) => emitManifest({ manifest, path });

/** The file as releases before #1899 wrote it: the id on its second line. */
const writtenWithId: Write = async (manifest, path) => {
  await written(manifest, path);
  const version = '"manifestVersion": 1,';
  const text = await Bun.file(path).text();
  expect(text).toContain(version);
  await Bun.write(path, text.replace(version, `${version}\n  "buildId": "${manifest.buildId}",`));
};

/** One branch changes the first action, the other the last; then `git merge`. */
async function mergeTwoBranches(tree: TempTree, write: Write) {
  const git = async (...args: readonly string[]): Promise<number> => (await tree.git(args)).code;
  const commit = async (mutators: readonly string[]): Promise<void> => {
    await write(built(mutators), join(tree.path, MANIFEST_FILENAME));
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
  ['merge clean, into the manifest of both', written, 0],
  ['conflicted while the id was in the file', writtenWithId, 1],
] as const)('changes to two different entries %s', async (_how, write, exit) => {
  await using tree = tempTree('ultimate-manifest-merge-');
  expect(await mergeTwoBranches(tree, write)).toBe(exit);
  // Clean is not enough: the merged file has to be the manifest of both changes.
  if (exit === 0) {
    const merged = await readManifest(join(tree.path, MANIFEST_FILENAME));
    expect(merged).toEqual(built(['archivePost', 'publishPost']));
  }
});
