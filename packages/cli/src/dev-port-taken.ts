// The port `--port 0` was given, taken by another process before `x dev` bound it. The supervisor
// picked it (`dev-supervisor.ts`), so its child refuses nothing: it says so by its exit code, prints
// nothing on fd 1, and the supervisor picks again. A port somebody typed stays a refusal.

import { isUltimateError } from '@ultimat3/core';
import { MetricsPortInUseError } from './metrics-endpoint';

/** `ULTIMATE_DEV_CHILD` of a child whose port the supervisor picked and can still move; else `1`. */
export const PORT_PICKED = 'port-picked';

/** That child's exit when the port was gone. Beside `DEV_RESTART_EXIT_CODE`, and no other's. */
export const DEV_PORT_TAKEN_EXIT_CODE = 76;

/**
 * Whether another pick ends `error`: the web port, the sync role's beside it, or the scrape port
 * naming one of the two. A `METRICS_PORT` another process holds is not: no pick frees that one.
 */
export const endedByAnotherPort = (error: unknown): boolean =>
  isUltimateError(error) &&
  error.code === 'X_PORT_IN_USE' &&
  !(error instanceof MetricsPortInUseError);
