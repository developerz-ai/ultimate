// Single responsibility: which Bun sites a hop still owes a human AFTER its codemods ran. Each
// listed file is re-read on disk: a site `runtime-pin` moved onto the scaffold's digest is settled,
// and one still below the floor is named at the line it holds now, never at the line listed
// before the gate.

// why: Bun has no realpath primitive; a symlink's target decides whose pin it is.
import { realpath } from 'node:fs/promises';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import type { BunManual } from './upgrade-bun-floor';
import { editBunSites } from './upgrade-bun-floor';
import { isOutsideApp, resolvesOutside } from './upgrade-bun-inherited';

/**
 * The sites the files `manual` names still hold below `floor`, re-scanned in `manual`'s file order.
 * Each file's sites come from its FINAL text, never matched against the listed lines: a codemod
 * that inserts a line above a stale pin moves it, and a match by line would drop it unreported.
 */
export async function settledManual(
  root: string,
  manual: readonly BunManual[],
  floor: string | undefined,
): Promise<readonly BunManual[]> {
  if (floor === undefined || manual.length === 0) return manual;
  // Grouped once, in first-listed order: a filter per file was quadratic in the sites listed.
  const byPath = new Map<string, BunManual[]>();
  for (const site of manual) {
    const group = byPath.get(site.path);
    if (group === undefined) byPath.set(site.path, [site]);
    else group.push(site);
  }
  const realRoot = await realpath(root);
  const owed: BunManual[] = [];
  for (const [path, listed] of byPath) {
    const file = Bun.file(join(root, path));
    // A site outside the app root, by path or by a symlink's target, was listed and never written,
    // and no codemod writes there: still owed as listed. A rescan would drop a raisable one.
    const outside =
      isOutsideApp(path) ||
      ((await file.exists()) && (await resolvesOutside(realRoot, join(root, path))));
    if (outside) owed.push(...listed);
    // A file the gate removed holds no site.
    else if (await file.exists()) owed.push(...editBunSites(path, await file.text(), floor).manual);
  }
  return owed;
}
