// The one reader of `.github/actions/<name>/action.yml` the ci-workflow tests share: its steps.

import type { Step } from '../ci-workflow-read';
import { repoRoot } from '../run';

/** A local composite action's steps, in order; none when the file declares none. */
export async function actionSteps(name: string): Promise<readonly Step[]> {
  const source = await Bun.file(`${repoRoot()}/.github/actions/${name}/action.yml`).text();
  const doc = Bun.YAML.parse(source) as { readonly runs?: { readonly steps?: readonly Step[] } };
  return doc.runs?.steps ?? [];
}
