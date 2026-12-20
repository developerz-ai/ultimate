// The probe check of `x deploy verify --manifests`: every readiness, liveness and startup probe in
// the rendered manifests, against the paths and ports a role's boot actually answers on. A probe on
// a path the app never serves is a pod that never goes Ready, or one restarted in a loop.

// why: Bun exposes no path primitives; a directory walk yields relative names to join and report.
import { join } from 'node:path';
import { errorDocsUrl, isJsonObject, METRICS_PATH, renderCauseValue } from '@ultimat3/core';
import { BadFlagError } from './errors';
import { msg } from './messages';
import { DEFAULT_METRICS_PORT } from './metrics-endpoint';
import type { CommandResult, Finding, JsonValue } from './output';
import { posixRelative } from './posix-path';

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
const WORKLOADS = ['Deployment', 'StatefulSet', 'DaemonSet', 'Job', 'CronJob', 'ReplicaSet', 'Pod'];

export interface ProbeReport {
  readonly files: number;
  readonly probes: number;
  readonly findings: readonly Finding[];
}

const obj = (value: unknown, key: string): Record<string, unknown> => {
  const next = isJsonObject(value) ? value[key] : undefined;
  return isJsonObject(next) ? next : {};
};
const list = (value: unknown, key: string): readonly unknown[] => {
  const next = isJsonObject(value) ? value[key] : undefined;
  return Array.isArray(next) ? next : [];
};

/** A workload's pod spec, through a CronJob's extra level too. */
function podSpec(doc: Record<string, unknown>): Record<string, unknown> {
  if (doc['kind'] === 'Pod') return obj(doc, 'spec');
  const spec = doc['kind'] === 'CronJob' ? obj(obj(doc, 'spec'), 'jobTemplate') : doc;
  return obj(obj(obj(spec, 'spec'), 'template'), 'spec');
}

/** Where one container's probes may land: the scrape port, and the HTTP port its ROLE binds. */
function listeners(container: unknown) {
  const env = new Map<string, string>();
  for (const entry of list(container, 'env')) {
    if (isJsonObject(entry) && typeof entry['name'] === 'string' && 'value' in entry) {
      env.set(entry['name'], String(entry['value']));
    }
  }
  const role = env.get('ROLE');
  const named = new Map<string, number>();
  for (const port of list(container, 'ports')) {
    if (isJsonObject(port) && typeof port['name'] === 'string') {
      named.set(port['name'], Number(port['containerPort']));
    }
  }
  const metrics = Number(env.get('METRICS_PORT') ?? DEFAULT_METRICS_PORT);
  const offset = role === undefined ? undefined : HTTP_ROLES.get(role);
  const http = offset === undefined ? undefined : Number(env.get('PORT') ?? DEFAULT_PORT) + offset;
  return { role, named, metrics, http };
}

/** The verdict on one probe, or none: what is wrong, then what the orchestrator does about it. */
function judge(
  probe: Record<string, unknown>,
  kind: (typeof PROBES)[number],
  on: ReturnType<typeof listeners>,
): string | undefined {
  const http = obj(probe, 'httpGet');
  const tcp = obj(probe, 'tcpSocket');
  const raw = http['port'] ?? tcp['port'];
  if (raw === undefined) return undefined; // exec / grpc: nothing a path check can read
  const port =
    typeof raw === 'number' || /^\d+$/.test(String(raw)) ? Number(raw) : on.named.get(String(raw));
  if (port === undefined) {
    return `names port ${renderCauseValue(raw)}, which the container declares under no ports[].name: the probe never answers, so the pod never goes Ready, or is restarted in a loop`;
  }
  const served = port === on.metrics ? SCRAPE_PATHS : port === on.http ? HEALTH_PATHS : undefined;
  if (served === undefined) {
    const role = on.role === undefined ? 'a container with no ROLE' : `ROLE=${on.role}`;
    return `targets port ${port}, and ${role} listens on ${[on.http, on.metrics].filter((p) => p !== undefined).join(' and ')} only: the probe never answers, so the pod never goes Ready, or is restarted in a loop`;
  }
  if (http['port'] === undefined) return undefined; // tcpSocket: the port is the whole check
  const path = String(http['path'] ?? '/').split('?')[0] ?? '/';
  if (!served.includes(path)) {
    return `reads ${renderCauseValue(path)} on port ${port}, which answers ${served.join(', ')} only: the probe never answers, so the pod never goes Ready, or is restarted in a loop`;
  }
  // `/metrics` answers 200 while a loop is wedged and while the role drains: never a verdict.
  if (path === METRICS_PATH && kind !== 'startupProbe') {
    return `reads ${METRICS_PATH}, which answers 200 while the role's loops are stuck and while it drains — ${kind === 'livenessProbe' ? '/healthz' : '/readyz'} is the one that measures it, so a wedged or draining pod is never caught`;
  }
  return undefined;
}

