// Which ignore file the image guards read: the one Docker reads for the Dockerfile the app builds
// from. Driven through both guards as the gate runs them, then over the readers themselves.

import { describe, expect, test } from 'bun:test';
import { ignoreFileInUse, namedDockerfiles } from './guard-dockerfile-in-use';
import { shippedGuardReport } from './shipped-guard-fixture';

/** A run's one walk, over a map: a glob is matched as Bun matches it. */
const walkOf = (files: Readonly<Record<string, string>>) => ({
  files: async (glob: string) =>
    Object.keys(files)
      .filter((path) => new Bun.Glob(glob).match(path))
      .sort()
      .map((path) => ({ path, text: files[path] ?? '' })),
});

const named = (path: string, text: string): readonly string[] => namedDockerfiles([{ path, text }]);

/** The reported app: the scaffold's Dockerfile still there, the image built from another folder. */
const MOVED = {
  'docker/Dockerfile': 'FROM oven/bun\n',
  'docker/Dockerfile.dockerignore': 'docs\n',
  'deploy/web.Dockerfile': 'FROM oven/bun\n',
  'deploy/web.Dockerfile.dockerignore': '**/*.test.ts\ntools\napps/web/lab\n',
  'package.json': JSON.stringify({ devDependencies: { '@ultimat3/testing': '*' } }),
};
const BUILDS = {
  '.github/workflows/deploy.yml':
    'jobs:\n  image:\n    steps:\n      - run: docker build -f deploy/web.Dockerfile -t app .\n',
};
const TESTING = "import { expect } from '@ultimat3/testing';\n";

describe('unit · shipped guards · the ignore file of the Dockerfile the app builds from', () => {
  test('a Dockerfile in another folder is followed, and what its image lacks is not judged', async () => {
    const report = await shippedGuardReport('fixture-in-image', {
      ...MOVED,
      ...BUILDS,
      // Dropped by the file the image is built with, kept by the one it is not.
      'apps/web/lab/try.ts': TESTING,
      'apps/web/app/a.test.ts': TESTING,
      'apps/web/app/b.ts': TESTING,
    });
    expect(report.warnings.map((finding) => finding.at)).toEqual(['apps/web/app/b.ts:1']);
    expect(report.warnings[0]?.cause).toContain('deploy/web.Dockerfile.dockerignore ships this');
    expect(report.warnings[0]?.fix).toContain('add it to deploy/web.Dockerfile.dockerignore');
    expect(JSON.stringify(report.warnings)).not.toContain('docker/Dockerfile.dockerignore');
  });

  test('image-excluded-import follows it too', async () => {
    const report = await shippedGuardReport('image-excluded-import', {
      ...MOVED,
      ...BUILDS,
      'tools/seed.ts': 'export const seed = 1;\n',
      'docs/sample.ts': 'export const sample = 1;\n',
      'apps/web/app/a.ts': "import { seed } from '../../../tools/seed';\n",
      // `docs` is out of the image only by the file nothing is built with.
      'apps/web/app/b.ts': "import { sample } from '../../../docs/sample';\n",
    });
    expect(report.warnings.map((finding) => finding.at)).toEqual(['apps/web/app/a.ts:1']);
    expect(report.warnings[0]?.cause).toContain('which deploy/web.Dockerfile.dockerignore keeps');
  });

  test('where nothing says which one, the finding says which file it read, and why', async () => {
    const report = await shippedGuardReport('fixture-in-image', {
      ...MOVED,
      'apps/web/app/b.ts': TESTING,
    });
    expect(report.warnings).toHaveLength(1);
    expect(report.warnings[0]?.cause).toEndWith(
      '(judged by docker/Dockerfile.dockerignore: no workflow, compose file or script says whether the image is built from deploy/web.Dockerfile or docker/Dockerfile)',
    );
  });

  test('the only Dockerfile an app holds needs nothing to name it, and no doubt is stated', async () => {
    const report = await shippedGuardReport('image-excluded-import', {
      'deploy/web.Dockerfile': 'FROM oven/bun\n',
      'deploy/web.Dockerfile.dockerignore': 'tools\n',
      'tools/seed.ts': 'export const seed = 1;\n',
      'apps/web/app/a.ts': "import { seed } from '../../../tools/seed';\n",
    });
    expect(report.warnings.map((finding) => finding.at)).toEqual(['apps/web/app/a.ts:1']);
    expect(report.warnings[0]?.cause).toEndWith('nothing is published');
  });
});

