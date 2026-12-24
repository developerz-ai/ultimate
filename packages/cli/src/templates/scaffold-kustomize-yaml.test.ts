// The emitted tree read back by the parsers that read it: `x deploy --method kustomize` output has
// to survive YAML 1.1 (kustomize, helm, kubectl), where a date, `1_000`, `no` and `12:30:45` left
// plain are no longer strings. The table and the sweep over 1.1's own resolvers always run; the
// build of the whole tree runs where a `kustomize` binary is on PATH.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun has no mkdtemp and no recursive remove; the tree is a real directory kustomize reads.
import { mkdtempSync, rmSync } from 'node:fs';
// why: Bun exposes no tmpdir().
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { isJsonObject } from '@ultimat3/core';
import { names } from './naming';
import { helmFiles } from './scaffold-helm';
import { kustomizeFiles, kustomizeObjects } from './scaffold-kustomize';
import type { DeployFacts } from './scaffold-kustomize-facts';
import { applySets, deployFacts } from './scaffold-kustomize-facts';
import { kubernetesYaml, yamlString } from './scaffold-kustomize-yaml';

/**
 * Strings a YAML 1.1 or 1.2 parser retypes, refuses or cuts when they are written plain; the last
 * is only outside the plain allow-list.
 */
const RETYPED = [
  // Dates and times.
  '2026-12-23',
  '2001-1-1',
  '2026-12-23T10:00:00Z',
  '2026-12-23 10:00:00',
  // Integers and floats, in every base and spelling either version knows.
  '1',
  '-1',
  '+1',
  '1_000',
  '1.0',
  '1.',
  '.5',
  '1e3',
  '1E+3',
  '0777',
  '0o7',
  '0x1F',
  '0b1',
  '1:30',
  '12:30:45',
  '190:20:30.15',
  '.inf',
  '-.INF',
  '.nan',
  // Booleans and nulls.
  'y',
  'N',
  'yes',
  'No',
  'on',
  'OFF',
  'true',
  'False',
  'null',
  'Null',
  '~',
  '',
  // The merge and default-value keys.
  '<<',
  '=',
  // Structure, comments, whitespace and characters a reader folds or refuses.
  ' lead',
  'trail ',
  'a: b',
  'key:',
  'a #b',
  '#x',
  '- x',
  '? x',
  '[x',
  '{x}',
  '&x',
  '*x',
  '!x',
  '%x',
  '@x',
  '`x',
  '|',
  '>',
  '---',
  '...',
  '"q"',
  "'q'",
  'a\\b',
  'a\nb',
  'a\r\nb',
  '\ta',
  '\u0007',
  'caf\u00e9',
] as const;

/** Escaped here, and still refused or folded by kustomize's own re-encoding: never in a build. */
const UNPRINTABLE = ['a\u007fb', 'a\u0085b', 'a\u2028b', 'a\u2029b', '\ufeffa', 'a\uffff'] as const;

/** What a real manifest is made of: quoting these would only make the tree harder to review. */
const PLAIN = [
  'web',
  'shop-web',
  'apps/v1',
  'app.kubernetes.io/name',
  'ghcr.io/o/shop:v1.2.3',
  '/readyz',
  'RuntimeDefault',
  'None',
  'https://shop.example.com:8443/x',
  'yesterday',
  'note',
] as const;