/** Every probe finding in one parsed YAML stream. */
export function probeFindings(
  docs: readonly unknown[],
  at: string,
): { probes: number; findings: Finding[] } {
  let probes = 0;
  const findings: Finding[] = [];
  for (const doc of docs) {
    if (!isJsonObject(doc) || !WORKLOADS.includes(String(doc['kind']))) continue;
    const name = String(obj(doc, 'metadata')['name'] ?? '?');
    const spec = podSpec(doc);
    for (const container of [...list(spec, 'initContainers'), ...list(spec, 'containers')]) {
      const on = listeners(container);
      for (const kind of PROBES) {
        const probe = obj(container, kind);
        if (Object.keys(probe).length === 0) continue;
        probes += 1;
        const verdict = judge(probe, kind, on);
        if (verdict === undefined) continue;
        const cname = String(isJsonObject(container) ? container['name'] : '?');
        findings.push({
          code: PROBE_CODE,
          cause: `${String(doc['kind'])}/${name} container ${cname}'s ${kind} ${verdict}`,
          fix: `x deploy --method kustomize --image "$IMAGE" --json   # re-emits the chart's probes; in a hand-written ${at}, point ${kind} at ${kind === 'livenessProbe' ? '/healthz' : '/readyz'} on port ${on.http === undefined ? 'metrics' : 'http'}`,
          docs: errorDocsUrl(PROBE_CODE),
          at,
          meta: { object: `${String(doc['kind'])}/${name}`, container: cname, probe: kind },
        });
      }
    }
  }
  return { probes, findings };
}

/** Every `*.yaml` / `*.yml` below a directory, sorted; a path that is neither is refused. */
async function yamlUnder(dir: string): Promise<readonly string[]> {
  try {
    const found = await Array.fromAsync(new Bun.Glob('**/*.{yaml,yml}').scan({ cwd: dir }));
    return found.sort().map((file) => join(dir, file));
  } catch {
    throw new BadFlagError({
      flag: 'manifests',
      command: 'deploy verify',
      reason: 'it names no file and no directory to read manifests from',
      fix: 'x deploy --method kustomize --image "$IMAGE" --emit docker/kustomize --json && x deploy verify --manifests docker/kustomize --json',
    });
  }
}

/**
 * The files under `path` (a file, or a directory walked for `*.yaml` / `*.yml`). A file holding
 * `{{` is a chart TEMPLATE, not a manifest — `helm template` it first — and is skipped, unread.
 */
export async function checkProbes(path: string, root: string): Promise<ProbeReport> {
  const files = (await Bun.file(path).exists()) ? [path] : await yamlUnder(path);
  let probes = 0;
  let read = 0;
  const findings: Finding[] = [];
  for (const file of files) {
    const text = await Bun.file(file).text();
    if (text.includes('{{')) continue;
    let parsed: unknown;
    try {
      parsed = Bun.YAML.parse(text);
    } catch {
      continue; // not YAML a cluster would accept either: kubectl reports that, not this check
    }
    read += 1;
    // The manifest a finding names: app-relative with `/` on every OS, else the path as given.
    const shown = posixRelative(root, file);
    const one = probeFindings(
      Array.isArray(parsed) ? parsed : [parsed],
      shown.startsWith('..') ? file : shown || file,
    );
    probes += one.probes;
    findings.push(...one.findings);
  }
  return { files: read, probes, findings };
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
