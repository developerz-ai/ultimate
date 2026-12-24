import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory primitive and no recursive delete.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(); only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { reportDoctor } from './cmd-doctor';
import { probe } from './cmd-doctor-fixture';
import {
  ADVISORY_FLOOR_UNMET,
  advisoryFloorFindings,
  staleTransitiveFloors,
} from './doctor-advisory-floors';

const PLUGIN = '@solidjs/babel-plugin';

const roots: string[] = [];
afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

/** A bun.lock in its real text shape: JSONC, trailing commas, nested `parent/name` keys. */
const lock = (packages: Readonly<Record<string, string>>): string =>
  [
    '{',
    '  "lockfileVersion": 1,',
    '  "packages": {',
    ...Object.entries(packages).map(
      ([key, resolved]) => `    "${key}": ["${resolved}", "", {}, "sha512-x"],`,
    ),
    '  },',
    '}',
    '',
  ].join('\n');

async function app(lockText: string | undefined): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'x-advisory-floors-'));
  roots.push(root);
  if (lockText !== undefined) await Bun.write(join(root, 'bun.lock'), lockText);
  return root;
}

describe('unit · the transitive packages x upgrade refreshes', () => {
  test('names only a transitive package under its floor', async () => {
    const root = await app(
      lock({
        'solid-js': 'solid-js@1.9.0',
        immutable: 'immutable@5.1.3',
        'source-map-js': 'source-map-js@1.2.2',
      }),
    );
    expect(await staleTransitiveFloors(root)).toEqual(['immutable']);
  });

  test('a nested copy under its floor counts, and no lockfile names nothing', async () => {
    const nested = await app(lock({ 'sass/immutable': 'immutable@5.0.0' }));
    expect(await staleTransitiveFloors(nested)).toEqual(['immutable']);
    expect(await staleTransitiveFloors(await app(undefined))).toEqual([]);
  });

  // `bun update parse5` exits 0 with nothing changed: `^7.1.2` has no patched release to move to.
  test('never names a package only an override floors', async () => {
    const root = await app(lock({ [PLUGIN]: `${PLUGIN}@2.0.4`, parse5: 'parse5@7.3.0' }));
    expect(await staleTransitiveFloors(root)).toEqual([]);
  });
});

describe('unit · x doctor advisory floors', () => {
  test('a patched tree is quiet', async () => {
    const root = await app(
      lock({
        'solid-js': 'solid-js@1.9.18',
        'source-map-js': 'source-map-js@1.2.2',
        immutable: 'immutable@5.1.9',
      }),
    );
    expect(await advisoryFloorFindings(root)).toEqual([]);
  });

  test('each resolved version under its floor is one warning naming the advisory and the fix', async () => {
    const root = await app(
      lock({
        'solid-js': 'solid-js@1.9.17',
        'source-map-js': 'source-map-js@1.2.2',
        'sass/source-map-js': 'source-map-js@1.2.1',
        immutable: 'immutable@5.1.7',
      }),
    );
    const findings = await advisoryFloorFindings(root);
    expect(findings.map((f) => f.code)).toEqual([
      ADVISORY_FLOOR_UNMET,
      ADVISORY_FLOOR_UNMET,
      ADVISORY_FLOOR_UNMET,
    ]);
    expect(findings.map((f) => f.cause)).toEqual([
      expect.stringContaining('solid-js 1.9.17'),
      expect.stringContaining('source-map-js 1.2.1'),
      expect.stringContaining('immutable 5.1.7'),
    ]);
    expect(findings[1]?.cause).toContain('GHSA-68fv-2mgg-jv7q');
    expect(findings[1]?.fix).toBe('bun update source-map-js immutable');
    expect(findings[0]?.fix).toBe('bun add --exact solid-js@1.9.18');
    expect(findings[0]?.at).toBe('bun.lock');
  });

  // Bun 1.5.0 refuses the whole `bun update a b` when one name is not in bun.lock, so a fix naming
  // every transitive floor exits 1 in an app that resolves only one of them.
  test('a transitive fix names only what this lockfile holds below its floor', async () => {
    const root = await app(lock({ immutable: 'immutable@5.1.7', semver: 'semver@6.3.2' }));
    expect((await advisoryFloorFindings(root)).map((f) => f.fix)).toEqual(['bun update immutable']);
  });

  test('semver is judged on the line the framework brings, never on 5.x or 7.x', async () => {
    const root = await app(
      lock({
        semver: 'semver@7.5.0',
        'old-tool/semver': 'semver@5.7.3',
        '@babel/core/semver': 'semver@6.3.1',
      }),
    );
    const findings = await advisoryFloorFindings(root);
    expect(findings.map((f) => f.cause)).toEqual([expect.stringContaining('semver 6.3.1')]);
    expect(findings[0]?.fix).toBe('bun update semver');
  });

  test('a floor past the declared range is an override, scoped to its one dependent', async () => {
    const root = await app(lock({ [PLUGIN]: `${PLUGIN}@2.0.4`, parse5: 'parse5@7.3.0' }));
    const findings = await advisoryFloorFindings(root);
    expect(findings.map((f) => f.cause)).toEqual([
      expect.stringContaining(`parse5 7.3.0 under ${PLUGIN}, below 8.1.1`),
    ]);
    expect(findings[0]?.fix).toBe(
      `bun pm pkg set 'overrides[${PLUGIN}][parse5]=^8.1.1' && bun install`,
    );
  });

  test("the app's own parse5 7 beside the overridden copy is not the framework's to judge", async () => {
    const root = await app(
      lock({
        [PLUGIN]: `${PLUGIN}@2.0.4`,
        [`${PLUGIN}/parse5`]: 'parse5@8.1.1',
        parse5: 'parse5@7.3.0',
      }),
    );
    expect(await advisoryFloorFindings(root)).toEqual([]);
  });

  test('a git or tarball head is no version to order: skipped, never a crash of x doctor', async () => {
    const root = await app(
      lock({
        'solid-js': 'solid-js@github:solidjs/solid#4b0c3d1',
        'source-map-js': 'source-map-js@https://example.test/source-map-js.tgz',
        'sass/source-map-js': 'source-map-js@1.2.1',
      }),
    );
    const findings = await advisoryFloorFindings(root);
    expect(findings.map((f) => f.cause)).toEqual([expect.stringContaining('source-map-js 1.2.1')]);
  });

  test('no lockfile, or one that does not parse, is no finding: install has not run', async () => {
    expect(await advisoryFloorFindings(await app(undefined))).toEqual([]);
    expect(await advisoryFloorFindings(await app('{ not json'))).toEqual([]);
  });

  test('x doctor reports it beside the verdict, as a warning, never a finding', async () => {
    const root = await app(lock({ 'source-map-js': 'source-map-js@1.2.1' }));
    await Bun.write(
      join(root, 'app.config.ts'),
      "export const config = { name: 'fixture-app' };\n",
    );
    const result = await reportDoctor(probe({ root }));
    expect((result.findings ?? []).map((f) => f.code)).not.toContain(ADVISORY_FLOOR_UNMET);
    const data = result.data as { readonly warnings?: readonly { readonly code: string }[] };
    expect(data.warnings?.map((warning) => warning.code)).toContain(ADVISORY_FLOOR_UNMET);
  });
});
