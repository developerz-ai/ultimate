// `X_TEST_FAILED`, the one finding a red `bun test` run earns from the gate and from `x test` alike:
// the files that failed in its cause, and the first of them, alone, in its fix.

import { errorDocsUrl } from '@ultimat3/core';
import type { Finding } from './output';
import { type ReproduceOptions, reproduceFor } from './test-reproduce';

/** The failing files shown in a cause; the rest are counted. */
const SHOWN_FAILING = 5;

/** `plan` narrowed to one file, alone: the rerun of a failure that is not the whole suite again. */
const narrowedTo = (plan: ReproduceOptions, file: string): ReproduceOptions => ({
  workers: 1,
  filter: file,
  ...(plan.type === undefined ? {} : { type: plan.type }),
  ...(plan.isolate === true ? { isolate: true } : {}),
  ...(plan.seed === undefined ? {} : { seed: plan.seed }),
  ...(plan.passthrough === undefined ? {} : { passthrough: plan.passthrough }),
});

/**
 * `X_TEST_FAILED`. With the failing files read out of bun's output, the cause names them and the
 * fix reruns the first one alone — rerunning the selection that just failed is the line the
 * reader already ran. Only when bun named no file is the fix the whole reproduction.
 * `X_TEST_SHARD_FAILED` was the `--worker` rerun's and went with it: registered, unthrown.
 */
export const failureOf = (
  code: number,
  files: number,
  plan: ReproduceOptions,
  failing: readonly string[] = [],
): Finding => {
  const first = failing[0];
  const more = failing.length > SHOWN_FAILING ? ` (+${failing.length - SHOWN_FAILING} more)` : '';
  const named =
    first === undefined ? '' : `; failing: ${failing.slice(0, SHOWN_FAILING).join(', ')}${more}`;
  return {
    code: 'X_TEST_FAILED',
    cause: `${plan.type ?? 'test'} run exited ${code} across ${plan.workers} worker(s) (${files} file(s))${named}`,
    fix: reproduceFor(first === undefined ? plan : narrowedTo(plan, first)),
    docs: errorDocsUrl('X_TEST_FAILED'),
  };
};
