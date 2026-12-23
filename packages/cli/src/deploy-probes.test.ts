// The probe check against real files and a real listener: the served paths are what a booted scrape
// listener answers, a `x deploy --method kustomize` emit is clean, and each way a hand-written
// manifest misses the app is a warning that never moves the verdict.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun has no mkdtemp or recursive remove; these fixtures are synchronous.
import { mkdirSync, writeFileSync } from 'node:fs';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { isUltimateError } from '@ultimat3/core';
import { REQUIRED_BUN } from './app-root';
import { deployCommand } from './cmd-deploy';
import { runDeployVerify } from './cmd-deploy-verify';
import { checkProbes, PROBE_CODE, probeFindings, SCRAPE_PATHS } from './deploy-probes';
import { appRoot, contextFor, frozen, removeAppRoots } from './deploy-verify-fixture';
import { startMetricsEndpoint } from './metrics-endpoint';
import { parseArgs } from './parse';
import { SPECS } from './registry';

afterAll(removeAppRoots);

/** One Deployment of `role` whose one container carries `probes`, on the chart's two ports. */
const workload = (role: string, probes: Record<string, unknown>, env: object[] = []) => ({
  kind: 'Deployment',
  metadata: { name: `shop-${role}` },
  spec: {
    template: {
      spec: {
        containers: [
          {
            name: role,
            env: [
              { name: 'ROLE', value: role },
              ...(role === 'web' ? [{ name: 'PORT', value: '3000' }] : []),
              { name: 'METRICS_PORT', value: '9090' },
              ...env,
            ],
            ports: [
              ...(role === 'web' ? [{ name: 'http', containerPort: 3000 }] : []),
              { name: 'metrics', containerPort: 9090 },
            ],
            ...probes,
          },
        ],
      },
    },
  },
});
const get = (path: string, port: string | number) => ({ httpGet: { path, port } });
/** One Deployment with exactly these containers: what a sidecar or a third-party image is. */
const deployment = (name: string, containers: readonly object[], kind = 'Deployment') => ({
  kind,
  metadata: { name },
  spec: { template: { spec: { containers } } },
});
const APP_IMAGE = 'ghcr.io/o/shop';
/** A worker on the app's image: what tells the check which image is the app's. */
const appWorker = deployment('shop-worker', [
  { name: 'worker', image: `${APP_IMAGE}:1.2`, env: [{ name: 'ROLE', value: 'worker' }] },
]);
const codesOf = (docs: readonly unknown[]) =>
  probeFindings(docs, 'k.yaml').findings.map((f) => f.meta?.['probe']);

describe('unit · the paths a boot serves', () => {
  test('the scrape listener answers every path the check accepts, and 404s one it refuses', async () => {
    const endpoint = startMetricsEndpoint({ port: 0, hostname: '127.0.0.1', role: 'worker' });
    try {
      for (const path of SCRAPE_PATHS) {
        const status = (await fetch(`${endpoint.url}${path}`)).status;
        expect({ path, served: status !== 404 }).toEqual({ path, served: true });
      }
      expect((await fetch(`${endpoint.url}/livez`)).status).toBe(404);
    } finally {
      endpoint.stop();
    }
  });
});

