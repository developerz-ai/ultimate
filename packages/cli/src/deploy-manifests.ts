// The rendered manifests `x deploy verify --manifests` reads: the YAML under a path, each
// workload's containers, and which of them run the APP's image. Only those are judged
// (`deploy-probes.ts`, `deploy-prestop.ts`): a Postgres StatefulSet or an exporter sidecar has no
// ROLE, and reading that as the boot's default graded a database as `ROLE=web`.

// why: Bun exposes no path primitives; a directory walk yields relative names to join and report.
import { join } from 'node:path';
import { isJsonObject, isRole } from '@ultimat3/core';
import { BadFlagError } from './errors';
import { posixRelative } from './posix-path';

const WORKLOADS = ['Deployment', 'StatefulSet', 'DaemonSet', 'Job', 'CronJob', 'ReplicaSet', 'Pod'];

/** One parsed document, and the manifest a finding on it names. */
export interface ManifestDoc {
  readonly at: string;
  readonly doc: unknown;
}

export interface ManifestContainer {
  readonly at: string;
  /** `Deployment/shop-web`. */
  readonly object: string;
  readonly name: string;
  readonly spec: Record<string, unknown>;
}

export const objectAt = (value: unknown, key: string): Record<string, unknown> => {
  const next = isJsonObject(value) ? value[key] : undefined;
  return isJsonObject(next) ? next : {};
};
export const listAt = (value: unknown, key: string): readonly unknown[] => {
  const next = isJsonObject(value) ? value[key] : undefined;
  return Array.isArray(next) ? next : [];
};

/** A workload's pod spec, through a CronJob's extra level too. */
function podSpec(doc: Record<string, unknown>): Record<string, unknown> {
  if (doc['kind'] === 'Pod') return objectAt(doc, 'spec');
  const spec = doc['kind'] === 'CronJob' ? objectAt(objectAt(doc, 'spec'), 'jobTemplate') : doc;
  return objectAt(objectAt(objectAt(spec, 'spec'), 'template'), 'spec');
}

/**
 * One env value as the boot reads it: blank is unset (`roleFromEnv`, `portValue`). `null` when the
 * manifest cannot say — a `valueFrom`, or no entry while an `envFrom` Secret may carry it.
 */
export function envValue(container: unknown, name: string): string | undefined | null {
  // The LAST entry of a name: the kubelet resolves env in order, so a later one overrides.
  const entry = listAt(container, 'env').findLast(
    (item) => isJsonObject(item) && item['name'] === name,
  );
  if (isJsonObject(entry)) {
    if (!('value' in entry)) return null;
    const value = String(entry['value'] ?? '').trim();
    return value === '' ? undefined : value;
  }
  return listAt(container, 'envFrom').length > 0 ? null : undefined;
}

/** The documents, a `kind: List` (or `<Kind>List`, as `kubectl get -o yaml` writes) opened up. */
function flatten(doc: unknown): unknown[] {
  return isJsonObject(doc) && String(doc['kind']).endsWith('List') && Array.isArray(doc['items'])
    ? doc['items'].flatMap(flatten)
    : [doc];
}

function containersOf({ at, doc }: ManifestDoc): ManifestContainer[] {
  return flatten(doc).flatMap((item) => {
    if (!isJsonObject(item) || !WORKLOADS.includes(String(item['kind']))) return [];
    const object = `${String(item['kind'])}/${String(objectAt(item, 'metadata')['name'] ?? '?')}`;
    const spec = podSpec(item);
    return [...listAt(spec, 'initContainers'), ...listAt(spec, 'containers')]
      .filter(isJsonObject)
      .map((container) => ({
        at,
        object,
        name: String(container['name'] ?? '?'),
        spec: container,
      }));
  });
}

/** `ghcr.io/o/shop` of `ghcr.io/o/shop:1.2@sha256:…`: a registry port is no tag. */
function repositoryOf(container: ManifestContainer): string | undefined {
  const image = container.spec['image'];
  if (typeof image !== 'string' || image === '') return undefined;
  const name = image.split('@', 1)[0] ?? '';
  const colon = name.lastIndexOf(':');
  return colon > name.lastIndexOf('/') ? name.slice(0, colon) : name;
}

/** Env only this framework's boot reads: a `ROLE` it knows (or takes from a Secret), an `ULTIMATE_*`. */
const saysApp = ({ spec }: ManifestContainer): boolean =>
  listAt(spec, 'env').some(
    (entry) =>
      isJsonObject(entry) &&
      (String(entry['name']).startsWith('ULTIMATE_') ||
        (entry['name'] === 'ROLE' &&
          (!('value' in entry) || isRole(String(entry['value']).trim())))),
  );

/**
 * Every container of the set, split: `app` run the app's image — their own env says so, or their
 * repository is one such a container runs — and `other` is what the framework knows nothing about.
 */
export function appContainers(docs: readonly ManifestDoc[]): {
  readonly app: readonly ManifestContainer[];
  readonly other: readonly ManifestContainer[];
} {
  const all = docs.flatMap(containersOf);
  const repositories = new Set(all.filter(saysApp).map(repositoryOf));
  repositories.delete(undefined);
  const isApp = (container: ManifestContainer): boolean =>
    saysApp(container) || repositories.has(repositoryOf(container));
  return { app: all.filter(isApp), other: all.filter((container) => !isApp(container)) };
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

const braces = (text: string): number => text.split('{{').length - 1;

/** Every `{{` the parsed documents hold as data: in a string key or value. */
function dataBraces(value: unknown): number {
  if (typeof value === 'string') return braces(value);
  if (Array.isArray(value)) return value.reduce<number>((sum, item) => sum + dataBraces(item), 0);
  if (!isJsonObject(value)) return 0;
  return Object.entries(value).reduce(
    (sum, [key, item]) => sum + braces(key) + dataBraces(item),
    0,
  );
}

/**
 * A chart TEMPLATE, not a manifest: a `{{` the parse did not keep as quoted data — template
 * syntax, read by YAML as structure or comment. A rendered manifest holding `{{` in an annotation
 * accounts for every one, and is checked.
 */
const isTemplate = (text: string, parsed: unknown): boolean => braces(text) > dataBraces(parsed);

/**
 * The documents under `path` (a file, or a directory walked for `*.yaml` / `*.yml`) and how many
 * files held them. A chart template (`isTemplate`) is skipped — `helm template` it first.
 */
export async function readManifests(
  path: string,
  root: string,
): Promise<{ readonly files: number; readonly docs: readonly ManifestDoc[] }> {
  const paths = (await Bun.file(path).exists()) ? [path] : await yamlUnder(path);
  let files = 0;
  const docs: ManifestDoc[] = [];
  for (const file of paths) {
    const text = await Bun.file(file).text();
    let parsed: unknown;
    try {
      parsed = Bun.YAML.parse(text);
    } catch {
      continue; // a template, or YAML a cluster would refuse too: kubectl reports that, not this
    }
    if (isTemplate(text, parsed)) continue;
    files += 1;
    // The manifest a finding names: app-relative with `/` on every OS, else the path as given.
    const shown = posixRelative(root, file);
    const at = shown.startsWith('..') ? file : shown || file;
    for (const doc of Array.isArray(parsed) ? parsed : [parsed]) docs.push({ at, doc });
  }
  return { files, docs };
}
