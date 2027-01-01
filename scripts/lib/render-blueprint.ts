// The `render.yaml` on wiki/Deploy-To-Render.md, read the way the host it is written for reads it:
// each service's build, pre-deploy command, health path, size and resolved environment.
// `docker/deploy-proof/render.sh` starts containers from the answer, so the block people paste is
// the block the proof ran. What this cannot read is listed in `unread`, never skipped: a field
// ignored in silence would be a line of the page that nothing checked.

import { YAML } from 'bun';

/** The page that holds the one copy of the file. */
export const RENDER_PAGE = 'wiki/Deploy-To-Render.md';

export interface RenderService {
  readonly name: string;
  readonly type: string;
  readonly dockerfile: string;
  readonly context: string;
  /** `autoDeployTrigger`: what a push has to pass before the host deploys it. */
  readonly deploysOn: string;
  /** The pre-deploy command as the host runs it: words, no shell. */
  readonly preDeploy: readonly string[];
  /** `''` on a service with no health path: a worker has none. */
  readonly health: string;
  readonly cpus: string;
  readonly memory: string;
  readonly shutdownSeconds: number;
  readonly env: Readonly<Record<string, string>>;
}

export interface RenderPlan {
  readonly services: readonly RenderService[];
  readonly postgresMajor: string;
  readonly databasePlan: string;
  /** Who reaches the database from outside the host's network; `undefined` is the host's default: all. */
  readonly databaseOpenTo: readonly unknown[] | undefined;
  readonly unread: readonly string[];
}

/** What the host supplies and the file only refers to. */
export interface RenderHost {
  readonly databaseUrl: string;
  /** `RENDER_EXTERNAL_URL` of the web service. */
  readonly externalUrl: string;
  /** One `generateValue: true`: 32 random bytes in base64. */
  readonly generate: () => string;
}

type Row = Readonly<Record<string, unknown>>;
const isRow = (value: unknown): value is Row =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** The `yaml` block under the page's `## render.yaml` heading, or `''`. */
export function blueprintOf(page: string): string {
  return /^## render\.yaml\n+```yaml\n([\s\S]*?)^```$/m.exec(page)?.[1] ?? '';
}

/** Render's compute plans name their own size: `0.5c-512mb`, `1c-2g`. */
const PLAN = /^(?<cpus>[\d.]+)c-(?<amount>\d+)(?<unit>mb|g)$/;
/** The one shape each kind of `envVars` entry has; any other is reported whole. */
const ENTRY_SHAPES = new Set([
  'fromGroup',
  'key value',
  'generateValue key',
  'fromDatabase(name property) key',
  'fromService(envVarKey name type) key',
]);
const shapeOf = (entry: Row): string =>
  Object.keys(entry)
    .sort()
    .map((field) => {
      const inner = entry[field];
      return isRow(inner) ? `${field}(${Object.keys(inner).sort().join(' ')})` : field;
    })
    .join(' ');
const ROOT_FIELDS = new Set(['services', 'databases', 'envVarGroups']);
const DATABASE_FIELDS = new Set(['name', 'plan', 'postgresMajorVersion', 'ipAllowList']);
const GROUP_FIELDS = new Set(['name', 'envVars']);
const SERVICE_FIELDS = new Set([
  'type',
  'name',
  'runtime',
  'plan',
  'dockerfilePath',
  'dockerContext',
  'autoDeployTrigger',
  'preDeployCommand',
  'healthCheckPath',
  'maxShutdownDelaySeconds',
  'envVars',
]);

