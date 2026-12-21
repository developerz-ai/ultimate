// Single responsibility: which Bun sites a hop still owes a human AFTER its codemods ran. Each
// listed file is re-read on disk: a site `runtime-pin` moved onto the scaffold's digest is settled,
// and one still below the floor is named at the line it holds now, never at the line listed
// before the gate.

// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import type { BunManual } from './upgrade-bun-floor';
import { editBunSites } from './upgrade-bun-floor';
import { isOutsideApp } from './upgrade-bun-inherited';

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
  const owed: BunManual[] = [];
  for (const path of new Set(manual.map((site) => site.path))) {
    // A site outside the app root was listed, never written, and no codemod reaches it: still owed.
    if (isOutsideApp(path)) {
      owed.push(...manual.filter((site) => site.path === path));
      continue;
    }
    const file = Bun.file(join(root, path));
    // A file the gate removed holds no site.
    if (await file.exists()) owed.push(...editBunSites(path, await file.text(), floor).manual);
  }
  return owed;
}
