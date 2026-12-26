// The `image-excluded-import` guard as `x new` emits it, run through the gate's own seam: a shipped
// file importing a path the dockerignore drops — relatively, through a workspace export or a
// tsconfig path — is reported at its line, REPORT ONLY; a shipped path and a test are not.

import { describe, expect, test } from 'bun:test';
import { shippedGuardReport } from './shipped-guard-fixture';

const IMAGE = {
  'docker/Dockerfile.dockerignore': '**/*.test.ts\ndocs\nscripts\npackages/db/src/testing.ts\n',
  'package.json': JSON.stringify({ name: 'app', private: true }),
  'packages/db/package.json': JSON.stringify({
    name: '@app/db',
    exports: { '.': './src/index.ts', './testing': './src/testing.ts' },
  }),
  'tsconfig.json': JSON.stringify({
    compilerOptions: { paths: { '@app/tools/*': ['./scripts/*'] } },
  }),
  'packages/db/src/index.ts': 'export const db = 1;\n',
  'packages/db/src/testing.ts': 'export const fake = 1;\n',
  'scripts/seed.ts': 'export const seed = 1;\n',
};

describe('unit · shipped guard · image-excluded-import', () => {
  test('build-push-action selects its ignore and retains a genuine excluded-target warning', async () => {
    const report = await shippedGuardReport('image-excluded-import', {
      ...IMAGE,
      '.github/workflows/image.yml':
        'steps:\n  - uses: docker/build-push-action@v6\n    with:\n      context: .\n      file: deploy/web.Dockerfile\n',
      'deploy/web.Dockerfile': 'FROM scratch\n',
      'deploy/web.Dockerfile.dockerignore': 'apps/web/fixtures\nscripts\n',
      '.dockerignore': 'apps\n',
      'apps/web/fixtures/data.ts': "import { fake } from '@app/db/testing';\n",
      'apps/web/app/live.ts': "import { seed } from '@app/tools/seed';\n",
    });
    expect(report.findings).toEqual([]);
    expect(report.warnings.map((finding) => finding.at)).toEqual(['apps/web/app/live.ts:1']);
    expect(report.warnings[0]?.cause).toContain('deploy/web.Dockerfile.dockerignore');
    expect(report.warnings[0]?.fix).toContain('deploy/web.Dockerfile.dockerignore');
    expect(report.warnings[0]?.cause).not.toContain('uncertain');
  });

  test('root ignore is used only when the selected specific file is absent, not empty', async () => {
    for (const specific of [false, true]) {
      const report = await shippedGuardReport('image-excluded-import', {
        ...IMAGE,
        '.github/workflows/image.yml':
          'steps:\n  - run: docker build --file deploy/web.Dockerfile .\n',
        'deploy/web.Dockerfile': 'FROM scratch\n',
        '.dockerignore': 'scripts\n',
        ...(specific ? { 'deploy/web.Dockerfile.dockerignore': '' } : {}),
        'apps/web/app/live.ts': "import { seed } from '@app/tools/seed';\n",
      });
      expect(report.warnings).toHaveLength(specific ? 0 : 1);
      if (!specific) {
        expect(report.warnings[0]?.cause).toContain('.dockerignore');
        expect(report.warnings[0]?.cause).not.toContain('Dockerfile.dockerignore');
        expect(report.warnings[0]?.fix).not.toContain('Dockerfile.dockerignore');
      }
    }
  });

  test('multiple Dockerfiles and dynamic actions use a deterministic, explicitly uncertain fallback', async () => {
    for (const workflow of [
      '',
      'steps:\n  - uses: docker/build-push-action@v6\n    with:\n      context: .\n      file: ${{ matrix.file }}\n',
    ]) {
      const report = await shippedGuardReport('image-excluded-import', {
        ...IMAGE,
        '.github/workflows/image.yml': workflow,
        'deploy/z.Dockerfile': 'FROM scratch\n',
        'deploy/a.Dockerfile': 'FROM scratch\n',
        'deploy/a.Dockerfile.dockerignore': 'apps\n',
        'apps/web/app/live.ts': "import { seed } from '@app/tools/seed';\n",
      });
      expect(report.warnings).toHaveLength(1);
      expect(report.warnings[0]?.cause).toContain('docker/Dockerfile.dockerignore');
      expect(report.warnings[0]?.cause).toContain('uncertain');
      expect(report.warnings[0]?.fix).toContain('uncertain');
    }
  });

  test('no image or applicable ignore remains silent', async () => {
    const report = await shippedGuardReport('image-excluded-import', {
      'deploy/web.Dockerfile': 'FROM scratch\n',
      'apps/web/app/live.ts': "import '../../../scripts/seed';\n",
    });
    expect([...report.findings, ...report.warnings]).toEqual([]);
  });

  test('an import the image drops is X_IMAGE_EXCLUDED_IMPORT at its line, a warning', async () => {
    const report = await shippedGuardReport('image-excluded-import', {
      ...IMAGE,
      'apps/web/app/a.ts': "import { x } from './x';\nimport { fake } from '@app/db/testing';\n",
      'apps/web/app/b.ts': "import { seed } from '@app/tools/seed';\n",
      'apps/web/app/c.ts': "import { seed } from '../../../scripts/seed';\n",
      'apps/web/app/x.ts': 'export const x = 1;\n',
      'packages/db/src/seed.ts': "import { fake } from './testing';\n",
    });
    expect(report.findings).toEqual([]);
    expect(report.warnings.map((finding) => [finding.code, finding.at])).toEqual([
      ['X_IMAGE_EXCLUDED_IMPORT', 'apps/web/app/a.ts:2'],
      ['X_IMAGE_EXCLUDED_IMPORT', 'apps/web/app/b.ts:1'],
      ['X_IMAGE_EXCLUDED_IMPORT', 'apps/web/app/c.ts:1'],
      ['X_IMAGE_EXCLUDED_IMPORT', 'packages/db/src/seed.ts:1'],
    ]);
  });

  test('an import into a directory a wildcard pattern drops is reported', async () => {
    const report = await shippedGuardReport('image-excluded-import', {
      ...IMAGE,
      'docker/Dockerfile.dockerignore': '**/__fixtures__\n',
      'apps/web/site/home/page.ts': "import { data } from '../__fixtures__/data';\n",
      'apps/web/site/__fixtures__/data.ts': 'export const data = 1;\n',
    });
    expect(report.warnings.map((finding) => [finding.code, finding.at])).toEqual([
      ['X_IMAGE_EXCLUDED_IMPORT', 'apps/web/site/home/page.ts:1'],
    ]);
  });

  test('a folder let back in brings back only what was out by its own name', async () => {
    const at = async (dockerignore: string) =>
      (
        await shippedGuardReport('image-excluded-import', {
          ...IMAGE,
          'docker/Dockerfile.dockerignore': dockerignore,
          'packages/db/src/seed.ts': "import { fake } from './testing';\n",
        })
      ).warnings.map((finding) => finding.at);
    expect(await at('**/testing.ts\n!packages\n')).toEqual(['packages/db/src/seed.ts:1']);
    expect(await at('**/testing.ts\n!packages/**\n')).toEqual([]);
    expect(await at('**/{testing,fixtures}.ts\n')).toEqual([]);
  });

  test('a shipped path, a test file and a type import are silent', async () => {
    const report = await shippedGuardReport('image-excluded-import', {
      ...IMAGE,
      'apps/web/app/a.ts': "import { db } from '@app/db';\n",
      'apps/web/app/b.test.ts': "import { fake } from '@app/db/testing';\n",
      'apps/web/app/c.ts': "import type { Seed } from '../../../scripts/seed';\n",
    });
    expect([...report.findings, ...report.warnings]).toEqual([]);
  });

  test('exact keys beat wildcards, every paths target is tried, a shipped shape resolves', async () => {
    const report = await shippedGuardReport('image-excluded-import', {
      ...IMAGE,
      'packages/db/package.json': JSON.stringify({
        name: '@app/db',
        exports: { './*': './src/public/*.ts', './testing': './src/testing.ts' },
      }),
      'tsconfig.json': JSON.stringify({
        compilerOptions: { paths: { '@app/tool': ['./missing', './scripts/tool'] } },
      }),
      'apps/web/app/a.ts': "import { fake } from '@app/db/testing';\n",
      'apps/web/app/b.ts': "import { tool } from '@app/tool';\n",
      'packages/web/src/c.ts': "import { x } from './testing';\n",
      'packages/web/src/testing.ts': 'export const x = 1;\n',
      'packages/web/src/testing/index.ts': 'export const x = 1;\n',
      'docker/Dockerfile.dockerignore': `${IMAGE['docker/Dockerfile.dockerignore']}packages/web/src/testing.ts\n`,
    });
    expect(report.warnings.map((finding) => finding.at)).toEqual([
      'apps/web/app/a.ts:1',
      'apps/web/app/b.ts:1',
    ]);
  });

  test('a conditional export, a ./ ignore pattern and a $import binding are read as Docker and Bun do', async () => {
    const report = await shippedGuardReport('image-excluded-import', {
      ...IMAGE,
      // Docker cleans `./scripts` to `scripts`; Bun takes the first condition it is running under.
      'docker/Dockerfile.dockerignore': '**/*.test.ts\n./scripts\npackages/db/src/testing.ts\n',
      'packages/db/package.json': JSON.stringify({
        name: '@app/db',
        exports: {
          '.': './src/index.ts',
          './testing': { types: './src/testing.d.ts', default: './src/testing.ts' },
        },
      }),
      'apps/web/app/a.ts': "import { fake } from '@app/db/testing';\n",
      'apps/web/app/b.ts': "import { seed } from '../../../scripts/seed';\n",
      // `$import` is an identifier: the keyword inside it neither starts nor ends a clause.
      'apps/web/app/c.ts': "import { $import, seed } from '../../../scripts/seed';\n",
    });
    expect(report.warnings.map((finding) => finding.at)).toEqual([
      'apps/web/app/a.ts:1',
      'apps/web/app/b.ts:1',
      'apps/web/app/c.ts:1',
    ]);
  });
});