describe('unit · the Dockerfile in use · which ignore file is read', () => {
  const read = async (files: Readonly<Record<string, string>>) =>
    await ignoreFileInUse(walkOf(files));

  test('a Dockerfile with no ignore file of its own is built with the root .dockerignore', async () => {
    expect(await read({ Dockerfile: 'FROM a\n', '.dockerignore': 'docs\n' })).toEqual({
      path: '.dockerignore',
      text: 'docs\n',
      doubt: '',
    });
  });

  test('its own ignore file replaces the root one, which Docker then never opens', async () => {
    const files = { '.dockerignore': 'docs\n', 'docker/Dockerfile.dockerignore': 'tools\n' };
    expect((await read(files))?.path).toBe('docker/Dockerfile.dockerignore');
  });

  test('no Dockerfile, or one built with no ignore file at all, is nothing to read', async () => {
    expect(await read({ 'package.json': '{}' })).toBeUndefined();
    expect(await read({ '.dockerignore': 'docs\n' })).toBeUndefined();
    expect(await read({ 'docker/Dockerfile': 'FROM a\n' })).toBeUndefined();
    // The one built has none: the other one's rules are not this image's.
    const { 'deploy/web.Dockerfile.dockerignore': _, ...rest } = { ...MOVED, ...BUILDS };
    expect(await read(rest)).toBeUndefined();
  });

  test('two built: the one `x build --target docker` builds is read, and the doubt names both', async () => {
    const both = await read({
      ...MOVED,
      ...BUILDS,
      'package.json': JSON.stringify({ scripts: { image: 'x build --target docker' } }),
    });
    expect(both?.path).toBe('docker/Dockerfile.dockerignore');
    expect(both?.doubt).toBe(
      ' (judged by docker/Dockerfile.dockerignore: the app builds from both deploy/web.Dockerfile and docker/Dockerfile)',
    );
  });

  test('two Dockerfiles read by one ignore file leave no doubt about the file', async () => {
    const files = {
      'a.Dockerfile': 'FROM a\n',
      'b.Dockerfile': 'FROM b\n',
      '.dockerignore': 'd\n',
    };
    expect(await read(files)).toEqual({ path: '.dockerignore', text: 'd\n', doubt: '' });
  });

  test('a Dockerfile deeper than the search looks is found by its name in a build', async () => {
    const deep = 'ops/images/web/Dockerfile';
    const files = {
      [deep]: 'FROM a\n',
      [`${deep}.dockerignore`]: 'tools\n',
      'compose.yaml': `services:\n  web:\n    build:\n      context: .\n      dockerfile: ${deep}\n`,
    };
    expect((await read(files))?.path).toBe(`${deep}.dockerignore`);
  });
});

describe('unit · the Dockerfile in use · what names one', () => {
  test('a -f, a --file, a key of a workflow, a compose file or a script', () => {
    const web = ['deploy/web.Dockerfile'];
    expect(named('a.yml', '- run: docker build -f deploy/web.Dockerfile .')).toEqual(web);
    expect(
      named('a.sh', 'docker buildx build --push \\\n  --file=./deploy/web.Dockerfile .'),
    ).toEqual(web);
    expect(named('a.yml', `  file: \${{ github.workspace }}/deploy/web.Dockerfile`)).toEqual(web);
    expect(named('a.sh', 'docker build -f "$PWD/deploy/web.Dockerfile" .')).toEqual(web);
    expect(named('a.yml', "  dockerfile: '../deploy/web.Dockerfile'")).toEqual(web);
    expect(named('a.yml', 'env:\n  DOCKERFILE: deploy/web.Dockerfile')).toEqual(web);
    expect(named('fly.toml', '[build]\n  dockerfile = "deploy/web.Dockerfile"')).toEqual(web);
    expect(named('package.json', '{"image":"docker build -f deploy/web.Dockerfile ."}')).toEqual(
      web,
    );
  });

  test('a docker build that names none builds the root Dockerfile', () => {
    expect(named('a.yml', '- run: docker build -t app .')).toEqual(['Dockerfile']);
    expect(named('a.sh', 'docker build \\\n  -t app \\\n  -f docker/Dockerfile .')).toEqual([
      'docker/Dockerfile',
    ]);
  });

  test('a comment, a path filter and another -f are no build', () => {
    expect(named('a.yml', '# docker build -f docker/Dockerfile .')).toEqual([]);
    expect(named('a.yml', "on:\n  push:\n    paths:\n      - 'docker/Dockerfile'")).toEqual([]);
    expect(named('a.sh', 'docker compose -f docker/docker-compose.prod.yml up -d')).toEqual([]);
    expect(named('a.sh', '')).toEqual([]);
  });
});
