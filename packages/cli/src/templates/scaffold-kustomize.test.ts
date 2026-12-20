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
const facts = (sets: readonly string[]) =>
  deployFacts({
    values: applySets(values(), ['--set-string', 'image.repository=ghcr.io/o/shop', ...sets]),
    chart: { name: 'shop', version: '0.1.0', appVersion: '0.1.0' },
    release: 'shop',
  });
const json = (sets: readonly string[]) => JSON.stringify(kustomizeObjects(facts(sets)));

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
    const rendered = json(ON);
    expect(rendered).toContain('{"name":"APP_URL","value":"https://shop.example.com"}');
    // sync binds PORT + 1, so PORT is one below the port the chart says it listens on.
    expect(rendered).toContain('{"name":"PORT","value":"3000"},{"name":"METRICS_PORT"');
  });

  test('an autoscaled worker has an External HPA and no fixed replica count', () => {
    const objects = kustomizeObjects(facts(ON));
    expect(JSON.stringify(objects['hpa.yaml'])).toContain('"type":"External"');
    const worker = objects['deployments.yaml']?.find((object) =>
      JSON.stringify(object).includes('"name":"shop-worker"'),
    );
    expect(
      isJsonObject(worker) && isJsonObject(worker['spec']) && 'replicas' in worker['spec'],
    ).toBe(false);
  });

  test('an APP_URL in env wins over the ingress host, as in the chart', () => {
    expect(json([...ON, '--set', 'env.APP_URL=https://cdn.example.com'])).not.toContain(
      'https://shop.example.com"}',
    );
  });

  test('egress: [] turns filtering off — Ingress only, no egress block', () => {
    const sets = ['--set', 'networkPolicy.egress=null'];
    const policies = JSON.stringify(kustomizeObjects(facts(sets))['networkpolicies.yaml']);
    expect(policies).toContain('"policyTypes":["Ingress"]');
    expect(policies).not.toContain('"egress"');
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
