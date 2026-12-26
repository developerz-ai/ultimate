// A deadline-stopped step keeps its WHOLE output under the app's `.x/`: the finding's 4,000-char
// tail leaves out the verdicts a reader needs, so the uncut text gets a file the finding names.

// why: Bun ships no path-join/mkdir primitive; the artifact is a path under the app's own `.x/`.
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { StepExpiry } from './verify-deadline';
import { redactedText } from './verify-stalled-redact';
import type { VerifyStepName } from './verify-step';

/**
 * Save the whole stopped-step output, uncut. Best effort: a step timed out on a read-only or
 * missing root still gets its verdict, with no artifact path named in the finding.
 * Returns the root-relative path the finding should name, or nothing when nothing was written.
 */
export async function saveStoppedOutput(
  root: string,
  step: VerifyStepName,
  runId: string,
  expiry: StepExpiry,
): Promise<string | undefined> {
  const parts = [
    ...(expiry.settled?.map((run) => run.output ?? '') ??
      (expiry.failed?.output === undefined ? [] : [expiry.failed.output])),
    ...expiry.inFlight.flatMap((run) => (run.output === undefined ? [] : [run.output])),
  ];
  const relative = join('.x', `verify-timeout-${step}-${runId}.log`);
  try {
    await mkdir(join(root, '.x'), { recursive: true });
    const text = redactedText(parts.join('\n'));
    await writeFile(join(root, relative), text, { flag: 'wx', mode: 0o600 });
    return relative;
  } catch {
    return undefined;
  }
}
