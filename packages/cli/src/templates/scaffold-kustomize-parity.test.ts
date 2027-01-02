// The kustomize projection against the Helm one, over ONE set of facts. Two layers: the probe and
// preStop blocks read off the scaffolded `_helpers.tpl` itself (always runs), and — where a `helm`
// binary is on PATH — every Deployment, Service, migrate Job, NetworkPolicy, Ingress and HPA of a
// real `helm template`, field for field, against what `kustomizeObjects` renders.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun has no mkdtemp; the chart is written to a real directory helm reads.
import { mkdtempSync, rmSync } from 'node:fs';
// why: Bun exposes no tmpdir().
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { isJsonObject } from '@ultimat3/core';
import { helmDrainOverrides } from '../cmd-deploy-drain';
import type { JsonValue } from '../output';
import { names } from './naming';
import { helmFiles } from './scaffold-helm';
import { kustomizeObjects } from './scaffold-kustomize';
import { applySets, deployFacts } from './scaffold-kustomize-facts';
import { workerPreStop } from './scaffold-kustomize-objects';

const APP = names('shop');
const chartFile = (path: string): string =>
  String(helmFiles(APP).find((file) => file.path === `docker/helm/${path}`)?.contents ?? '');
const parse = (text: string): Record<string, unknown> => {
  const parsed: unknown = Bun.YAML.parse(text);
  return isJsonObject(parsed) ? parsed : {};
};

/** The facts for one set of `--set` pairs, exactly as the helm path would pass them. */
const factsFor = (sets: readonly string[], egress?: readonly JsonValue[]) => {
  const values = parse(chartFile('values.yaml'));
  const policy = values['networkPolicy'];
  if (egress !== undefined && isJsonObject(policy)) policy['egress'] = egress;
  return deployFacts({
    values: applySets(values, sets),
    chart: parse(chartFile('Chart.yaml')),
    release: 'shop',
  });
};

/** Nothing to drain in, and no margin after it: what a probe's grace comes to is 0. */
const NO_DRAIN = ['deadlineSeconds', 'workerDeadlineSeconds', 'teardownMarginSeconds'].flatMap(
  (key) => ['--set', `drain.${key}=0`],
);

const IMAGE = ['--set-string', 'image.repository=ghcr.io/o/shop', '--set-string', 'image.tag=1.2'];

/** `_helpers.tpl`'s lines with Go-template comments removed. */
const helperLines = (): readonly string[] =>
  chartFile('templates/_helpers.tpl')
    .replace(/\{\{-?\s*\/\*[\s\S]*?\*\/\s*-?\}\}/g, '')
    .split('\n')
    .filter((line) => line.trim() !== '');

/**
 * The probe block of one branch, its one `if eq $role "replicator"` resolved for `role`, parsed.
 * `nth` 0 is the HTTP-role branch, 1 the socketless one.
 */
const graced = (line: string): string =>
  line.replace(
    /\{\{ max 1 \(add \(int \(default \$root\.Values\.drain\.deadlineSeconds \(ternary \$root\.Values\.drain\.workerDeadlineSeconds 0 \(eq \$role "worker"\)\)\)\) \(int \$root\.Values\.drain\.teardownMarginSeconds\)\) \}\}/,
    '35',
  );

