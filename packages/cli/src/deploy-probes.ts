// The probe check of `x deploy verify --manifests`: every readiness, liveness and startup probe of
// the app's containers (`deploy-manifests.ts`), against the paths and ports a role's boot answers
// on. A probe on a path the app never serves is a pod that never goes Ready, or one restarted in a
// loop. The worker's preStop rides on the same report (`deploy-prestop.ts`).

import { errorDocsUrl, isJsonObject, METRICS_PATH, renderCauseValue } from '@ultimat3/core';
import type { ManifestDoc } from './deploy-manifests';
import { appContainers, envValue, listAt, objectAt, readManifests } from './deploy-manifests';
import { preStopFinding } from './deploy-prestop';
import { msg } from './messages';
import { DEFAULT_METRICS_PORT } from './metrics-endpoint';
import type { CommandResult, Finding, JsonValue } from './output';

export const PROBE_CODE = 'X_DEPLOY_PROBE_PATH';

/**
 * What a boot answers, per listener. The scrape listener (`metrics-endpoint.ts`) serves the two
 * health paths and `/metrics`; a role's HTTP listener (`@ultimat3/http`'s server, the sync node)
 * serves the two health paths. Pinned to the real listener by `deploy-probes.test.ts`.
 */
export const HEALTH_PATHS: readonly string[] = ['/healthz', '/readyz'];
export const SCRAPE_PATHS: readonly string[] = [...HEALTH_PATHS, METRICS_PATH];

/** The roles that open an HTTP listener, and the PORT offset each binds: sync is PORT + 1. */
const HTTP_ROLES: ReadonlyMap<string, number> = new Map([
  ['web', 0],
  ['sync', 1],
]);
const DEFAULT_PORT = 3000;
const PROBES = ['startupProbe', 'readinessProbe', 'livenessProbe'] as const;

export interface ManifestFindings {
  /** The probes judged: those of a container running the app's image. */
  readonly probes: number;
  /** Containers on another image, left out: a zero beside `probes: 0` is a set with no workload. */
  readonly otherImages: number;
  readonly findings: readonly Finding[];
}

export interface ProbeReport extends ManifestFindings {
  readonly files: number;
}

/**
 * Where one container's probes may land: the scrape port, and the HTTP port its ROLE binds. No
 * ROLE is `web`, the boot's default. `resolved: false` when a value the ports hang on is not in the
 * manifest: those probes are left ungraded, never judged against a guess.
 */
function listeners(container: unknown) {
  const raw = envValue(container, 'ROLE');
  const role = raw ?? 'web';
  const named = new Map<string, number>();
  for (const port of listAt(container, 'ports')) {
    if (isJsonObject(port) && typeof port['name'] === 'string') {
      named.set(port['name'], Number(port['containerPort']));
    }
  }
  const metricsRaw = envValue(container, 'METRICS_PORT');
  const metrics = Number(metricsRaw ?? DEFAULT_METRICS_PORT);
  const offset = HTTP_ROLES.get(role);
  const portRaw = offset === undefined ? undefined : envValue(container, 'PORT');
  const http = offset === undefined ? undefined : Number(portRaw ?? DEFAULT_PORT) + offset;
  const resolved = raw !== null && metricsRaw !== null && portRaw !== null;
  return { role, named, metrics, http, resolved };
}

