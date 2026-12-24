// The deploy facts both Kubernetes projections render from: the chart's own `values.yaml`, with the
// `--set` pairs `x deploy --method helm` passes applied on top. One input, two renderers — the
// Go templates under `docker/helm/templates` and `scaffold-kustomize.ts`; never a second fact path.

import { isJsonObject, renderCauseValue, UltimateError } from '@ultimat3/core';
import type { JsonValue } from '../output';

/** One serving role, as `docker/helm`'s `range $role, $cfg := .Values.roles` sees it. */
export interface RoleFacts {
  readonly name: string;
  readonly replicas: number;
  /** The port the role LISTENS on; absent for a role that opens no HTTP socket. */
  readonly port: number | undefined;
  readonly resources: JsonValue;
  readonly retireSeconds: number;
  readonly secret: string;
  readonly autoscaling: Readonly<Record<string, JsonValue>> | undefined;
}

export interface DeployFacts {
  readonly chart: { readonly name: string; readonly version: string; readonly appVersion: string };
  readonly release: string;
  /** The chart's `fullname` helper: the release alone when it already contains the chart's name. */
  readonly fullname: string;
  readonly image: string;
  /** The tag as a label value: an OCI tag runs to 128 characters, a label to 63. */
  readonly version: string;
  readonly pullPolicy: string;
  readonly env: Readonly<Record<string, string>>;
  readonly metricsPort: number;
  readonly tmpSizeLimit: string;
  readonly podSecurityContext: JsonValue;
  readonly securityContext: JsonValue;
  readonly drain: Readonly<Record<string, number>>;
  readonly minReadySeconds: number;
  /** Enabled roles only, in key order: helm ranges a map sorted, and so does this. */
  readonly roles: readonly RoleFacts[];
  readonly migrate:
    | (Omit<RoleFacts, 'name' | 'replicas' | 'autoscaling'> & {
        readonly backoffLimit: number;
        readonly block: JsonValue;
      })
    | undefined;
  readonly networkPolicy: Readonly<Record<string, JsonValue>> | undefined;
  readonly ingress: Readonly<Record<string, JsonValue>> | undefined;
}

const VALUES = 'docker/helm/values.yaml';

const invalid = (what: string, fix: string): UltimateError =>
  new UltimateError({ code: 'X_CONFIG_INVALID', cause: `${VALUES} ${what}`, fix });

/** An own data property, never a setter: a `__proto__` key stays a key, not a prototype swap. */
const own = (node: Record<string, unknown>, key: string, value: unknown): void => {
  Object.defineProperty(node, key, { value, enumerable: true, writable: true, configurable: true });
};

/**
 * `--set a.b=c` / `--set-string a.b=c`, the pairs the helm path hands `helm upgrade`, applied to
 * the parsed values. `--set` types its value as helm does (an integer, `true`/`false`, `null`
 * deletes the key); `--set-string` never does. Only the dotted-key form the deploy path emits: no
 * list index, no escaped comma.
 */
export function applySets(
  values: Record<string, unknown>,
  args: readonly string[],
): Record<string, unknown> {
  const out = structuredClone(values);
  for (let index = 0; index + 1 < args.length; index += 2) {
    const flag = args[index];
    const pair = args[index + 1] ?? '';
    const eq = pair.indexOf('=');
    if ((flag !== '--set' && flag !== '--set-string') || eq <= 0) continue;
    const raw = pair.slice(eq + 1);
    const value: unknown =
      flag === '--set-string'
        ? raw
        : /^-?\d+$/.test(raw)
          ? Number(raw)
          : raw === 'true' || raw === 'false'
            ? raw === 'true'
            : raw;
    const keys = pair.slice(0, eq).split('.');
    let node: Record<string, unknown> = out;
    for (const key of keys.slice(0, -1)) {
      const next = Object.hasOwn(node, key) ? node[key] : undefined;
      const child: Record<string, unknown> = isJsonObject(next) ? next : {};
      own(node, key, child);
      node = child;
    }
    const leaf = keys[keys.length - 1] ?? '';
    // helm's own rule: `--set key=null` deletes the key, so the chart's default is gone too.
    if (flag === '--set' && raw === 'null') Reflect.deleteProperty(node, leaf);
    else own(node, leaf, value);
  }
  return out;
}

/**
 * `value` as a Kubernetes label value: cut to 63 characters, then trimmed to an alphanumeric at
 * each end. A tag holds no other character, but an untagged image is labelled with the chart's
 * `appVersion`, whose semver `+build` a label refuses: `_`, as helm's own charts write it.
 */
export const labelValue = (value: string): string =>
  value
    .replace(/[^A-Za-z0-9_.-]/g, '_')
    .slice(0, 63)
    .replace(/^[^A-Za-z0-9]+/, '')
    .replace(/[^A-Za-z0-9]+$/, '');

