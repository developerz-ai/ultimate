// `X_JOB_UNREGISTERED`, said at the enqueue: a job no `defineApi()` named is stored under a counter of
// THIS process (`anonymous-job-2`), so a worker in another one parks its row for good and nothing says
// so. A warning in 33.x. The code is `@ultimat3/cli`'s: its gate refuses the same job in the manifest.

import { logger, renderCauseValue } from '@ultimat3/core';
import type { JobDriver } from './driver';
import { declarationSite } from './errors-idempotency';

/** Each job still under its positional name and not yet warned of, with the stack of its `job()`. */
const unnamed = new WeakMap<object, string>();

/** `job()` minted a positional name for `handle`. The stack is what names the job until an export does. */
export function awaitsRegistration(
  handle: object,
  declaredBy: (...args: never[]) => unknown,
): void {
  const holder: { stack?: string } = {};
  Error.captureStackTrace(holder, declaredBy);
  unnamed.set(handle, holder.stack ?? '');
}

/** `handle` carries its export name now: nothing left to warn of. */
export function wasRegistered(handle: object): void {
  unnamed.delete(handle);
}

/**
 * Called by every door that stores a row, after its refusals and before the write — a batch that
 * fails on its second chunk has stored its first. Once per job, never per row. Silent on a queue that
 * says `stored: false`: its only reader is this process, whose registry knows the positional name.
 * `target` is read last, because the fallback facade's `driver` is a getter that can throw.
 */
export function warnUnregistered(
  handle: { readonly name: string },
  target: { readonly driver: JobDriver },
): void {
  const stack = unnamed.get(handle);
  if (stack === undefined || target.driver.stored === false) return;
  unnamed.delete(handle);
  const site = declarationSite(stack, process.cwd());
  const declared = site === undefined ? '' : `, declared at ${site.file}:${site.line},`;
  logger.warn('X_JOB_UNREGISTERED', {
    job: handle.name,
    cause: `job ${renderCauseValue(handle.name)}${declared} is queued under the positional name job() gave it, because no defineApi() call has named it in this process. That name is a counter that moves with the import order: a worker in another process finds no job by it, parks the row for 30 s and claims it again, for good, and says nothing`,
    fix: `import '../apps/web/api/index';   // in the script that enqueues, before it does (the path is from scripts/): the app's API index names every job it lists. If ${site === undefined ? "this job's module" : site.file} is not among them, import it there and add it to jobs: [...]`,
  });
}
