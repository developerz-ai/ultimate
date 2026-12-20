// Single responsibility: which Bun sites a hop still owes a human AFTER its codemods ran. The floor
// edit lists a digest-pinned `FROM` before the gate, and `runtime-pin` may move it onto the
// scaffold's digest during the gate: a site re-read on disk that is no longer below the floor is
// settled, so the report never names a hand step the hop already did.

// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import type { BunManual } from './upgrade-bun-floor';
import { editBunSites } from './upgrade-bun-floor';

/** The sites in `manual` the files under `root` still hold below `floor`, in their order. */
export async function settledManual(
  root: string,
  manual: readonly BunManual[],
  floor: string | undefined,
): Promise<readonly BunManual[]> {
  if (floor === undefined || manual.length === 0) return manual;
  const owed = new Map<string, ReadonlySet<number>>();
  for (const path of new Set(manual.map((site) => site.path))) {
    const file = Bun.file(join(root, path));
    // A file the gate removed holds no site.
    const lines = (await file.exists())
      ? editBunSites(path, await file.text(), floor).manual.map((site) => site.line)
      : [];
    owed.set(path, new Set(lines));
  }
  return manual.filter((site) => owed.get(site.path)?.has(site.line) === true);
}
