// `x doctor`'s agent-kit fact: the managed skills and agents against the disk (`app-kit.ts`), as
// findings with the fix, an absent `.claude/kit.json` included. Never the verdict: `x verify` is.

import { kitVerdict } from './app-kit-disk';
import type { Finding } from './output';

export async function kitWarnings(root: string): Promise<readonly Finding[]> {
  const verdict = await kitVerdict(root);
  return verdict.findings;
}
