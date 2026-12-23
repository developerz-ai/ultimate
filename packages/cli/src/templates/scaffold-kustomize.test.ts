// The kustomize renderer's switches that the chart's defaults leave off — ingress, sync, an
// autoscaled worker — and the refusals of values a render could not use. Always runs; the
// helm-backed half of the parity lives in `scaffold-kustomize-parity.test.ts`.

import { describe, expect, test } from 'bun:test';
import { isJsonObject, isUltimateError } from '@ultimat3/core';
import { names } from './naming';
import { helmFiles } from './scaffold-helm';
import { kustomizeObjects } from './scaffold-kustomize';
import { applySets, deployFacts } from './scaffold-kustomize-facts';

const values = (): Record<string, unknown> => {
  const text = helmFiles(names('shop')).find((file) => file.path === 'docker/helm/values.yaml');
  const parsed: unknown = Bun.YAML.parse(String(text?.contents));
  return isJsonObject(parsed) ? parsed : {};
};
const CHART = { name: 'shop', version: '0.1.0', appVersion: '0.1.0' };
const facts = (sets: readonly string[]) =>
  deployFacts({
    values: applySets(values(), ['--set-string', 'image.repository=ghcr.io/o/shop', ...sets]),
    chart: CHART,
    release: 'shop',
  });
const json = (sets: readonly string[]) => JSON.stringify(kustomizeObjects(facts(sets)));

/** The Deployment named `name`, asserted present: a missing one fails here, never passes later. */
function deploymentNamed(
  objects: ReturnType<typeof kustomizeObjects>,
  name: string,
): Record<string, unknown> {
  const found = objects['deployments.yaml']?.find(
    (object) =>
      isJsonObject(object) &&
      isJsonObject(object['metadata']) &&
      object['metadata']['name'] === name,
  );
  if (!isJsonObject(found)) return expect.unreachable(`no Deployment ${name} was rendered`);
  return found;
}

/** Its one container. */
function containerOf(deployment: Record<string, unknown>): Record<string, unknown> | undefined {
  const spec = deployment['spec'];
  const template = isJsonObject(spec) ? spec['template'] : undefined;
  const pod = isJsonObject(template) ? template['spec'] : undefined;
  const containers = isJsonObject(pod) ? pod['containers'] : undefined;
  const first: unknown = Array.isArray(containers) ? containers[0] : undefined;
  return isJsonObject(first) ? first : undefined;
}

