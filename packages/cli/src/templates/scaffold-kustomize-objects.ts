// The objects `x deploy --method kustomize` writes, as plain values: the same Deployments,
// Services, migrate Job, NetworkPolicies, Ingress and autoscalers `docker/helm/templates/` renders,
// projected from the one `DeployFacts`. `scaffold-kustomize-parity.test.ts` holds the two equal.

import type { JsonValue } from '../output';
import type { DeployFacts, RoleFacts } from './scaffold-kustomize-facts';

type Json = { readonly [key: string]: JsonValue };

/**
 * The worker retire's preStop, the chart's exact command (`_helpers.tpl`): SIGUSR2 to PID 1, then
 * wait — re-signalling every 5 s — until PID 1 is gone or `retireSeconds` pass.
 */
export const workerPreStop = (retireSeconds: number): readonly string[] => [
  'bun',
  '-e',
  `process.kill(1, 'SIGUSR2'); const end = Date.now() + ${retireSeconds} * 1000; for (let n = 1; Date.now() < end; n++) { try { process.kill(1, n % 5 === 0 ? 'SIGUSR2' : 0); } catch { break; } await Bun.sleep(1000); }`,
];

const labels = (facts: DeployFacts, component?: string): Json => ({
  'app.kubernetes.io/name': facts.chart.name,
  'app.kubernetes.io/instance': facts.release,
  'app.kubernetes.io/version': facts.version,
  'app.kubernetes.io/managed-by': 'kustomize',
  ...(component === undefined ? {} : { 'app.kubernetes.io/component': component }),
});

const selector = (facts: DeployFacts, role: string): Json => ({
  'app.kubernetes.io/instance': facts.release,
  'app.kubernetes.io/component': role,
});

const meta = (facts: DeployFacts, name: string, component?: string): Json => ({
  name,
  labels: labels(facts, component),
});

type ContainerRole = Pick<RoleFacts, 'port' | 'resources' | 'retireSeconds' | 'secret'> & {
  readonly name: string;
};

/** The probes a role gets: HTTP roles on their listener, socketless ones on the scrape listener. */
function probes(role: ContainerRole): Json {
  if (role.port !== undefined) {
    return {
      startupProbe: {
        httpGet: { path: '/healthz', port: 'http' },
        periodSeconds: 5,
        failureThreshold: 30,
      },
      readinessProbe: { httpGet: { path: '/readyz', port: 'http' }, periodSeconds: 5 },
      livenessProbe: { httpGet: { path: '/healthz', port: 'http' }, periodSeconds: 15 },
    };
  }
  const replicator = role.name === 'replicator';
  return {
    startupProbe: {
      httpGet: { path: '/metrics', port: 'metrics' },
      periodSeconds: 5,
      failureThreshold: 30,
    },
    readinessProbe: {
      httpGet: { path: replicator ? '/readyz?deep=1' : '/readyz', port: 'metrics' },
      periodSeconds: replicator ? 10 : 5,
    },
    livenessProbe: {
      httpGet: { path: '/healthz', port: 'metrics' },
      periodSeconds: 15,
      failureThreshold: 4,
    },
  };
}

