// `errors.explain`'s rows for `x deploy` and `x deploy verify`, split out of `mcp-errors.ts` under
// the 500-line ceiling. Spread into `CLI_FIXES` there, whose `Record<CliErrorCode, string>` is
// still what makes a code without a row a build error.

import type { CliErrorCode } from './error-codes';

export const DEPLOY_FIXES = {
  X_DEPLOY_FAILED: 'x deploy --json   # the finding carries the command to re-run directly',
  X_DEPLOY_BUILD_UNSTAMPED:
    "x build --target docker --json   # stamps BUILD_ID into the image; or set BUILD_ID in the image's environment",
  X_DEPLOY_UNSTABLE:
    'x deploy verify --url https://app.example.com --json   # samples.byStatus and samples.byBuild name what interrupted it',
  X_DEPLOY_QUEUE_UNSERVED:
    'x jobs list --json   # then WORKER_QUEUES=<queue> on a worker Deployment, or --idle-ok <queue> on x deploy verify for a scale-to-zero pool',
  X_DEPLOY_BUILD_MISMATCH:
    'x deploy verify --url https://app.example.com --build "$BUILD_ID" --json   # the id CI stamped; meta.byBuild names what answered',
  X_DEPLOY_ENV_MISSING: 'x env init --production --json',
  X_DEPLOY_PROBE_PATH:
    'x deploy --method kustomize --image "$IMAGE" --json   # re-emits the probes the chart declares; a hand-written manifest: liveness /healthz, readiness /readyz, on port http (web, sync) or metrics (every other role)',
  X_DEPLOY_PRESTOP_INLINE:
    'x deploy --method kustomize --image "$IMAGE" --json   # re-emits the worker preStop; a hand-written manifest runs: x retire --wait --timeout <retire seconds>',
} as const satisfies Partial<Record<CliErrorCode, string>>;