const objectAt = (from: unknown, key: string): Record<string, unknown> => {
  const value = isJsonObject(from) ? from[key] : undefined;
  return isJsonObject(value) ? value : {};
};
const numberAt = (from: Record<string, unknown>, key: string, fallback: number): number => {
  const value = from[key];
  const parsed = typeof value === 'string' ? Number(value) : value;
  return typeof parsed === 'number' && Number.isFinite(parsed) ? Math.trunc(parsed) : fallback;
};
const stringAt = (from: Record<string, unknown>, key: string): string | undefined => {
  const value = from[key];
  return typeof value === 'string' && value !== '' ? value : undefined;
};
/** A values subtree handed through to a manifest verbatim, as `toYaml` hands it. */
const json = (value: unknown): JsonValue => JSON.parse(JSON.stringify(value ?? null)) as JsonValue;
/** helm's truthiness, for the `if $cfg.enabled` / `if .Values.x.enabled` gates. */
const truthy = (value: unknown): boolean =>
  value !== undefined && value !== null && value !== false && value !== 0 && value !== '';

/** The release-wide Secret, or the role's own: the chart's `default` over the two. */
function secretOf(values: Record<string, unknown>, cfg: Record<string, unknown>, role: string) {
  const secret = stringAt(cfg, 'existingSecret') ?? stringAt(values, 'existingSecret');
  if (secret !== undefined) return secret;
  throw invalid(
    `names no Secret for role ${renderCauseValue(role)}, so its pods would start with no configuration`,
    `set existingSecret (or roles.${role}.existingSecret) in ${VALUES}`,
  );
}

/** The facts, from the chart's parsed values (overrides applied), its Chart.yaml and the release. */
export function deployFacts(input: {
  readonly values: Record<string, unknown>;
  readonly chart: Record<string, unknown>;
  readonly release: string;
}): DeployFacts {
  const { values, release } = input;
  const name = stringAt(input.chart, 'name') ?? release;
  const appVersion = String(input.chart['appVersion'] ?? '');
  const image = objectAt(values, 'image');
  const repository = stringAt(image, 'repository');
  if (repository === undefined) {
    throw invalid(
      'leaves image.repository empty, so no workload names an image',
      'x deploy --method kustomize --image ghcr.io/<org>/<app>:<tag> --json',
    );
  }
  const tag = image['tag'] === undefined || image['tag'] === '' ? appVersion : String(image['tag']);
  const roles = objectAt(values, 'roles');
  const migrate = objectAt(values, 'migrate');
  const rolesOn = Object.keys(roles)
    .sort()
    .flatMap((role): RoleFacts[] => {
      const cfg = objectAt(roles, role);
      if (!truthy(cfg['enabled'])) return [];
      const port = numberAt(cfg, 'port', 0);
      const scaling = objectAt(cfg, 'autoscaling');
      return [
        {
          name: role,
          replicas: numberAt(cfg, 'replicas', 1),
          port: port === 0 ? undefined : port,
          resources: json(cfg['resources']),
          retireSeconds: numberAt(cfg, 'retireSeconds', 0),
          secret: secretOf(values, cfg, role),
          autoscaling: truthy(scaling['enabled'])
            ? (json(scaling) as Record<string, JsonValue>)
            : undefined,
        },
      ];
    });
  const env = Object.fromEntries(
    Object.entries(objectAt(values, 'env')).map(([key, value]) => [key, String(value)]),
  );
  const policy = objectAt(values, 'networkPolicy');
  const ingress = objectAt(values, 'ingress');
  return {
    chart: { name, version: String(input.chart['version'] ?? ''), appVersion },
    release,
    fullname: (release.includes(name) ? release : `${release}-${name}`)
      .slice(0, 63)
      .replace(/-+$/, ''),
    image: `${repository}:${tag}`,
    version: labelValue(tag),
    pullPolicy: stringAt(image, 'pullPolicy') ?? 'IfNotPresent',
    env,
    metricsPort: numberAt(values, 'metricsPort', 9090),
    tmpSizeLimit: stringAt(objectAt(values, 'tmp'), 'sizeLimit') ?? '512Mi',
    podSecurityContext: json(values['podSecurityContext']),
    securityContext: json(values['securityContext']),
    drain: Object.fromEntries(
      Object.keys(objectAt(values, 'drain')).map((key) => [
        key,
        numberAt(objectAt(values, 'drain'), key, 0),
      ]),
    ),
    minReadySeconds: numberAt(values, 'minReadySeconds', 0),
    roles: rolesOn,
    migrate: truthy(migrate['enabled'])
      ? {
          port: undefined,
          resources: json(migrate['resources']),
          retireSeconds: 0,
          secret: secretOf(values, migrate, 'migrate'),
          backoffLimit: numberAt(migrate, 'backoffLimit', 1),
          block: json(migrate),
        }
      : undefined,
    networkPolicy: truthy(policy['enabled'])
      ? (json(policy) as Record<string, JsonValue>)
      : undefined,
    ingress: truthy(ingress['enabled']) ? (json(ingress) as Record<string, JsonValue>) : undefined,
  };
}