/** The one container spec every role renders; ROLE is the only thing that varies. */
export function container(facts: DeployFacts, role: ContainerRole): Json {
  const scraped = role.name !== 'migrate';
  const env: { name: string; value: string }[] = [{ name: 'ROLE', value: role.name }];
  // The sync node binds PORT + 1, so its PORT is one below the port it listens on.
  if (role.port !== undefined) {
    env.push({ name: 'PORT', value: String(role.name === 'sync' ? role.port - 1 : role.port) });
  }
  if (scraped) env.push({ name: 'METRICS_PORT', value: String(facts.metricsPort) });
  if (!('ULTIMATE_PROCESSES' in facts.env)) env.push({ name: 'ULTIMATE_PROCESSES', value: '1' });
  const ingress = facts.ingress;
  if (role.name === 'sync' && ingress !== undefined && !('APP_URL' in facts.env)) {
    env.push({
      name: 'APP_URL',
      value: `${ingress['tls'] ? 'https' : 'http'}://${String(ingress['host'])}`,
    });
  }
  for (const key of Object.keys(facts.env).sort())
    env.push({ name: key, value: facts.env[key] ?? '' });
  const ports = [
    ...(role.port === undefined ? [] : [{ name: 'http', containerPort: role.port }]),
    ...(scraped ? [{ name: 'metrics', containerPort: facts.metricsPort }] : []),
  ];
  const lifecycle: Json =
    role.port !== undefined
      ? { lifecycle: { preStop: { sleep: { seconds: facts.drain['preStopSleepSeconds'] ?? 0 } } } }
      : role.name === 'worker' && role.retireSeconds > 0
        ? { lifecycle: { preStop: { exec: { command: [...workerPreStop(role.retireSeconds)] } } } }
        : {};
  return {
    name: role.name,
    image: facts.image,
    imagePullPolicy: facts.pullPolicy,
    securityContext: facts.securityContext,
    env,
    envFrom: [{ secretRef: { name: role.secret } }],
    ...(ports.length === 0 ? {} : { ports }),
    ...(scraped ? probes(role) : {}),
    ...lifecycle,
    resources: role.resources,
    volumeMounts: [{ name: 'tmp', mountPath: '/tmp' }],
  };
}

/** The chart's grace helper: preStop sleep, retire, readiness grace, drain budget, margin. */
export function gracePeriod(facts: DeployFacts, role: RoleFacts): number {
  const drain = (key: string): number => facts.drain[key] ?? 0;
  let total = drain('deadlineSeconds') + drain('teardownMarginSeconds');
  if (role.name === 'worker') {
    if (drain('workerDeadlineSeconds') > 0) {
      total = drain('workerDeadlineSeconds') + drain('teardownMarginSeconds');
    }
    total += role.retireSeconds;
  }
  if (role.port !== undefined)
    total += drain('readinessGraceSeconds') + drain('preStopSleepSeconds');
  return total;
}

const tmpVolume = (facts: DeployFacts): JsonValue => [
  { name: 'tmp', emptyDir: { sizeLimit: facts.tmpSizeLimit } },
];

export function deployment(facts: DeployFacts, role: RoleFacts): Json {
  const name = `${facts.fullname}-${role.name}`;
  return {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: meta(facts, name, role.name),
    spec: {
      ...(role.autoscaling === undefined ? { replicas: role.replicas } : {}),
      selector: { matchLabels: selector(facts, role.name) },
      minReadySeconds: facts.minReadySeconds,
      strategy:
        role.name === 'replicator'
          ? { type: 'Recreate' }
          : { type: 'RollingUpdate', rollingUpdate: { maxUnavailable: 0, maxSurge: 1 } },
      template: {
        metadata: { labels: labels(facts, role.name) },
        spec: {
          automountServiceAccountToken: false,
          securityContext: facts.podSecurityContext,
          terminationGracePeriodSeconds: gracePeriod(facts, role),
          containers: [container(facts, role)],
          volumes: tmpVolume(facts),
        },
      },
    },
  };
}

export function service(facts: DeployFacts, role: RoleFacts): Json {
  return {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: meta(facts, `${facts.fullname}-${role.name}`, role.name),
    spec: {
      type: 'ClusterIP',
      // Headless for a role that takes no traffic: a scrape target and a DNS name, no ClusterIP.
      ...(role.port === undefined ? { clusterIP: 'None', publishNotReadyAddresses: true } : {}),
      selector: selector(facts, role.name),
      ports: [
        ...(role.port === undefined ? [] : [{ name: 'http', port: 80, targetPort: 'http' }]),
        { name: 'metrics', port: facts.metricsPort, targetPort: 'metrics' },
      ],
    },
  };
}

/**
 * The release phase as an ordinary object — kubectl and a rendered tree apply it beside the roles,
 * which wait, unready, for the stamp it leaves. Its name hashes the image and the migrate block, so
 * a new image is a new Job rather than an immutable-field refusal of the whole apply. No TTL, unlike
 * the chart's hook: a GitOps self-heal recreates a collected Job, migrating again on every cycle,
 * so a finished one stays until the next release prunes it (or the apply line deletes it).
 */