describe('unit · the kustomize renderer, switches on', () => {
  const ON = [
    '--set',
    'ingress.enabled=true',
    '--set',
    'roles.sync.enabled=true',
    '--set',
    'roles.worker.autoscaling.enabled=true',
  ];

  test('ingress routes /_x/sync to the sync Service, and sync is told its page origin', () => {
    const objects = kustomizeObjects(facts(ON));
    expect(JSON.stringify(objects['ingress.yaml'])).toContain('"path":"/_x/sync"');
    const env = containerOf(deploymentNamed(objects, 'shop-sync'))?.['env'];
    expect(env).toContainEqual({ name: 'APP_URL', value: 'https://shop.example.com' });
    // sync binds PORT + 1, so PORT is one below the port the chart says it listens on.
    expect(env).toContainEqual({ name: 'PORT', value: '3000' });
    expect(containerOf(deploymentNamed(objects, 'shop-sync'))?.['ports']).toContainEqual({
      name: 'http',
      containerPort: 3001,
    });
  });

  test('an autoscaled worker has an External HPA and no fixed replica count', () => {
    const objects = kustomizeObjects(facts(ON));
    expect(JSON.stringify(objects['hpa.yaml'])).toContain('"type":"External"');
    const spec = deploymentNamed(objects, 'shop-worker')['spec'];
    // The Deployment and its spec exist, so an absent `replicas` is the HPA's, not a lost object.
    expect(isJsonObject(spec) && isJsonObject(spec['template'])).toBe(true);
    expect(isJsonObject(spec) && 'replicas' in spec).toBe(false);
  });

  test('a 64-character tag stays whole in the image; the version label is cut to 63', () => {
    const tag = `${'a'.repeat(62)}.b`;
    const objects = kustomizeObjects(facts(['--set-string', `image.tag=${tag}`]));
    const web = deploymentNamed(objects, 'shop-web');
    expect(containerOf(web)?.['image']).toBe(`ghcr.io/o/shop:${tag}`);
    for (const object of Object.values(objects).flat()) {
      const labels =
        isJsonObject(object) && isJsonObject(object['metadata'])
          ? object['metadata']['labels']
          : undefined;
      const version = isJsonObject(labels) ? String(labels['app.kubernetes.io/version']) : '';
      // A label value: at most 63 characters, alphanumeric at both ends.
      expect(version).toMatch(/^[A-Za-z0-9]([-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$/);
    }
    expect(
      String(
        isJsonObject(web['metadata']) &&
          isJsonObject(web['metadata']['labels']) &&
          web['metadata']['labels']['app.kubernetes.io/version'],
      ),
    ).toBe('a'.repeat(62));
  });

  test('every label value is one the API server takes, from any appVersion and chart name', () => {
    const objects = kustomizeObjects(
      deployFacts({
        values: applySets(values(), ['--set-string', 'image.repository=ghcr.io/o/shop']),
        chart: { name: `${'n'.repeat(62)}-x`, version: '0.1.0', appVersion: '1.0.0+build.5' },
        release: 'shop',
      }),
    );
    const labels = (value: unknown): readonly [string, unknown][] =>
      isJsonObject(value)
        ? Object.entries(value).flatMap(([key, item]) =>
            (key === 'labels' || key === 'matchLabels') && isJsonObject(item)
              ? Object.entries(item)
              : labels(item),
          )
        : Array.isArray(value)
          ? value.flatMap(labels)
          : [];
    const all = labels(objects);
    expect(all).toContainEqual(['app.kubernetes.io/version', '1.0.0_build.5']);
    expect(all).toContainEqual(['app.kubernetes.io/name', 'n'.repeat(62)]);
    const refused = ([, value]: readonly [string, unknown]): boolean =>
      typeof value !== 'string' || !/^(?:[A-Za-z0-9]([-\w.]{0,61}[A-Za-z0-9])?)?$/.test(value);
    expect(all.filter(refused)).toEqual([]);
  });

  test('an APP_URL in env wins over the ingress host, as in the chart', () => {
    expect(json([...ON, '--set', 'env.APP_URL=https://cdn.example.com'])).not.toContain(
      'https://shop.example.com"}',
    );
  });

  test('the migrate Job has no TTL: a GitOps self-heal would recreate it and migrate again', () => {
    const [job] = kustomizeObjects(facts([]))['migrate-job.yaml'] ?? [];
    const spec = isJsonObject(job) ? job['spec'] : undefined;
    expect(isJsonObject(spec) && isJsonObject(spec['template'])).toBe(true);
    expect(isJsonObject(spec) && 'ttlSecondsAfterFinished' in spec).toBe(false);
  });

  test('egress: [] turns filtering off — Ingress only, no egress block', () => {
    const sets = ['--set', 'networkPolicy.egress=null'];
    const policies = JSON.stringify(kustomizeObjects(facts(sets))['networkpolicies.yaml']);
    expect(policies).toContain('"policyTypes":["Ingress"]');
    expect(policies).not.toContain('"egress"');
  });
});

/** The migrate Job's own NetworkPolicy, or `undefined` when none was rendered. */
const migratePolicy = (sets: readonly string[], change?: (policy: object) => object) => {
  const base = values();
  const tree = applySets(
    change === undefined
      ? base
      : { ...base, networkPolicy: change(base['networkPolicy'] as object) },
    ['--set-string', 'image.repository=ghcr.io/o/shop', ...sets],
  );
  const objects = kustomizeObjects(deployFacts({ values: tree, chart: CHART, release: 'shop' }));
  return (objects['networkpolicies.yaml'] ?? []).find(
    (object) => isJsonObject(object) && JSON.stringify(object).includes('"name":"shop-migrate"'),
  ) as
    | { metadata: Record<string, unknown>; spec: Record<string, unknown> & { egress?: unknown[] } }
    | undefined;
};

describe('unit · the migrate Job holds the schema owner`s URL, so its pod is fenced too', () => {
  test('it reaches what the roles reach, never cloud metadata, and answers nobody', () => {
    const policy = migratePolicy([]);
    const [job] = kustomizeObjects(facts([]))['migrate-job.yaml'] ?? [];
    expect(policy?.spec).toMatchObject({
      podSelector: {
        matchLabels: {
          'app.kubernetes.io/instance': 'shop',
          'app.kubernetes.io/component': 'migrate',
        },
      },
      policyTypes: ['Ingress', 'Egress'],
    });
    // Applied with the Job by `data.apply`'s label, and in its Argo wave — where NetworkPolicy
    // sorts before Job — never beside the roles, after the pod it fences has gone.
    expect(policy?.metadata).toMatchObject({
      labels: { 'app.kubernetes.io/component': 'migrate' },
      annotations: { 'argocd.argoproj.io/sync-wave': '-1' },
    });
    expect(JSON.stringify(job)).toContain('"argocd.argoproj.io/sync-wave":"-1"');
    // No ingress rule under the Ingress type: nothing may open a connection to it.
    expect(policy?.spec).not.toHaveProperty('ingress');
    const defaults = (values()['networkPolicy'] as { egress: unknown[] }).egress;
    expect(policy?.spec.egress).toEqual(defaults);
    expect(JSON.stringify(defaults)).toContain('169.254.0.0/16');
  });

  test('a narrowed egress never cuts the migrate off its database: its rules are added', () => {
    // The roles go through a pooler; the migrate Job dials the server itself, in no rule here.
    const rule = { to: [{ ipBlock: { cidr: '10.0.12.7/32' } }], ports: [{ port: 6432 }] };
    const policy = migratePolicy([], (own) => ({ ...own, egress: [rule] }));
    const defaults = (values()['networkPolicy'] as { egress: unknown[] }).egress;
    expect(policy?.spec.egress).toEqual([...defaults, rule]);
  });

  test('filtering off, policies off or no migrate Job: nothing of the kind is added', () => {
    const open = migratePolicy([], (own) => ({ ...own, egress: [] }));
    expect(open?.spec['policyTypes']).toEqual(['Ingress']);
    expect(open?.spec).not.toHaveProperty('egress');
    expect(migratePolicy(['--set', 'networkPolicy.enabled=false'])).toBeUndefined();
    expect(migratePolicy(['--set', 'migrate.enabled=false'])).toBeUndefined();
    // The guard above can fail: the same lookup finds it when both are on.
    expect(migratePolicy([])).toBeDefined();
  });

  test('its file comes before the Job`s, so an applier that keeps the order creates it first', () => {
    const files = Object.keys(kustomizeObjects(facts([])));
    expect(files).toContain('networkpolicies.yaml');
    expect(files).toContain('migrate-job.yaml');
    expect(files.indexOf('networkpolicies.yaml')).toBeLessThan(files.indexOf('migrate-job.yaml'));
  });
});

describe('unit · values a render could not use are refused', () => {
  const code = (run: () => unknown): unknown => {
    try {
      run();
    } catch (error) {
      return isUltimateError(error) ? error.code : error;
    }
    return expect.unreachable('rendered values it must refuse');
  };

  test('no Secret for a role', () => {
    expect(code(() => facts(['--set-string', 'existingSecret=']))).toBe('X_CONFIG_INVALID');
  });

  test('no image repository', () => {
    expect(
      code(() =>
        deployFacts({
          values: applySets(values(), ['--set-string', 'image.repository=']),
          chart: {},
          release: 'shop',
        }),
      ),
    ).toBe('X_CONFIG_INVALID');
  });

  test('a __proto__ key in a --set stays a key, never the prototype', () => {
    const out = applySets({}, ['--set', '__proto__.polluted=1']);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(Object.hasOwn(out, '__proto__')).toBe(true);
  });
});