export function renderPlan(blueprint: string, host: RenderHost): RenderPlan {
  const parsed: unknown = YAML.parse(blueprint);
  const root = isRow(parsed) ? parsed : {};
  const unread: string[] = [];
  /** The entries of one list of the file; one that is no mapping, and a list that is none, are named. */
  const rows = (value: unknown, at: string): readonly Row[] => {
    const list: readonly unknown[] = Array.isArray(value) ? value : [value];
    for (const one of list) if (!isRow(one)) unread.push(`${at}: ${JSON.stringify(one)}`);
    return list.filter(isRow);
  };
  const databases = rows(root['databases'], 'databases');
  const services = rows(root['services'], 'services');
  const known = (row: Row, fields: ReadonlySet<string>, at: string): void => {
    for (const field of Object.keys(row)) {
      if (!fields.has(field)) unread.push(at === '' ? field : `${at}: ${field}`);
    }
  };
  known(root, ROOT_FIELDS, '');
  for (const database of databases) {
    const name = text(database['name']);
    known(database, DATABASE_FIELDS, name);
    if (!PLAN.test(text(database['plan']))) {
      unread.push(`${name}: plan ${text(database['plan'])} names no size`);
    }
  }

  /** One `envVars` entry outside a group, as the host resolves it; `undefined` says it cannot be. */
  const resolved = (entry: Row, own: Row): string | undefined => {
    if (typeof entry['value'] === 'string') return entry['value'];
    if (entry['generateValue'] === true) return host.generate();
    const database = entry['fromDatabase'];
    if (isRow(database) && database['property'] === 'connectionString') {
      return databases.some((one) => one['name'] === database['name'])
        ? host.databaseUrl
        : undefined;
    }
    const service = entry['fromService'];
    // A service names ITSELF for its own default variable: the one reference the host documents.
    const itself =
      isRow(service) && service['name'] === own['name'] && service['type'] === own['type'];
    return itself && own['type'] === 'web' && service['envVarKey'] === 'RENDER_EXTERNAL_URL'
      ? host.externalUrl
      : undefined;
  };
  const table = (entries: readonly Row[], own: Row, at: string): Record<string, string> => {
    const env: Record<string, string> = {};
    for (const entry of entries) {
      const shape = shapeOf(entry);
      if (!ENTRY_SHAPES.has(shape)) {
        unread.push(`${at}: ${text(entry['key'])} is an entry of ${shape}`);
        continue;
      }
      if (typeof entry['fromGroup'] === 'string') {
        const group = groups.get(entry['fromGroup']);
        if (group === undefined) unread.push(`${at}: group ${entry['fromGroup']} is not declared`);
        Object.assign(env, group);
        continue;
      }
      const value = resolved(entry, own);
      if (value === undefined) unread.push(`${at}: ${text(entry['key'])} has no value`);
      else env[text(entry['key'])] = value;
    }
    return env;
  };
  // Once per group, so two services share one generated secret: that is what a group is for.
  const groups = new Map<string, Readonly<Record<string, string>>>();
  for (const group of rows(root['envVarGroups'], 'envVarGroups')) {
    const name = text(group['name']);
    known(group, GROUP_FIELDS, name);
    groups.set(name, table(rows(group['envVars'], name), {}, name));
  }

  return {
    services: services.map((service) => {
      const name = text(service['name']);
      known(service, SERVICE_FIELDS, name);
      const size = PLAN.exec(text(service['plan']))?.groups;
      if (size === undefined) unread.push(`${name}: plan ${text(service['plan'])} names no size`);
      if (service['runtime'] !== 'docker') unread.push(`${name}: runtime is not docker`);
      return {
        name,
        type: text(service['type']),
        dockerfile: text(service['dockerfilePath']),
        context: text(service['dockerContext']),
        deploysOn: text(service['autoDeployTrigger']),
        preDeploy: text(service['preDeployCommand']).split(/\s+/).filter(Boolean),
        health: text(service['healthCheckPath']),
        cpus: size?.['cpus'] ?? '',
        memory: `${size?.['amount'] ?? ''}${size?.['unit'] === 'g' ? 'g' : 'm'}`,
        shutdownSeconds: Number(service['maxShutdownDelaySeconds'] ?? 30),
        env: table(rows(service['envVars'], name), service, name),
      };
    }),
    databasePlan: text(databases[0]?.['plan']),
    postgresMajor: text(databases[0]?.['postgresMajorVersion']),
    databaseOpenTo: Array.isArray(databases[0]?.['ipAllowList'])
      ? databases[0]['ipAllowList']
      : undefined,
    unread,
  };
}