export function migrateJob(facts: DeployFacts): Json | undefined {
  const migrate = facts.migrate;
  if (migrate === undefined) return undefined;
  const inputs = `${facts.image}|${JSON.stringify(migrate.block)}|${facts.chart.version}`;
  const hash = new Bun.CryptoHasher('sha256').update(inputs).digest('hex').slice(0, 8);
  const base = facts.fullname.slice(0, 46).replace(/-+$/, '');
  return {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: {
      ...meta(facts, `${base}-migrate-${hash}`, 'migrate'),
      // Not a hook — an ordinary object in an early wave: Argo CD applies wave -1 and waits for it
      // to be healthy (a Job: complete) before the roles' wave 0, so a refused rollback rolls none.
      annotations: { 'argocd.argoproj.io/sync-wave': '-1' },
    },
    spec: {
      backoffLimit: migrate.backoffLimit,
      template: {
        metadata: { labels: labels(facts, 'migrate') },
        spec: {
          restartPolicy: 'Never',
          automountServiceAccountToken: false,
          securityContext: facts.podSecurityContext,
          containers: [container(facts, { ...migrate, name: 'migrate' })],
          volumes: tmpVolume(facts),
        },
      },
    },
  };
}

const nonEmpty = (value: JsonValue | undefined): boolean =>
  Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null;

export function networkPolicy(facts: DeployFacts, role: RoleFacts): Json | undefined {
  const policy = facts.networkPolicy;
  if (policy === undefined) return undefined;
  const rule = (port: string, from: JsonValue | undefined): Json => ({
    ports: [{ port, protocol: 'TCP' }],
    ...(nonEmpty(from) ? { from: from ?? null } : {}),
  });
  const egress = policy['egress'];
  return {
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: meta(facts, `${facts.fullname}-${role.name}`, role.name),
    spec: {
      podSelector: { matchLabels: selector(facts, role.name) },
      policyTypes: nonEmpty(egress) ? ['Ingress', 'Egress'] : ['Ingress'],
      ingress: [
        ...(role.port === undefined ? [] : [rule('http', policy['httpFrom'])]),
        rule('metrics', policy['metricsFrom']),
      ],
      ...(nonEmpty(egress) ? { egress: egress ?? null } : {}),
    },
  };
}

export function ingressObject(facts: DeployFacts): Json | undefined {
  const ingress = facts.ingress;
  if (ingress === undefined) return undefined;
  const host = String(ingress['host']);
  const backend = (role: string) => ({
    service: { name: `${facts.fullname}-${role}`, port: { name: 'http' } },
  });
  const sync = facts.roles.some((role) => role.name === 'sync');
  return {
    apiVersion: 'networking.k8s.io/v1',
    kind: 'Ingress',
    metadata: meta(facts, facts.fullname),
    spec: {
      ingressClassName: ingress['className'] ?? null,
      ...(ingress['tls'] ? { tls: [{ hosts: [host], secretName: `${facts.fullname}-tls` }] } : {}),
      rules: [
        {
          host,
          http: {
            paths: [
              ...(sync ? [{ path: '/_x/sync', pathType: 'Prefix', backend: backend('sync') }] : []),
              { path: '/', pathType: 'Prefix', backend: backend('web') },
            ],
          },
        },
      ],
    },
  };
}

export function autoscaler(facts: DeployFacts, role: RoleFacts): Json | undefined {
  const scaling = role.autoscaling;
  if (scaling === undefined) return undefined;
  const type = scaling['type'] === 'External' ? 'External' : 'Pods';
  const target = {
    metric: { name: scaling['metric'] ?? null },
    target: { type: 'AverageValue', averageValue: String(scaling['targetAverageValue']) },
  };
  const name = `${facts.fullname}-${role.name}`;
  return {
    apiVersion: 'autoscaling/v2',
    kind: 'HorizontalPodAutoscaler',
    metadata: meta(facts, name, role.name),
    spec: {
      scaleTargetRef: { apiVersion: 'apps/v1', kind: 'Deployment', name },
      minReplicas: scaling['minReplicas'] ?? null,
      maxReplicas: scaling['maxReplicas'] ?? null,
      metrics: [type === 'External' ? { type, external: target } : { type, pods: target }],
      behavior: {
        scaleUp: { stabilizationWindowSeconds: 30 },
        scaleDown: { stabilizationWindowSeconds: 300 },
      },
    },
  };
}
