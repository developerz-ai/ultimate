// The `fixture-in-image` guard as `x new` emits it, run through the gate's own seam: a shipped file
// importing a devDependency or a test file is reported at its line, REPORT ONLY; a dropped file,
// a type import and an app with no image are not.

import { describe, expect, test } from 'bun:test';
import { shippedGuardReport } from './shipped-guard-fixture';

const IMAGE = {
  'docker/Dockerfile.dockerignore': '**/*.test.ts\ndocs\n',
  'package.json': JSON.stringify({
    devDependencies: { '@ultimat3/testing': '*', typescript: '*' },
    dependencies: { '@ultimat3/core': '*' },
  }),
};

describe('unit · shipped guard · fixture-in-image', () => {
  test('a literal workflow selects its specific ignore, not the scaffold or root rules', async () => {
    const report = await shippedGuardReport('fixture-in-image', {
      ...IMAGE,
      '.github/workflows/image.yml': 'steps:\n  - run: docker build -f deploy/web.Dockerfile .\n',
      'deploy/web.Dockerfile': 'FROM scratch\n',
      'deploy/web.Dockerfile.dockerignore': 'apps/web/fixtures\n',
      '.dockerignore': 'apps\n',
      'apps/web/fixtures/data.ts': "import '@ultimat3/testing';\n",
      'apps/web/app/live.ts': "import '@ultimat3/testing';\n",
    });
    expect(report.findings).toEqual([]);
    expect(report.warnings.map((finding) => finding.at)).toEqual(['apps/web/app/live.ts:1']);
    expect(report.warnings[0]?.cause).toContain('deploy/web.Dockerfile.dockerignore');
    expect(report.warnings[0]?.fix).toContain('deploy/web.Dockerfile.dockerignore');
    expect(report.warnings[0]?.cause).not.toContain('uncertain');
  });

  test('a sole Dockerfile is inferred, including buildx --file and normalized paths', async () => {
    for (const workflow of [
      '',
      'steps:\n  - run: docker buildx build --file=./deploy/web.Dockerfile .\n',
      'steps:\n  - run: docker build -f deploy/web.Dockerfile --build-arg "BUILD_ID=$SHA" -t "$SHORT" -t "$FULL" .\n',
    ]) {
      const report = await shippedGuardReport('fixture-in-image', {
        ...IMAGE,
        '.github/workflows/image.yaml': workflow,
        'deploy/web.Dockerfile': 'FROM scratch\n',
        'deploy/web.Dockerfile.dockerignore': '',
        'apps/web/app/live.ts': "import '@ultimat3/testing';\n",
      });
      expect(report.warnings).toHaveLength(1);
      expect(report.warnings[0]?.cause).toContain('deploy/web.Dockerfile.dockerignore');
      expect(report.warnings[0]?.cause).not.toContain('uncertain');
      if (workflow === '') expect(report.warnings[0]?.cause).toContain('inferred');
    }
  });

  test('dynamic, conflicting and non-root builds explicitly assume the legacy ignore', async () => {
    for (const command of [
      'docker build -f $DOCKERFILE .',
      'docker build -f deploy/web.Dockerfile .\n  - run: docker build -f Dockerfile .',
      'docker build -f deploy/web.Dockerfile deploy',
      'docker build -f deploy/web.Dockerfile https://example.com/repo.git',
      'docker build -f ../Dockerfile .',
    ]) {
      const report = await shippedGuardReport('fixture-in-image', {
        ...IMAGE,
        '.github/workflows/image.yml': `steps:\n  - run: ${command}\n`,
        'deploy/web.Dockerfile': 'FROM scratch\n',
        'deploy/web.Dockerfile.dockerignore': 'apps\n',
        'apps/web/app/live.ts': "import '@ultimat3/testing';\n",
      });
      expect(report.warnings).toHaveLength(1);
      expect(report.warnings[0]?.cause).toContain('docker/Dockerfile.dockerignore');
      expect(report.warnings[0]?.cause).toContain('uncertain');
      expect(report.warnings[0]?.fix).toContain('uncertain');
    }
  });

  test('a shipped value import of a devDependency or a test file is X_FIXTURE_IN_IMAGE, a warning', async () => {
    const report = await shippedGuardReport('fixture-in-image', {
      ...IMAGE,
      'packages/db/src/seed.ts':
        "import { a } from './a';\nimport { expect } from '@ultimat3/testing';\n",
      'apps/web/app/x.ts': "export { helper } from './helper.test';\n",
    });
    expect(report.findings).toEqual([]);
    expect(report.warnings.map((finding) => [finding.code, finding.at])).toEqual([
      ['X_FIXTURE_IN_IMAGE', 'apps/web/app/x.ts:1'],
      ['X_FIXTURE_IN_IMAGE', 'packages/db/src/seed.ts:2'],
    ]);
    expect(report.warnings[0]?.fix).toContain('docker/Dockerfile.dockerignore');
  });

  test('a shipped file already named as a test is told only to add the dockerignore rule', async () => {
    const report = await shippedGuardReport('fixture-in-image', {
      'docker/Dockerfile.dockerignore': 'docs\n',
      'package.json': IMAGE['package.json'],
      'apps/web/app/a.test.ts': "import { expect } from '@ultimat3/testing';\n",
      'apps/web/app/b.ts': "import { expect } from '@ultimat3/testing';\n",
    });
    const fixes = Object.fromEntries(report.warnings.map((finding) => [finding.at, finding.fix]));
    expect(Object.keys(fixes).sort()).toEqual(['apps/web/app/a.test.ts:1', 'apps/web/app/b.ts:1']);
    expect(fixes['apps/web/app/a.test.ts:1']).toContain('**/*.test.ts');
    expect(fixes['apps/web/app/a.test.ts:1']).not.toContain('rename');
    expect(fixes['apps/web/app/b.ts:1']).toContain('rename it to *.test.ts');
  });

  test('a dropped file, a tool input, a type import and a dependency are silent', async () => {
    const report = await shippedGuardReport('fixture-in-image', {
      ...IMAGE,
      'apps/web/app/a.test.ts': "import { expect } from '@ultimat3/testing';\n",
      'apps/web/app/b.ts': "import type { States } from '@ultimat3/testing';\n",
      'apps/web/app/c.ts': "import { defineError } from '@ultimat3/core/page';\n",
      'apps/web/app/d.island.states.ts':
        "import { defineIslandStates } from '@ultimat3/testing';\n",
      'apps/web/exercise.ts': "import { defineExercise } from '@ultimat3/testing';\n",
    });
    expect([...report.findings, ...report.warnings]).toEqual([]);
  });

  test('a file under a directory a wildcard pattern drops is not in the image', async () => {
    const report = await shippedGuardReport('fixture-in-image', {
      ...IMAGE,
      'docker/Dockerfile.dockerignore': '**/__fixtures__\napps/web/legacy/*\n',
      'apps/web/app/__fixtures__/data.ts': "import { expect } from '@ultimat3/testing';\n",
      'apps/web/legacy/old/page.ts': "import { expect } from '@ultimat3/testing';\n",
    });
    expect([...report.findings, ...report.warnings]).toEqual([]);
  });

  test('an app that builds no image has nothing to guard', async () => {
    const report = await shippedGuardReport('fixture-in-image', {
      'package.json': IMAGE['package.json'],
      'packages/db/src/seed.ts': "import { expect } from '@ultimat3/testing';\n",
    });
    expect([...report.findings, ...report.warnings]).toEqual([]);
  });

  // `docker build`'s own answers (`guard-dockerignore-rules.test.ts` holds the measured table).
  test('braces keep nothing out, and a folder let back in brings back none of its tests', async () => {
    const files = {
      ...IMAGE,
      'packages/db/src/a.test.ts': "import { expect } from '@ultimat3/testing';\n",
      'packages/db/src/seed.ts': "import { row } from './a.test';\n",
    };
    const at = async (dockerignore: string) =>
      (
        await shippedGuardReport('fixture-in-image', {
          ...files,
          'docker/Dockerfile.dockerignore': dockerignore,
        })
      ).warnings.map((finding) => finding.at);
    // Docker knows no braces: the test ships, and it is what fails in the image.
    expect(await at('**/*.test.{ts,tsx}\n')).toEqual(['packages/db/src/a.test.ts:1']);
    // `packages` was never out, so `!packages` lets nothing in: the test is gone, its importer is not.
    expect(await at('**/*.test.ts\n!packages\n')).toEqual(['packages/db/src/seed.ts:1']);
  });

  test('the last matching dockerignore rule decides, and a shipped test file is in the image', async () => {
    const report = await shippedGuardReport('fixture-in-image', {
      ...IMAGE,
      'docker/Dockerfile.dockerignore':
        '**/*.test.ts\napps/web/fixtures\n!apps/web/fixtures/keep.ts\n',
      // Re-included: it ships, so its import of a devDependency is the image's.
      'apps/web/fixtures/keep.ts': "import { expect } from '@ultimat3/testing';\n",
      'apps/web/fixtures/drop.ts': "import { expect } from '@ultimat3/testing';\n",
      // `*.spec.ts` is not dropped here: the file ships and the import resolves in the image.
      'apps/web/app/a.ts': "import { helper } from './helper.spec';\n",
      'apps/web/app/helper.spec.ts': 'export const helper = 1;\n',
      // A type import after a value statement is still a type import.
      'apps/web/app/b.ts': "export const n = 1\nimport type { T } from './t.test';\n",
    });
    expect(report.warnings.map((finding) => finding.at)).toEqual(['apps/web/fixtures/keep.ts:1']);
  });
});
