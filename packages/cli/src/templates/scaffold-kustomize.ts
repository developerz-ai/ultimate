// The kustomize tree `x deploy --method kustomize` writes: a `base/` of the chart's objects and one
// `overlays/production/` over it, every object projected from `DeployFacts` — the facts the Helm
// chart renders from. Containers only (axiom 7): core Kubernetes kinds, no operator CRD.

import type { JsonValue } from '../output';
import type { GeneratedFile } from './naming';
import type { DeployFacts } from './scaffold-kustomize-facts';
import { migrateNetworkPolicy, networkPolicy } from './scaffold-kustomize-fences';
import {
  autoscaler,
  deployment,
  ingressObject,
  migrateJob,
  service,
} from './scaffold-kustomize-objects';
import { kubernetesYaml } from './scaffold-kustomize-yaml';

const HEADER =
  '# Written by `x deploy --method kustomize` from docker/helm/values.yaml and app.config.ts.\n' +
  '# Re-run it rather than editing: the next emit overwrites this file.\n';

const docs = (objects: readonly (JsonValue | undefined)[]): string =>
  HEADER +
  objects
    .filter((object): object is JsonValue => object !== undefined)
    .map((object) => `---\n${kubernetesYaml(object)}`)
    .join('');

const kustomization = (body: { readonly [key: string]: JsonValue }): string =>
  HEADER +
  kubernetesYaml({
    apiVersion: 'kustomize.config.k8s.io/v1beta1',
    kind: 'Kustomization',
    ...body,
  });

/** Every object, by base file: what `kustomize build base` renders. */
export function kustomizeObjects(
  facts: DeployFacts,
): Readonly<Record<string, readonly JsonValue[]>> {
  const keep = (list: readonly (JsonValue | undefined)[]): JsonValue[] =>
    list.filter((object): object is JsonValue => object !== undefined);
  return {
    'deployments.yaml': facts.roles.map((role) => deployment(facts, role)),
    'services.yaml': facts.roles.map((role) => service(facts, role)),
    // Before the Job: an applier that keeps the order has fenced the pod it is about to start.
    'networkpolicies.yaml': keep([
      migrateNetworkPolicy(facts),
      ...facts.roles.map((role) => networkPolicy(facts, role)),
    ]),
    'migrate-job.yaml': keep([migrateJob(facts)]),
    'ingress.yaml': keep([ingressObject(facts)]),
    'hpa.yaml': keep(facts.roles.map((role) => autoscaler(facts, role))),
  };
}

/**
 * The files, relative to the emit directory. The overlay carries the namespace and nothing else:
 * the image is the base's, because the migrate Job's name hashes it — a kustomize `images:` edit
 * would move the tag under an unchanged Job name, which the API server refuses as immutable.
 */
export function kustomizeFiles(
  facts: DeployFacts,
  options: { readonly namespace: string | undefined },
): readonly GeneratedFile[] {
  const objects = Object.entries(kustomizeObjects(facts)).filter(([, list]) => list.length > 0);
  return [
    ...objects.map(([file, list]) => ({ path: `base/${file}`, contents: docs(list) })),
    {
      path: 'base/kustomization.yaml',
      contents: kustomization({ resources: objects.map(([file]) => file) }),
    },
    {
      path: 'overlays/production/kustomization.yaml',
      contents: kustomization({
        resources: ['../../base'],
        ...(options.namespace === undefined ? {} : { namespace: options.namespace }),
      }),
    },
  ];
}
