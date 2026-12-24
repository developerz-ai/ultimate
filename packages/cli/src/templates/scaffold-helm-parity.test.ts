// The chart `x new` writes against the framework's own (`docker/helm/`). The two differ in prose and
// in what the framework chart adds (a ServiceAccount, a PodDisruptionBudget), so bytes cannot be
// held equal — but the PROBES a role gets, the SPEC of its Service and the Secret it reads are
// behaviour, and so are a bounded /tmp and the NetworkPolicy — the framework chart gaining a
// replicator readiness probe or a per-role Secret while the scaffold kept neither is the drift this
// refuses. The two monitoring templates ARE held byte-equal: both are one generator's output.

import { expect, test } from 'bun:test';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { names } from './naming';
import { helmFiles } from './scaffold-helm';
import { helmTemplateFiles } from './scaffold-helm-templates';

const CHART = join(import.meta.dir, '..', '..', '..', '..', 'docker', 'helm', 'templates');

const generated = (file: string): string =>
  String(
    helmTemplateFiles(names('ultimate')).find(
      (entry) => entry.path === `docker/helm/templates/${file}`,
    )?.contents ?? '',
  );

/** The lines that render: Go-template comments and `#` comments dropped, trailing space trimmed. */
const rendered = (text: string): readonly string[] =>
  text
    .replace(/\{\{-?\s*\/\*[\s\S]*?\*\/\s*-?\}\}/g, '')
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== '' && !line.trim().startsWith('#'));

/** The lines from the first one matching `from` up to (not including) the first matching `to`. */
const between = (lines: readonly string[], from: RegExp, to: RegExp): readonly string[] => {
  const start = lines.findIndex((line) => from.test(line));
  const end = lines.findIndex((line, index) => index > start && to.test(line));
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return lines.slice(start, end);
};

test('every role gets the probes the framework chart gives it', async () => {
  const chart = rendered(await Bun.file(join(CHART, '_helpers.tpl')).text());
  const scaffold = rendered(generated('_helpers.tpl'));
  const probes = (lines: readonly string[]) =>
    between(lines, /^ {2}startupProbe:/, /^ {2}resources:/);
  expect(probes(scaffold)).toEqual(probes(chart));
});

test('every role`s Service has the spec the framework chart gives it', async () => {
  const chart = rendered(await Bun.file(join(CHART, 'service.yaml')).text());
  const scaffold = rendered(generated('service.yaml'));
  const spec = (lines: readonly string[]) => between(lines, /^spec:/, /^ {2}ports:/);
  expect(spec(scaffold)).toEqual(spec(chart));
});

test('every role reads the Secret the framework chart gives it — its own, or the release-wide one', async () => {
  const chart = rendered(await Bun.file(join(CHART, '_helpers.tpl')).text());
  const scaffold = rendered(generated('_helpers.tpl'));
  const secret = (lines: readonly string[]) =>
    between(lines, /^ {2}envFrom:/, /\$cfg\.port \$scraped/);
  expect(secret(scaffold)).toEqual(secret(chart));
  expect(secret(chart).join('\n')).toContain('$cfg.existingSecret');
});

test('/tmp is bounded the way the framework chart bounds it, at both of its mounts', async () => {
  const chart = rendered(await Bun.file(join(CHART, '_helpers.tpl')).text());
  const scaffold = rendered(generated('_volumes.tpl'));
  const body = (lines: readonly string[]) => between(lines, /^- name: tmp$/, /^\{\{- end -\}\}$/);
  expect(body(scaffold)).toEqual(body(chart));
  expect(body(chart).join('\n')).toContain('sizeLimit');
  for (const file of ['deployments.yaml', 'migrate-job.yaml']) {
    expect({ [file]: generated(file).includes('emptyDir: {}') }).toEqual({ [file]: false });
    expect(generated(file)).toContain('.tmpVolume');
  }
});

test('every role`s NetworkPolicy has the spec the framework chart gives it', async () => {
  const chart = rendered(await Bun.file(join(CHART, 'networkpolicy.yaml')).text());
  const scaffold = rendered(generated('networkpolicy.yaml'));
  const spec = (lines: readonly string[]) => between(lines, /^spec:/, /^\{\{- end \}\}$/);
  expect(spec(scaffold)).toEqual(spec(chart));
  expect(spec(chart).join('\n')).toContain('port: metrics');
});

