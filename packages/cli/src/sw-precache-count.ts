// The line `x build --target static` says about the files a worker fetches ahead, for every visitor, on
// a first visit. The count is the build's own report's (`static-report.ts`, `precached`).

import { msg } from './messages';
import { SERVICE_WORKER_PATH } from './sw-artifacts';

/** The row under the inventory's own (`renderStaticReport`). */
export const precachedRow = (files: number): string =>
  msg('cli.build.precached', { path: SERVICE_WORKER_PATH, files });
