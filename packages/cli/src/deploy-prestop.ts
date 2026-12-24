// The worker preStop check of `x deploy verify --manifests`: a hook that signals the worker itself,
// written by hand, where the framework has one — the chart's emitted loop, or `x retire --wait`.
// A copy drifts: it signals once (a boot still arming drops it), or waits with no bound (the
// SIGTERM lands with no grace left), and either way a held job is cut with nothing reported.

import { errorDocsUrl } from '@ultimat3/core';
import type { ManifestContainer } from './deploy-manifests';
import { envValue, listAt, objectAt } from './deploy-manifests';
import type { Finding } from './output';
import { workerPreStop } from './templates/scaffold-kustomize-objects';

export const PRESTOP_CODE = 'X_DEPLOY_PRESTOP_INLINE';

/** What sends a signal: `kill`, `process.kill`, `pkill`, `killall`, or the retire's by name. */
const SIGNALS = /\b(?:kill|pkill|killall)\b|USR2/;
/** `x retire`, through a shell, `bun run x --` or the CLI's own file, as an image runs it. */
const RETIRE = /(?:\bx|\bbin\.ts)(?:\s+--)?\s+retire\b/;

/** Whether this is the emitted loop (`workerPreStop`), whatever bound it was rendered with. */
function isEmitted(command: readonly string[]): boolean {
  const seconds = /Date\.now\(\) \+ (\d+) \* 1000/.exec(command[2] ?? '')?.[1];
  return seconds !== undefined && Bun.deepEquals(command, workerPreStop(Number(seconds)));
}

/** The warning on one app container's preStop, or none: only a worker retires. */
export function preStopFinding(container: ManifestContainer): Finding | undefined {
  if (envValue(container.spec, 'ROLE') !== 'worker') return undefined;
  const preStop = objectAt(objectAt(container.spec, 'lifecycle'), 'preStop');
  const command = listAt(objectAt(preStop, 'exec'), 'command').map(String);
  const text = command.join(' ');
  const retires = RETIRE.test(text);
  if (retires ? /--wait\b/.test(text) : !SIGNALS.test(text) || isEmitted(command)) return undefined;
  const { at, name, object } = container;
  return {
    code: PRESTOP_CODE,
    cause: `${object} container ${name}'s preStop ${
      retires
        ? 'runs x retire without --wait, which returns once the signal is sent: the SIGTERM follows at once'
        : 'signals the worker from an inline command, neither the chart`s retire loop nor x retire --wait: a signal sent once is lost while the boot still arms, and an unbounded wait spends the whole grace period'
    }, so a held job is cut at the drain budget instead of finishing`,
    fix: `x deploy --method kustomize --image "$IMAGE" --json   # re-emits the chart's worker preStop; in a hand-written ${at}, set lifecycle.preStop.exec.command to ["bun", "node_modules/@ultimat3/cli/src/bin.ts", "retire", "--wait", "--timeout", "3600s"], the timeout being the retire seconds in terminationGracePeriodSeconds`,
    docs: errorDocsUrl(PRESTOP_CODE),
    at,
    meta: { object, container: name, hook: 'preStop' },
  };
}
