// The `assets.retain` sweep: keep the newest `builds` manifests of one app-and-environment scope,
// and any replaced within the last day, and delete the files none of them names, fenced against a publish on another pod at the same
// moment. Run at the end of a publish.

import type { RetainedScope, StoredManifest } from './retained-assets-layout';
import {
  filesPrefix,
  inBatches,
  listAll,
  readManifests,
  retainedFileKey,
} from './retained-assets-layout';
import { deleteFenced, deleteManifestIfUnchanged } from './retained-assets-sweep-fence';

/**
 * A file put this recently is spared whatever the manifests say: it may belong to a publish still
 * in flight on another pod, whose manifest is not written yet. Far longer than a publish may take
 * (`RETAIN_PUBLISH_DEADLINE_MS`), so clock skew between a pod and the disk does not eat it.
 */
export const RETAIN_SWEEP_GRACE_MS = 10 * 60_000;

/**
 * How long a build outlives its replacement, whatever `builds` says. `builds` counts deploys, and
 * what it protects is counted in hours: an app deploying often kept three builds for 1.1 h
 * (production, 2026-12). A floor and not an option: files are content-addressed, so a day of
 * deploys costs the bytes that differ, and an app that had to ask for it would find out from a tab.
 */
export const RETAIN_MIN_AGE_MS = 24 * 3_600_000;

/**
 * The manifests past BOTH bounds, given them newest first. A build's tabs were opened until the
 * next one went live, so its age counts from there — never from its own publish, which for the
 * build just replaced may be weeks ago.
 */
export const droppable = (
  ordered: readonly StoredManifest[],
  builds: number,
  now: number,
  minAgeMs: number,
): readonly StoredManifest[] =>
  ordered.filter((_, at) => {
    const next = ordered[at - 1];
    return at >= builds && next !== undefined && now - next.manifest.publishedAt >= minAgeMs;
  });

const urlsOf = (manifests: readonly StoredManifest[]): readonly string[] =>
  manifests.flatMap(({ manifest }) => manifest.urls);

/**
 * Manifests, then files, then the dropped manifests. Guards against a concurrent publish: a file
 * younger than the grace stays; the manifests are read again before deleting, and any that
 * appeared keeps what it names; the deletes are fenced (`deleteFenced`), so a manifest written
 * after that read still gets back every file it names; a dropped manifest is re-read just before
 * its delete (`deleteManifestIfUnchanged`); a manifest that does not parse stops the sweep. A pod
 * killed mid-fence can lose a file a racing build reuses; that build's next pod puts it back.
 * Returns the files deleted.
 */
export async function sweepRetained(
  scope: RetainedScope,
  builds: number,
  startedAt: number,
  minAgeMs: number = RETAIN_MIN_AGE_MS,
): Promise<number> {
  const manifests = await readManifests(scope);
  if (manifests === undefined) return 0;
  const ordered = [...manifests].sort(
    (a, b) =>
      b.manifest.publishedAt - a.manifest.publishedAt ||
      a.manifest.buildId.localeCompare(b.manifest.buildId),
  );
  const dropped = droppable(ordered, builds, startedAt, minAgeMs);
  if (dropped.length === 0) return 0;
  const droppedAt = new Map(dropped.map(({ key, manifest }) => [key, manifest.publishedAt]));
  const files = await listAll(scope.disk, filesPrefix(scope.prefix));
  const again = await readManifests(scope);
  if (again === undefined) return 0;
  // Still dropped: read the first time as dropped and not re-dated since by a pod of that build
  // booting again (a rollback), which makes it the newest and not ours to drop.
  const stillDropped = (one: StoredManifest): boolean =>
    droppedAt.get(one.key) === one.manifest.publishedAt;
  const named = new Set(
    urlsOf(again.filter((one) => !stillDropped(one))).map((url) =>
      retainedFileKey(scope.prefix, url),
    ),
  );
  const redated = new Set(
    again.filter((one) => droppedAt.has(one.key) && !stillDropped(one)).map(({ key }) => key),
  );
  const cutoff = startedAt - RETAIN_SWEEP_GRACE_MS;
  const doomed = files
    .filter((entry) => !named.has(entry.key))
    // Unknown age is spared, as `sweepOrphans` spares it: never epoch 0, never "old enough".
    .filter((entry) => entry.lastModified !== undefined && entry.lastModified.getTime() < cutoff)
    .map((entry) => entry.key);
  const deleted = await deleteFenced(scope, doomed, (one) => !stillDropped(one));
  const drop = dropped.filter(({ key }) => !redated.has(key));
  await inBatches(drop, ({ key, manifest }) =>
    deleteManifestIfUnchanged(scope, key, manifest.publishedAt),
  );
  return deleted;
}