/** The verdict on one probe, or none: what is wrong, then what the orchestrator does about it. */
function judge(
  probe: Record<string, unknown>,
  kind: (typeof PROBES)[number],
  on: ReturnType<typeof listeners>,
): string | undefined {
  const http = objectAt(probe, 'httpGet');
  const tcp = objectAt(probe, 'tcpSocket');
  const raw = http['port'] ?? tcp['port'];
  if (raw === undefined) return undefined; // exec / grpc: nothing a path check can read
  const port =
    typeof raw === 'number' || /^\d+$/.test(String(raw)) ? Number(raw) : on.named.get(String(raw));
  if (port === undefined) {
    return `names port ${renderCauseValue(raw)}, which the container declares under no ports[].name: the probe never answers, so the pod never goes Ready, or is restarted in a loop`;
  }
  // tcpSocket: the port is the whole check.
  const path =
    http['port'] === undefined ? undefined : (String(http['path'] ?? '/').split('?')[0] ?? '/');
  if (on.resolved) {
    const served = port === on.metrics ? SCRAPE_PATHS : port === on.http ? HEALTH_PATHS : undefined;
    if (served === undefined) {
      return `targets port ${port}, and ROLE=${on.role} listens on ${[on.http, on.metrics].filter((p) => p !== undefined).join(' and ')} only: the probe never answers, so the pod never goes Ready, or is restarted in a loop`;
    }
    if (path !== undefined && !served.includes(path)) {
      return `reads ${renderCauseValue(path)} on port ${port}, which answers ${served.join(', ')} only: the probe never answers, so the pod never goes Ready, or is restarted in a loop`;
    }
  }
  // `/metrics` answers 200 while a loop is wedged and while the role drains: never a verdict.
  if (path === METRICS_PATH && kind !== 'startupProbe') {
    return `reads ${METRICS_PATH}, which answers 200 while the role's loops are stuck and while it drains — ${kind === 'livenessProbe' ? '/healthz' : '/readyz'} is the one that measures it, so a wedged or draining pod is never caught`;
  }
  return undefined;
}

/** Every finding on the app's containers in a set of documents: each probe, each worker's preStop. */
function judgeSet(docs: readonly ManifestDoc[]): ManifestFindings {
  const { app, other } = appContainers(docs);
  let probes = 0;
  const findings: Finding[] = [];
  for (const container of app) {
    const { at, name, object, spec } = container;
    const on = listeners(spec);
    for (const kind of PROBES) {
      const probe = objectAt(spec, kind);
      if (Object.keys(probe).length === 0) continue;
      probes += 1;
      const verdict = judge(probe, kind, on);
      if (verdict === undefined) continue;
      findings.push({
        code: PROBE_CODE,
        cause: `${object} container ${name}'s ${kind} ${verdict}`,
        fix: `x deploy --method kustomize --image "$IMAGE" --json   # re-emits the chart's probes; in a hand-written ${at}, point ${kind} at ${kind === 'livenessProbe' ? '/healthz' : '/readyz'} on port ${on.http === undefined ? 'metrics' : 'http'}`,
        docs: errorDocsUrl(PROBE_CODE),
        at,
        meta: { object, container: name, probe: kind },
      });
    }
    const hook = preStopFinding(container);
    if (hook !== undefined) findings.push(hook);
  }
  return { probes, otherImages: other.length, findings };
}

/** Every finding in one parsed YAML stream. */
export const probeFindings = (docs: readonly unknown[], at: string): ManifestFindings =>
  judgeSet(docs.map((doc) => ({ at, doc })));

/** The files under `path`, judged as ONE set: the app's image may be named in another file. */
export async function checkProbes(path: string, root: string): Promise<ProbeReport> {
  const { files, docs } = await readManifests(path, root);
  return { files, ...judgeSet(docs) };
}

/**
 * The warnings, on a verdict already decided: `data.warnings[]` for a machine, a line each for a
 * person — `x doctor`'s shape. WARNINGS on `main`: an error would turn red every deploy whose
 * manifests already carry such a probe, which waits for the next major (`X_BREAKING_ON_MAIN`).
 */
export function withProbeWarnings(
  result: CommandResult,
  warnings: readonly Finding[],
): CommandResult {
  if (warnings.length === 0) return result;
  const data = isJsonObject(result.data) ? (result.data as Record<string, JsonValue>) : {};
  return {
    ...result,
    data: {
      ...data,
      warnings: warnings.map((warning) => ({
        code: warning.code,
        cause: warning.cause,
        fix: warning.fix,
        ...(warning.docs === undefined ? {} : { docs: warning.docs }),
        ...(warning.at === undefined ? {} : { at: warning.at }),
        ...(warning.meta === undefined ? {} : { meta: warning.meta }),
      })),
    },
    lines: [
      ...(result.lines ?? []),
      msg('cli.deploy.probeWarnings', { count: warnings.length }),
      ...warnings.map(({ code, cause, fix }) =>
        msg('cli.deploy.probeWarning', { code, cause, fix }),
      ),
    ],
  };
}