/** YAML 1.1's implicit types (yaml.org/type: bool, int, float, null, merge, value, timestamp). */
const YAML_11 = [
  /^(?:y|Y|yes|Yes|YES|n|N|no|No|NO|true|True|TRUE|false|False|FALSE|on|On|ON|off|Off|OFF)$/,
  /^[-+]?(?:0b[01_]+|0[0-7_]+|0x[\da-fA-F_]+|0|[1-9][\d_]*|[1-9][\d_]*(?::[0-5]?\d)+)$/,
  /^[-+]?(?:(?:\d[\d_]*)?\.[\d._]*(?:[eE][-+]\d+)?|\d[\d_]*(?::[0-5]?\d)+\.[\d_]*|\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/,
  /^(?:~|null|Null|NULL|)$/,
  /^(?:<<|=)$/,
  /^\d{4}-\d\d?-\d\d?(?:[Tt \t].*)?$/,
];

const chartFile = (path: string): Record<string, unknown> => {
  const file = helmFiles(names('shop')).find((entry) => entry.path === `docker/helm/${path}`);
  const parsed: unknown = Bun.YAML.parse(String(file?.contents));
  return isJsonObject(parsed) ? parsed : {};
};

/** The chart's facts for a dated image tag, with `env` beside its own. */
const factsWith = (env: Readonly<Record<string, string>>): DeployFacts => {
  const values = applySets(chartFile('values.yaml'), [
    '--set-string',
    'image.repository=ghcr.io/o/shop',
    '--set-string',
    'image.tag=2026-12-23',
  ]);
  return deployFacts({
    values: { ...values, env: { NODE_ENV: 'production', ...env } },
    chart: chartFile('Chart.yaml'),
    release: 'shop',
  });
};
const HOSTILE = factsWith(
  Object.fromEntries(RETYPED.map((value, index) => [`HOSTILE_${String(index)}`, value])),
);

describe('unit · a string in the emitted YAML', () => {
  test('one a 1.1 or 1.2 reader would retype is double-quoted, and reads back as itself', () => {
    for (const value of [...RETYPED, ...UNPRINTABLE]) {
      const text = yamlString(value);
      expect({ value, quoted: /^".*"$/.test(text) }).toEqual({ value, quoted: true });
      expect({ value, read: Bun.YAML.parse(text) }).toEqual({ value, read: value });
    }
  });

  test('a character a reader refuses or folds is escaped, never written through', () => {
    for (const value of UNPRINTABLE) {
      const text = yamlString(value);
      expect({ text, printable: /^[\x20-\x7e]*$/.test(text) }).toEqual({ text, printable: true });
    }
  });

  test('an ordinary name, path or image reference stays plain', () => {
    expect(PLAIN.map(yamlString)).toEqual([...PLAIN]);
  });

  test('no string of up to three characters is left plain for either version to retype', () => {
    const alphabet = [...'yYnNoOfFeExXbB019.:_-+~<=/# '];
    let words = [''];
    const plain: string[] = [];
    for (let length = 1; length <= 3; length += 1) {
      words = words.flatMap((word) => alphabet.map((char) => word + char));
      plain.push(...words.filter((word) => yamlString(word) === word));
    }
    expect(plain.length).toBeGreaterThan(1_000);
    expect(plain.filter((word) => YAML_11.some((type) => type.test(word)))).toEqual([]);
    expect(plain.filter((word) => Bun.YAML.parse(word) !== word)).toEqual([]);
  });

  test('keys are held to the same rule, and nesting, empty blocks and typed scalars keep shape', () => {
    const value = {
      on: true,
      no: null,
      '1.5': 'x',
      port: 9090,
      rules: [{ to: [{ selector: {} }], ports: [] }, 'off'],
      nested: [[1, '1'], []],
    };
    const text = kubernetesYaml(value);
    expect(text).toBe(
      [
        '"on": true',
        '"no": null',
        '"1.5": x',
        'port: 9090',
        'rules:',
        '  - to:',
        '      - selector: {}',
        '    ports: []',
        '  - "off"',
        'nested:',
        '  - - 1',
        '    - "1"',
        '  - []',
        '',
      ].join('\n'),
    );
    expect(Bun.YAML.parse(text)).toEqual(value);
  });

  test('a dated image tag is a string label on every object, and a dated env value a string', () => {
    const files = kustomizeFiles(factsWith({ STRIPE_API_VERSION: '2024-06-20', LIMIT: '1_000' }), {
      namespace: undefined,
    });
    const text = files.map((file) => String(file.contents)).join('');
    const versions = text.split('\n').filter((line) => line.includes('app.kubernetes.io/version:'));
    expect(new Set(versions.map((line) => line.trim()))).toEqual(
      new Set(['app.kubernetes.io/version: "2026-12-23"']),
    );
    expect(text).toContain('value: "2024-06-20"\n');
    expect(text).toContain('value: "1_000"\n');
  });
});

const KUSTOMIZE = Bun.which('kustomize');
const BUILD_MS = 60_000;
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Objects keyed `Kind/name`, the overlay's namespace dropped: what the build adds to the base. */
const keyed = (objects: readonly unknown[]): Record<string, unknown> =>
  Object.fromEntries(
    objects.filter(isJsonObject).map((object) => {
      const metadata = isJsonObject(object['metadata']) ? { ...object['metadata'] } : {};
      delete metadata['namespace'];
      return [`${String(object['kind'])}/${String(metadata['name'])}`, { ...object, metadata }];
    }),
  );

describe.skipIf(KUSTOMIZE === null)('unit · the emitted tree through kustomize build', () => {
  test(
    'every object comes back as it was rendered: no string retyped, cut or refused',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'x-kustomize-yaml-'));
      dirs.push(dir);
      for (const file of kustomizeFiles(HOSTILE, { namespace: 'on' })) {
        await Bun.write(join(dir, file.path), file.contents);
      }
      const child = Bun.spawn([String(KUSTOMIZE), 'build', join(dir, 'overlays', 'production')], {
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: BUILD_MS,
      });
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
      const built: unknown = Bun.YAML.parse(stdout);
      expect(keyed(Array.isArray(built) ? built : [built])).toEqual(
        keyed(Object.values(kustomizeObjects(HOSTILE)).flat()),
      );
    },
    BUILD_MS + 5_000,
  );
});
