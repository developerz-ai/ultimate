// 33.7.0: the liveness probe of a role on the scrape listener has a grace of its own. It had the pod's,
// and a restart by the probe runs the worker's preStop too, so a worker that was really stuck had its
// whole retire, an hour by default, before the kubelet put a working one in its place.

import type { Codemod } from './codemod';
import { editSnippets } from './engine-edits';

const HELPERS = 'docker/helm/templates/_helpers.tpl';
const PROBE =
  '  livenessProbe:\n    httpGet: { path: /healthz, port: metrics }\n    periodSeconds: 15';
const GRACE =
  '    terminationGracePeriodSeconds: {{ max 1 (add (int (default $root.Values.drain.deadlineSeconds (ternary $root.Values.drain.workerDeadlineSeconds 0 (eq $role "worker")))) (int $root.Values.drain.teardownMarginSeconds)) }}';

export const codemod: Codemod = {
  id: 'helm-liveness-grace',
  since: '33.7.0',
  summary: `${HELPERS} ends a stuck worker, scheduler or replicator within its drain, not after the worker's retire`,
  run: (app) => editSnippets(app, HELPERS, [{ from: PROBE, to: `${PROBE}\n${GRACE}` }]),
};
