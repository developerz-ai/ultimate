// The files the `packages` shards uploaded, as they are read: of a shard that ran again, those of its
// newest attempt alone. A re-run of a failed job keeps what every attempt before it uploaded, and a
// unit the old one names may be one the new one no longer ran.

/** The directory of one shard's artifact: `coverage-part-<shard>-attempt-<n>`, as ci.yml names it. */
const ATTEMPT = /^(.+)-attempt-([1-9]\d*)[\\/]/;

/**
 * Every document under `dir`, sorted, without those of an attempt that has a newer one: whatever the
 * newer one left, be it a part and no receipt. A file of no attempt stays. No directory is no file.
 */
export function newestDocuments(dir: string): readonly string[] {
  let paths: readonly string[];
  try {
    paths = [...new Bun.Glob('**/*.json').scanSync({ cwd: dir })];
  } catch {
    return [];
  }
  const read = paths.map((path) => {
    const [, shard, attempt] = ATTEMPT.exec(path) ?? [];
    return { path, shard, attempt: Number(attempt) };
  });
  const newest = new Map<string, number>();
  for (const { shard, attempt } of read)
    if (shard !== undefined) newest.set(shard, Math.max(attempt, newest.get(shard) ?? 0));
  return read
    .filter(({ shard, attempt }) => shard === undefined || newest.get(shard) === attempt)
    .map(({ path }) => path)
    .sort();
}
