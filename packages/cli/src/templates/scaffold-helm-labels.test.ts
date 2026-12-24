// The labels every chart here renders — the framework's (`docker/helm/`), the one `x new` writes and
// the docs site's copy — as strings the API server takes: a release named `2048` or `on` is no string to a YAML 1.1 reader
// when it is written plain, and an image tag may hold 128 characters where a label holds 63. The
// text check always runs; the rendered one runs where a `helm` binary is on PATH.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun has no mkdtemp and no recursive remove; the chart is a real directory helm reads.
import { mkdtempSync, rmSync } from 'node:fs';
// why: Bun exposes no tmpdir().
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { isJsonObject } from '@ultimat3/core';
import { names } from './naming';
import { helmFiles } from './scaffold-helm';

const FRAMEWORK = join(import.meta.dir, '..', '..', '..', '..', 'docker', 'helm');
const DOCS_SITE = join(FRAMEWORK, '..', '..', 'dummy', 'docs-site', 'docker', 'helm');
const HELM = Bun.which('helm');
const RENDER_MS = 60_000;

const scaffold = mkdtempSync(join(tmpdir(), 'x-helm-labels-'));
afterAll(() => {
  rmSync(scaffold, { recursive: true, force: true });
});
let written: Promise<string> | undefined;
/** `x new`'s chart on disk, written once: every test reads it and none changes it. */
const scaffoldChart = (): Promise<string> => {
  written ??= (async () => {
    for (const file of helmFiles(names('shop')))
      await Bun.write(join(scaffold, file.path), file.contents);
    return join(scaffold, 'docker', 'helm');
  })();
  return written;
};
const CHARTS = [
  ['docker/helm', async () => FRAMEWORK],
  ['x new', scaffoldChart],
  // The one tracked app with a chart: a copy `x new` wrote earlier, which no generator re-writes.
  ['dummy/docs-site', async () => DOCS_SITE],
] as const;

describe('unit · a chart label is written as a string', () => {
  for (const [name, chart] of CHARTS) {
    test(`${name}: every name, instance and version label is quoted, the version cut to a label`, async () => {
      const dir = join(await chart(), 'templates');
      const lines: string[] = [];
      for (const file of [...new Bun.Glob('*').scanSync(dir)].sort()) {
        for (const line of (await Bun.file(join(dir, file)).text()).split('\n')) {
          if (/^\s*app\.kubernetes\.io\/(?:name|instance|version): \{\{/.test(line)) {
            lines.push(`${file}: ${line.trim()}`);
          }
        }
      }
      // The labels helper's three, and a selector per Deployment, Service and NetworkPolicy.
      expect(lines.length).toBeGreaterThanOrEqual(6);
      expect(lines.filter((line) => !line.endsWith(' | quote }}'))).toEqual([]);
      const version = lines.filter((line) => line.includes('/version: '));
      expect(version).toHaveLength(1);
      expect(version[0]).toContain('| trunc 63 | trimAll "-_." | quote }}');
    });
  }
});

/** Every label and selector entry of every object, as `key → value`. */
const labelsOf = (value: unknown): readonly [string, unknown][] => {
  if (Array.isArray(value)) return value.flatMap(labelsOf);
  if (!isJsonObject(value)) return [];
  return Object.entries(value).flatMap(([key, item]) =>
    (key === 'labels' || key === 'matchLabels') && isJsonObject(item)
      ? Object.entries(item)
      : labelsOf(item),
  );
};

/** A label value (Kubernetes' own grammar) that a YAML 1.1 reader also takes for a string. */
const LABEL = /^[A-Za-z0-9](?:[\w.-]{0,61}[A-Za-z0-9])?$/;

describe.skipIf(HELM === null)('unit · a chart label, rendered', () => {
  for (const [name, chart] of CHARTS) {
    test(
      `${name}: release 2048 and a 70-character tag ending in a dot`,
      async () => {
        const child = Bun.spawn(
          [
            String(HELM),
            'template',
            '2048',
            await chart(),
            '--kube-version',
            '1.30.0',
            '--api-versions',
            'monitoring.coreos.com/v1/ServiceMonitor',
            '--set-string',
            'image.repository=registry.example.com/app',
            '--set-string',
            `image.tag=${'a'.repeat(62)}.bcdefg.`,
          ],
          { stdout: 'pipe', stderr: 'pipe', timeout: RENDER_MS, killSignal: 'SIGKILL' },
        );
        const [code, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
        const labels = labelsOf(Bun.YAML.parse(stdout));
        const of = (key: string) =>
          new Set(labels.filter(([label]) => label === key).map(([, value]) => value));
        expect(of('app.kubernetes.io/instance')).toEqual(new Set(['2048']));
        expect(of('app.kubernetes.io/version')).toEqual(new Set(['a'.repeat(62)]));
        expect(
          labels.filter(([, value]) => typeof value !== 'string' || !LABEL.test(value)),
        ).toEqual([]);
      },
      RENDER_MS + 5_000,
    );
  }
});