describe('unit · X_DEPLOY_PROBE_PATH, per probe', () => {
  test('the chart`s own probes pass', () => {
    const docs = [
      workload('web', {
        startupProbe: get('/healthz', 'http'),
        readinessProbe: get('/readyz', 'http'),
        livenessProbe: get('/healthz', 'http'),
      }),
      workload('worker', {
        startupProbe: get('/metrics', 'metrics'),
        readinessProbe: get('/readyz', 'metrics'),
        livenessProbe: get('/healthz', 'metrics'),
      }),
      workload('replicator', { readinessProbe: get('/readyz?deep=1', 'metrics') }),
    ];
    expect(probeFindings(docs, 'k.yaml')).toEqual({ probes: 7, findings: [], otherImages: 0 });
  });

  test('liveness on /metrics — the hand-written clusters` drift — is flagged; startup on it is not', () => {
    expect(
      codesOf([
        workload('worker', {
          startupProbe: get('/metrics', 'metrics'),
          livenessProbe: get('/metrics', 'metrics'),
        }),
      ]),
    ).toEqual(['livenessProbe']);
  });

  test('a path no listener answers, on either port', () => {
    expect(
      codesOf([
        workload('web', {
          livenessProbe: get('/livez', 'http'),
          readinessProbe: get('/metrics', 'http'),
        }),
      ]),
    ).toEqual(['readinessProbe', 'livenessProbe']);
  });

  test('a port the container never names, or a number nothing binds', () => {
    expect(
      codesOf([
        workload('worker', {
          readinessProbe: get('/readyz', 'http'),
          livenessProbe: { tcpSocket: { port: 3000 } },
        }),
      ]),
    ).toEqual(['readinessProbe', 'livenessProbe']);
  });

  test('sync binds PORT + 1, and a probe on that number is served', () => {
    const sync = workload('sync', { readinessProbe: get('/readyz', 3001) }, [
      { name: 'PORT', value: '3000' },
    ]);
    expect(codesOf([sync])).toEqual([]);
    expect(
      codesOf([
        workload('sync', { readinessProbe: get('/readyz', 3000) }, [
          { name: 'PORT', value: '3000' },
        ]),
      ]),
    ).toEqual(['readinessProbe']);
  });

  test('no ROLE on the app`s image is web, as the boot reads it, and a blank PORT is 3000', () => {
    const web = (env: object[], path: string) =>
      deployment('shop-web', [
        {
          name: 'web',
          // Another tag of the same repository: a base and an overlay need not agree on it.
          image: `${APP_IMAGE}@sha256:${'0'.repeat(64)}`,
          env,
          ports: [{ name: 'http', containerPort: 3000 }],
          readinessProbe: get(path, 'http'),
        },
      ]);
    const blank = [
      { name: 'ROLE', value: ' ' },
      { name: 'PORT', value: '' },
    ];
    for (const env of [[], blank]) {
      expect(probeFindings([appWorker, web(env, '/readyz')], 'k.yaml').probes).toBe(1);
      expect(codesOf([appWorker, web(env, '/readyz')])).toEqual([]);
      expect(codesOf([appWorker, web(env, '/ready')])).toEqual(['readinessProbe']);
    }
  });

  test('a container on another image is never judged: a database, a bus, an exporter sidecar', () => {
    const postgres = deployment(
      'postgres',
      [
        {
          name: 'postgres',
          image: 'postgres:18-alpine',
          ports: [{ name: 'pg', containerPort: 5432 }],
          readinessProbe: { tcpSocket: { port: 'pg' } },
        },
      ],
      'StatefulSet',
    );
    const nats = deployment('nats', [
      {
        name: 'nats',
        image: 'nats:2-alpine',
        envFrom: [{ secretRef: { name: 'nats' } }],
        livenessProbe: get('/healthz?js-enabled-only=true', 8222),
      },
    ]);
    const worker = workload('worker', { livenessProbe: get('/livez', 'metrics') });
    const pod = worker.spec.template.spec as { containers: object[] };
    pod.containers.push({
      name: 'exporter',
      image: 'prom/statsd-exporter:v0.28.0',
      livenessProbe: get('/metrics', 9102),
    });
    const { probes, findings, otherImages } = probeFindings([postgres, nats, worker], 'k.yaml');
    // The app's own bad probe is still the one finding, beside the sidecar.
    expect(findings.map((finding) => finding.meta?.['container'])).toEqual(['worker']);
    expect({ probes, otherImages }).toEqual({ probes: 1, otherImages: 3 });
    // Alone, with no container that names a ROLE anywhere: still not the app.
    expect(probeFindings([postgres], 'k.yaml')).toEqual({
      probes: 0,
      findings: [],
      otherImages: 1,
    });
  });

  test('an ULTIMATE_* variable marks the app`s container where no ROLE does', () => {
    const web = deployment('shop-web', [
      {
        name: 'web',
        image: `${APP_IMAGE}:1.2`,
        env: [{ name: 'ULTIMATE_PROCESSES', value: '1' }],
        livenessProbe: get('/livez', 3000),
      },
    ]);
    expect(codesOf([web])).toEqual(['livenessProbe']);
  });

  test('a repeated env name is read as Kubernetes reads it: the last entry wins', () => {
    // values.yaml `env.PORT` lands after the chart's own PORT; the pod listens on 4000.
    const web = workload('web', { readinessProbe: get('/readyz', 3000) }, [
      { name: 'PORT', value: '4000' },
    ]);
    expect(codesOf([web])).toEqual(['readinessProbe']);
    const moved = workload('web', { readinessProbe: get('/readyz', 4000) }, [
      { name: 'PORT', value: '4000' },
    ]);
    expect(codesOf([moved])).toEqual([]);
  });

  test('a ROLE or port the manifest does not state is ungraded, never guessed', () => {
    const fromSecret = { valueFrom: { secretKeyRef: { name: 's', key: 'ROLE' } } };
    // ROLE from a Secret: the port check would grade a role it cannot see.
    const hidden = workload('worker', { readinessProbe: get('/readyz', 3000) });
    const env = hidden.spec.template.spec.containers[0]?.env ?? [];
    env.splice(0, 1, { name: 'ROLE', ...fromSecret } as never);
    expect(codesOf([hidden])).toEqual([]);
    // ROLE absent, envFrom present: the Secret may set it.
    const borrowed = workload('worker', { readinessProbe: get('/readyz', 3000) });
    const container = borrowed.spec.template.spec.containers[0] as Record<string, unknown>;
    container['image'] = `${APP_IMAGE}:1.2`;
    container['env'] = [];
    container['envFrom'] = [{ secretRef: { name: 's' } }];
    expect(codesOf([appWorker, borrowed])).toEqual([]);
    // Still graded where nothing depends on it: /metrics never measures readiness on any port.
    container['readinessProbe'] = get('/metrics', 'metrics');
    expect(codesOf([appWorker, borrowed])).toEqual(['readinessProbe']);
  });

  test('a kind: List is walked: its Deployments are checked like any other', () => {
    const bad = workload('worker', { livenessProbe: get('/metrics', 'metrics') });
    expect(codesOf([{ kind: 'List', apiVersion: 'v1', items: [bad] }])).toEqual(['livenessProbe']);
    expect(codesOf([{ kind: 'DeploymentList', items: [bad] }])).toEqual(['livenessProbe']);
  });

  test('the finding is coded, located and carries a runnable fix', () => {
    const [finding] = probeFindings(
      [workload('worker', { livenessProbe: get('/metrics', 'metrics') })],
      'k8s/app.yaml',
    ).findings;
    expect(finding).toMatchObject({
      code: PROBE_CODE,
      at: 'k8s/app.yaml',
      meta: { object: 'Deployment/shop-worker' },
    });
    expect(finding?.fix.startsWith('x deploy --method kustomize --image "$IMAGE" --json')).toBe(
      true,
    );
  });
});

