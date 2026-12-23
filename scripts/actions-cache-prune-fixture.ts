// What the `actions-cache-prune` tests share: cache entries by key and date, and the script run
// against a `gh` that is a shell script. Never the live cache.

import { join } from 'node:path'; // why: Bun ships no path API.
import { tempTree } from '@ultimat3/testing';
import type { BlobCacheEntry, CacheEntry } from './actions-cache-prune';

let next = 0;
export const entry = (key: string, createdAt: string, ref = 'refs/heads/main'): CacheEntry => {
  next += 1;
  return { id: next, ref, key, sizeInBytes: 1, createdAt };
};
export const blob = (
  digest: string,
  accessedAt: string,
  sizeInBytes: number,
  createdAt = accessedAt,
): BlobCacheEntry => ({
  ...entry(`buildkit-blob-1-sha256:${digest}`, createdAt),
  sizeInBytes,
  lastAccessedAt: accessedAt,
});
export const keys = (entries: readonly CacheEntry[]): string[] => entries.map((e) => e.key).sort();

/**
 * The script, run against a `gh` that is a shell script: it lists `entries`, answers a pull request
 * from `pulls` (404 for one it does not hold) and logs each delete. The real one could not act if
 * it were ever reached: the environment carries no token and an empty gh config.
 */
export const runPrune = async (
  entries: readonly CacheEntry[],
  pulls: Readonly<Record<number, string>>,
  flags: readonly string[],
) => {
  await using tree = tempTree('cache-prune-');
  const bin = join(tree.path, 'bin');
  const log = join(tree.path, 'deletes');
  const listing = entries.map((one) =>
    JSON.stringify({
      id: one.id,
      ref: one.ref,
      key: one.key,
      size_in_bytes: one.sizeInBytes,
      created_at: one.createdAt,
      ...(one.lastAccessedAt === undefined ? {} : { last_accessed_at: one.lastAccessedAt }),
    }),
  );
  await Bun.write(join(tree.path, 'entries'), listing.join('\n'));
  await Bun.write(log, '');
  for (const [pull, state] of Object.entries(pulls)) {
    await Bun.write(
      join(tree.path, 'pulls', pull),
      JSON.stringify({ number: Number(pull), state, merged: state === 'closed' }),
    );
  }
  await Bun.write(
    join(bin, 'gh'),
    [
      '#!/bin/sh',
      'case "$*" in',
      '  *"-X DELETE"*) echo "$4" >> "$FAKE/deletes" ;;',
      // `gh api repos/{owner}/{repo}/pulls/N --jq <expression>`, the expression really evaluated.
      '  *"/pulls/"*) f="$FAKE/pulls/$(basename "$2")"',
      '    [ -f "$f" ] || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }',
      '    jq -r "$4" "$f"; echo "hint: use gh event listen" >&2 ;;',
      '  *) /bin/cat "$FAKE/entries" ;;',
      'esac',
      '',
    ].join('\n'),
  );
  await tree.spawn(['chmod', '+x', join(bin, 'gh')]).exited;
  const child = tree.spawn(
    [process.execPath, join(import.meta.dir, 'actions-cache-prune.ts'), ...flags, '--json'],
    {
      env: {
        ...Bun.env,
        PATH: `${bin}:${Bun.env['PATH'] ?? ''}`,
        FAKE: tree.path,
        GH_TOKEN: '',
        GITHUB_TOKEN: '',
        GH_CONFIG_DIR: join(tree.path, 'no-gh-config'),
      },
    },
  );
  const [code, output, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const deletes = (await Bun.file(log).text()).split('\n').filter((line) => line !== '');
  return { code, doc: JSON.parse(output), deletes, stderr };
};