function chartProbes(nth: number, role: string): unknown {
  const lines = helperLines();
  const starts = lines.flatMap((line, index) => (/^ {2}startupProbe:/.test(line) ? [index] : []));
  const start = starts[nth] ?? -1;
  expect(start).toBeGreaterThan(-1);
  const out: string[] = [];
  let branch: 'all' | 'if' | 'else' = 'all';
  for (const line of lines.slice(start)) {
    if (/\{\{-? if eq \$role "replicator" \}\}/.test(line)) branch = 'if';
    else if (branch !== 'all' && /\{\{-? else \}\}/.test(line)) branch = 'else';
    else if (branch !== 'all' && /\{\{-? end \}\}/.test(line)) branch = 'all';
    // The one value of a probe that the chart works out: here with the numbers it is installed with.
    else if (/^ +terminationGracePeriodSeconds: \{\{/.test(line)) out.push(graced(line));
    else if (/\{\{/.test(line)) break;
    else if (branch === 'all' || (branch === 'if') === (role === 'replicator')) out.push(line);
  }
  return Bun.YAML.parse(out.join('\n'));
}

const probesOf = (container: unknown) => {
  const c = isJsonObject(container) ? container : {};
  return {
    startupProbe: c['startupProbe'],
    readinessProbe: c['readinessProbe'],
    livenessProbe: c['livenessProbe'],
  };
};

const containerOf = (deployment: unknown): unknown => {
  const spec = isJsonObject(deployment) ? deployment['spec'] : undefined;
  const template = isJsonObject(spec) ? spec['template'] : undefined;
  const pod = isJsonObject(template) ? template['spec'] : undefined;
  const containers = isJsonObject(pod) ? pod['containers'] : undefined;
  return Array.isArray(containers) ? containers[0] : undefined;
};

const roleDeployment = (sets: readonly string[], role: string): unknown =>
  kustomizeObjects(factsFor(sets))['deployments.yaml']?.find(
    (object) => isJsonObject(object) && JSON.stringify(object).includes(`"name":"shop-${role}"`),
  );

describe('unit · the kustomize probes are the chart`s probes', () => {
  test('an HTTP role probes its listener exactly as _helpers.tpl does', () => {
    expect(probesOf(containerOf(roleDeployment(IMAGE, 'web')))).toEqual(
      chartProbes(0, 'web') as never,
    );
  });

  for (const role of ['worker', 'scheduler', 'replicator']) {
    test(`${role} probes its scrape listener exactly as _helpers.tpl does`, () => {
      const sets = [...IMAGE, '--set', `roles.${role}.enabled=true`];
      expect(probesOf(containerOf(roleDeployment(sets, role)))).toEqual(
        chartProbes(1, role) as never,
      );
    });
  }

  test('the liveness probe names a grace of its own: what the role drains in, and never its retire', () => {
    const probed = (sets: readonly string[], role: string) =>
      probesOf(
        containerOf(
          roleDeployment([...IMAGE, '--set', `roles.${role}.enabled=true`, ...sets], role),
        ),
      ).livenessProbe;
    const grace = (terminationGracePeriodSeconds: number) =>
      expect.objectContaining({ terminationGracePeriodSeconds });
    for (const role of ['worker', 'scheduler', 'replicator']) {
      expect(probed([], role)).toEqual(grace(35));
    }
    // The worker's own budget is the worker's alone, with a retire before it or none.
    for (const workerRetireMs of [0, 120_000]) {
      const drain = helmDrainOverrides({ workerDeadlineMs: 90_000, workerRetireMs });
      expect(probed(drain, 'worker')).toEqual(grace(100));
      expect(probed(drain, 'scheduler')).toEqual(grace(35));
    }
    // Kubernetes refuses a probe's grace below 1, and a pod's may be 0.
    for (const role of ['worker', 'scheduler', 'replicator']) {
      expect(probed(NO_DRAIN, role)).toEqual(grace(1));
    }
  });

  test('the worker preStop is the chart`s command, retireSeconds substituted', () => {
    const line = helperLines().find((entry) => entry.includes("process.kill(1, 'SIGUSR2')"));
    const chart = String(Bun.YAML.parse(String(line).trim().replace(/^- /, '')));
    expect(workerPreStop(3600)[2]).toBe(chart.replace('{{ int $cfg.retireSeconds }}', '3600'));
  });

  test('grace periods are the chart`s sum, and move with the drain overrides', () => {
    const grace = (sets: readonly string[], role: string): unknown => {
      const deployment = roleDeployment(sets, role);
      const spec = isJsonObject(deployment) ? deployment['spec'] : undefined;
      const template = isJsonObject(spec) ? spec['template'] : undefined;
      const pod = isJsonObject(template) ? template['spec'] : undefined;
      return isJsonObject(pod) ? pod['terminationGracePeriodSeconds'] : undefined;
    };
    expect([grace(IMAGE, 'web'), grace(IMAGE, 'worker'), grace(IMAGE, 'scheduler')]).toEqual([
      45, 3635, 35,
    ]);
    const drain = helmDrainOverrides({ deadlineMs: 60_000, workerRetireMs: 0 });
    expect([grace([...IMAGE, ...drain], 'web'), grace([...IMAGE, ...drain], 'worker')]).toEqual([
      80, 70,
    ]);
    expect(JSON.stringify(roleDeployment([...IMAGE, ...drain], 'worker'))).not.toContain('preStop');
  });
});

// ---- the whole render, against a real helm ------------------------------------------------------

const HELM = Bun.which('helm');
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The objects `helm template` renders for `sets`, keyed `Kind/name`, normalized. */
async function helmRender(sets: readonly string[]): Promise<Map<string, unknown>> {
  const dir = mkdtempSync(join(tmpdir(), 'x-kustomize-parity-'));
  dirs.push(dir);
  for (const file of helmFiles(APP)) await Bun.write(join(dir, file.path), file.contents);
  const proc = Bun.spawnSync(
    [
      String(HELM),
      'template',
      'shop',
      join(dir, 'docker', 'helm'),
      '--kube-version',
      '1.30.0',
      ...sets,
    ],
    { timeout: 60_000 },
  );
  expect({ code: proc.exitCode, stderr: proc.stderr.toString() }).toEqual({ code: 0, stderr: '' });
  const docs: unknown = Bun.YAML.parse(proc.stdout.toString());
  return keyed(Array.isArray(docs) ? docs : [docs]);
}

/** Helm's own bookkeeping dropped: the managed-by label, the hook annotations, the Job's hash. */
function keyed(objects: readonly unknown[]): Map<string, unknown> {
  const out = new Map<string, unknown>();
  const text = (value: unknown): string =>
    JSON.stringify(value)
      .replaceAll(/"app\.kubernetes\.io\/managed-by":"[^"]*",?/g, '')
      .replaceAll(/,}/g, '}')
      .replaceAll(/-migrate-[0-9a-f]{8}"/g, '-migrate"');
  for (const object of objects) {
    if (!isJsonObject(object)) continue;
    const normalized = JSON.parse(text(object)) as Record<string, unknown>;
    const metadata = normalized['metadata'];
    if (isJsonObject(metadata)) delete metadata['annotations'];
    out.set(
      `${String(normalized['kind'])}/${String(isJsonObject(metadata) && metadata['name'])}`,
      normalized,
    );
  }
  return out;
}

const OVERRIDES = [
  ['the defaults'],
  [
    'sync, replicator, ingress and an autoscaled worker on, drains raised',
    '--set',
    'roles.sync.enabled=true',
    '--set',
    'roles.replicator.enabled=true',
    '--set',
    'ingress.enabled=true',
    '--set',
    'roles.worker.autoscaling.enabled=true',
    ...helmDrainOverrides({
      deadlineMs: 40_000,
      workerDeadlineMs: 90_000,
      workerRetireMs: 120_000,
    }),
  ],
  [
    'a worker with a budget of its own and no retire',
    ...helmDrainOverrides({ workerDeadlineMs: 90_000, workerRetireMs: 0 }),
  ],
  [
    'every drain at 0, all roles on',
    '--set',
    'roles.sync.enabled=true',
    '--set',
    'roles.replicator.enabled=true',
    ...NO_DRAIN,
  ],
] as const;

/** The `networkPolicy.egress` lists an app may set in place of the chart's default. */
const EGRESS: Readonly<Record<string, readonly JsonValue[]>> = {
  // Narrowed to a pooler, with one default rule repeated: the roles get exactly this, the migrate
  // Job the chart's defaults and then the one rule they lack.
  'an app`s own list': [
    { to: [{ namespaceSelector: {} }] },
    { to: [{ ipBlock: { cidr: '10.0.12.7/32' } }], ports: [{ port: 6432, protocol: 'TCP' }] },
  ],
  'filtering off': [],
};

/** Both renders, object for object: helm's own bookkeeping dropped (`keyed`). */
async function expectSameObjects(sets: readonly string[], egress?: readonly JsonValue[]) {
  const json =
    egress === undefined ? [] : ['--set-json', `networkPolicy.egress=${JSON.stringify(egress)}`];
  const helm = await helmRender([...IMAGE, ...sets, ...json]);
  // The two charts the chart renders only where a CRD is served: never a kustomize object.
  for (const key of [...helm.keys()]) {
    if (/^(ServiceMonitor|PrometheusRule|ConfigMap)\//.test(key)) helm.delete(key);
    // The one field the two differ on, by design: the chart's hook Job is collected after a
    // day; the tree's has no TTL, since a GitOps self-heal would recreate it and migrate again.
    const job = helm.get(key);
    if (key.startsWith('Job/') && isJsonObject(job) && isJsonObject(job['spec'])) {
      delete job['spec']['ttlSecondsAfterFinished'];
    }
  }
  const kustomize = keyed(
    Object.values(kustomizeObjects(factsFor([...IMAGE, ...sets], egress))).flat(),
  );
  // Named, so two renders that both dropped the migrate Job's fence are not "equal".
  expect([...helm.keys()]).toContain('NetworkPolicy/shop-migrate');
  expect([...kustomize.keys()].sort()).toEqual([...helm.keys()].sort());
  for (const [key, object] of helm)
    expect({ [key]: kustomize.get(key) }).toEqual({ [key]: object });
}

describe.skipIf(HELM === null)(
  'unit · helm template and the kustomize base, object for object',
  () => {
    // Each case spawns a real `helm template`: a cold runner takes past bun's 5 s default, so the
    // test gets the spawn's own bound.
    for (const [label, ...sets] of OVERRIDES) {
      test(label, () => expectSameObjects(sets), 60_000);
    }
    for (const [label, egress] of Object.entries(EGRESS)) {
      test(`networkPolicy.egress: ${label}`, () => expectSameObjects([], egress), 60_000);
    }
  },
);