describe('unit · x deploy verify --manifests', () => {
  test('a kustomize emit is clean, end to end through both commands', async () => {
    const root = appRoot();
    const emitted = await deployCommand.run({
      args: parseArgs(
        ['deploy', '--method', 'kustomize', '--image', 'ghcr.io/o/shop:1.2', '--emit', 'out'],
        SPECS,
      ),
      cwd: root,
      runner: () => expect.unreachable('kustomize spawns nothing'),
      env: {},
      bunVersion: REQUIRED_BUN,
    });
    expect(emitted.ok).toBe(true);
    const result = await runDeployVerify(contextFor(['--manifests', 'out'], root), frozen());
    expect(result).toMatchObject({ ok: true, data: { files: 6, probes: 9 } });
    expect(JSON.stringify(result.data)).not.toContain(PROBE_CODE);
  });

  test('a bad probe is a WARNING: ok stays true, data.warnings and a line carry it', async () => {
    const root = appRoot();
    mkdirSync(join(root, 'k8s'));
    writeFileSync(
      join(root, 'k8s', 'worker.yaml'),
      Bun.YAML.stringify(workload('worker', { livenessProbe: get('/metrics', 'metrics') })),
    );
    // A chart template is not a manifest: skipped, never parsed into a false finding.
    writeFileSync(join(root, 'k8s', 'tpl.yaml'), 'kind: Deployment\nname: {{ .Release.Name }}\n');
    // A rendered manifest whose `{{` is quoted data is one: read, its bad probe reported.
    const quoted = workload('scheduler', { livenessProbe: get('/metrics', 'metrics') });
    writeFileSync(
      join(root, 'k8s', 'scheduler.yaml'),
      Bun.YAML.stringify({
        ...quoted,
        metadata: { ...quoted.metadata, annotations: { note: 'say {{ hi }}' } },
      }),
    );
    const result = await runDeployVerify(contextFor(['--manifests', 'k8s'], root), frozen());
    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({
      files: 2,
      warnings: [
        { code: PROBE_CODE, at: 'k8s/scheduler.yaml' },
        { code: PROBE_CODE, at: 'k8s/worker.yaml' },
      ],
    });
    expect(result.lines?.some((line) => line.includes(PROBE_CODE))).toBe(true);
  });

  test('--manifests alone refuses every live-only flag: no sample, so it would check none', async () => {
    const root = appRoot();
    mkdirSync(join(root, 'k8s'));
    const refused = async (argv: readonly string[]) =>
      runDeployVerify(contextFor(['--manifests', 'k8s', ...argv], root), frozen()).then(
        () => expect.unreachable('a static check reported a live flag as passed'),
        (error: unknown) => (isUltimateError(error) ? [error.code, error.cause] : error),
      );
    for (const [flag, value] of [
      ['build', 'b2'],
      ['window', '30s'],
      ['interval', '2s'],
      ['timeout', '5m'],
      ['idle-ok', 'mail'],
    ] as const) {
      const [code, cause] = (await refused([`--${flag}`, value])) as [string, string];
      expect({ flag, code, named: cause.includes(`--${flag}`) }).toEqual({
        flag,
        code: 'X_CLI_BAD_FLAG',
        named: true,
      });
    }
  });

  test('the app`s image is learned across files, and a database beside it is left out', async () => {
    const root = appRoot();
    mkdirSync(join(root, 'k8s'));
    const write = (file: string, doc: unknown) =>
      writeFileSync(join(root, 'k8s', file), Bun.YAML.stringify(doc));
    write('a-web.yaml', {
      ...deployment('shop-web', [
        { name: 'web', image: `${APP_IMAGE}:1.2`, readinessProbe: get('/ready', 3000) },
      ]),
    });
    write('b-worker.yaml', appWorker);
    write(
      'c-pg.yaml',
      deployment('postgres', [
        { name: 'postgres', image: 'postgres:18', readinessProbe: { tcpSocket: { port: 5432 } } },
      ]),
    );
    const report = await checkProbes(join(root, 'k8s'), root);
    expect(report).toMatchObject({ files: 3, probes: 1, otherImages: 1 });
    expect(report.findings.map((finding) => finding.at)).toEqual(['k8s/a-web.yaml']);
    const result = await runDeployVerify(contextFor(['--manifests', 'k8s'], root), frozen());
    expect(result.data).toMatchObject({ probes: 1, otherImages: 1 });
  });

  test('a path that is neither a file nor a directory is refused, naming the flag', async () => {
    const root = appRoot();
    const refused = await checkProbes(join(root, 'nope'), root).catch((error: unknown) => error);
    expect(isUltimateError(refused) ? refused.code : refused).toBe('X_CLI_BAD_FLAG');
  });
});
