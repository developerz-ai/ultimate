// The NetworkPolicies `x deploy --method kustomize` writes: one per role, the chart's own
// (`docker/helm/templates/networkpolicy.yaml`), and one for the migrate Job (the chart's
// `migrate-networkpolicy.yaml`), whose pod holds the schema owner's DATABASE_URL and could otherwise
// ask the cloud metadata endpoint for the node's.

import { isJsonObject } from '@ultimat3/core';
import type { JsonValue } from '../output';
import { names } from './naming';
import { helmFiles } from './scaffold-helm';
import type { DeployFacts, RoleFacts } from './scaffold-kustomize-facts';
import type { Json } from './scaffold-kustomize-objects';
import { meta, selector } from './scaffold-kustomize-objects';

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

/** `networkPolicy.egress` as `x new` writes it: every backend, never metadata or link-local. */
function chartEgress(): readonly JsonValue[] {
  const values = helmFiles(names('app')).find((file) => file.path === 'docker/helm/values.yaml');
  const parsed: unknown = Bun.YAML.parse(String(values?.contents));
  const policy = isJsonObject(parsed) ? parsed['networkPolicy'] : undefined;
  const egress = isJsonObject(policy) ? policy['egress'] : undefined;
  return Array.isArray(egress) ? (egress as readonly JsonValue[]) : [];
}

/**
 * The migrate Job's own. Its egress is the chart's DEFAULT list plus the app's rules, never the
 * app's alone: a list narrowed to what the roles dial (a pooler) may leave out the server migrate
 * dials, and a Job cut off from it holds every deploy. It opens no port, so no ingress rule; in the
 * Job's Argo wave, where a NetworkPolicy sorts first. The chart's (`migrate-networkpolicy.yaml`) has
 * the same spec and is a hook, because its Job is one.
 */
export function migrateNetworkPolicy(facts: DeployFacts): Json | undefined {
  const policy = facts.networkPolicy;
  if (policy === undefined || facts.migrate === undefined) return undefined;
  const own = policy['egress'];
  const defaults = chartEgress();
  const added = (Array.isArray(own) ? own : []).filter(
    (rule: JsonValue) => !defaults.some((known) => Bun.deepEquals(known, rule)),
  );
  return {
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: {
      ...meta(facts, `${facts.fullname}-migrate`, 'migrate'),
      annotations: { 'argocd.argoproj.io/sync-wave': '-1' },
    },
    spec: {
      podSelector: { matchLabels: selector(facts, 'migrate') },
      ...(nonEmpty(own)
        ? { policyTypes: ['Ingress', 'Egress'], egress: [...defaults, ...added] }
        : { policyTypes: ['Ingress'] }),
    },
  };
}