// The migrate Job holds the schema owner's DATABASE_URL and runs as a hook, before the release's own
// objects: its policy is a hook of a lower weight, or its first pod starts with nothing around it.
test('the migrate Job`s NetworkPolicy is the generator`s own output, a hook ahead of the Job', async () => {
  const file = 'migrate-networkpolicy.yaml';
  const policy = await Bun.file(join(CHART, file)).text();
  expect(policy).toBe(generated(file));
  const job = await Bun.file(join(CHART, 'migrate-job.yaml')).text();
  const of = (text: string, key: string): readonly string[] =>
    [...text.matchAll(new RegExp(`^ {4}${RegExp.escape(key)}: (.*)$`, 'gm'))].map(
      ([, value]) => value ?? '',
    );
  expect(of(policy, 'helm.sh/hook')).toEqual(of(job, 'helm.sh/hook').slice(-1));
  for (const order of ['helm.sh/hook-weight', 'argocd.argoproj.io/sync-wave']) {
    const before = Number(of(policy, order)[0]?.replaceAll('"', ''));
    const after = Number(of(job, order).at(-1)?.replaceAll('"', ''));
    expect({ order, before: before < after }).toEqual({ order, before: true });
  }
  // `hook-succeeded` would take the policy from a Job that outlived `--timeout`: Helm (3.19 on, and
  // 4) deletes the hooks that succeeded once a later one fails, and leaves the Job running.
  expect(of(policy, 'helm.sh/hook-delete-policy')).toEqual(['before-hook-creation']);
});

test('the migrate Job`s egress floor is the list both charts default', async () => {
  const floor = /\.migrateEgress" -\}\}\n([\s\S]*?)\n\{\{- end/.exec(
    generated('migrate-networkpolicy.yaml'),
  )?.[1];
  const values = Bun.YAML.parse(await Bun.file(join(CHART, '..', 'values.yaml')).text()) as {
    networkPolicy?: { egress?: unknown };
  };
  expect(Bun.YAML.parse(floor ?? '')).toEqual(values.networkPolicy?.egress);
  expect(floor).toContain('except: [169.254.0.0/16]');
});

// The framework chart's copies are `helmMonitoringFiles(names('ultimate'))`, byte for byte: one rule
// table, so a threshold or a series moved in the generator and not in docker/helm is red here.
test('the scrape object and the alert rules are the generator`s own output', async () => {
  for (const file of ['servicemonitor.yaml', 'alert-rules.yaml']) {
    const chart = await Bun.file(join(CHART, file)).text();
    expect({ [file]: chart }).toEqual({ [file]: generated(file) });
  }
});

test('both charts default the monitoring switches the same way', async () => {
  const keys = (text: string) => {
    const parsed: unknown = Bun.YAML.parse(text);
    const values = new Map(Object.entries(typeof parsed === 'object' && parsed ? parsed : {}));
    return { serviceMonitor: values.get('serviceMonitor'), alerts: values.get('alerts') };
  };
  const scaffold = helmFiles(names('ultimate')).find(
    (entry) => entry.path === 'docker/helm/values.yaml',
  );
  const chart = keys(await Bun.file(join(CHART, '..', 'values.yaml')).text());
  expect(chart).toEqual(keys(String(scaffold?.contents ?? '')));
  expect(chart).toMatchObject({ serviceMonitor: { enabled: 'auto' }, alerts: { enabled: 'auto' } });
});

// Egress is filtered by default in both: a scaffolded app's scraping worker must not reach the cloud
// metadata endpoint just because it shipped on the scaffold's chart rather than the framework's.
test('both charts default networkPolicy the same way, egress filtered', async () => {
  const policy = (text: string): unknown => {
    const parsed: unknown = Bun.YAML.parse(text);
    return new Map(Object.entries(typeof parsed === 'object' && parsed ? parsed : {})).get(
      'networkPolicy',
    );
  };
  const scaffold = helmFiles(names('ultimate')).find(
    (entry) => entry.path === 'docker/helm/values.yaml',
  );
  const chart = policy(await Bun.file(join(CHART, '..', 'values.yaml')).text());
  expect(policy(String(scaffold?.contents ?? ''))).toEqual(chart);
  expect(JSON.stringify(chart)).toContain('169.254.0.0/16');
});

// The template's own comment said "defaults it CLOSED (this namespace …)" over a default that admits
// every pod in the cluster and every private range: an operator who trusted it left both open.
test('the scaffold`s comment on egress says what its default does', async () => {
  const comment = generated('networkpolicy.yaml').split('*/}}')[0] ?? '';
  const values = Bun.YAML.parse(
    String(
      helmFiles(names('ultimate')).find((entry) => entry.path === 'docker/helm/values.yaml')
        ?.contents ?? '',
    ),
  ) as { networkPolicy?: { egress?: { to?: { namespaceSelector?: object }[] }[] } };
  // Every pod of every namespace, on every port: the rule that makes "closed" the wrong word.
  expect(
    values.networkPolicy?.egress?.some(
      (rule) => !('ports' in rule) && rule.to?.some((peer) => 'namespaceSelector' in peer),
    ),
  ).toBe(true);
  expect(comment).toContain('FILTERED');
  expect(comment).not.toContain('CLOSED');
  expect(comment).toContain('every pod in every namespace');
});
