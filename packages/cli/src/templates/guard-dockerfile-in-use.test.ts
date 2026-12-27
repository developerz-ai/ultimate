// Which ignore file the image guards read: the one Docker reads for the Dockerfile the app builds
// from. Driven through both guards as the gate runs them, then over the readers themselves.

import { describe, expect, test } from 'bun:test';
import { builtDockerfiles, ignoreFileInUse } from './guard-dockerfile-in-use';
import { shippedGuardReport } from './shipped-guard-fixture';

/** A run's one walk, over a map: a glob is matched as Bun matches it. */
const walkOf = (files: Readonly<Record<string, string>>) => ({
  files: async (glob: string) =>
    Object.keys(files)
      .filter((path) => new Bun.Glob(glob).match(path))
      .sort()
      .map((path) => ({ path, text: files[path] ?? '' })),
});

const named = (path: string, text: string): readonly string[] =>
  builtDockerfiles([{ path, text }]).named;
const elsewhere = (path: string, text: string): readonly string[] =>
  builtDockerfiles([{ path, text }]).elsewhere;

/** What a workflow fills in when it runs: no file of the app by that name. */
const LATER = `\${{ matrix.file }}`;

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

  // The name was judged as one the search finds by itself, and the scaffold's file was read instead.
  test('a file a build names is the one it is built from, whatever it is called', async () => {
    const report = await shippedGuardReport('image-excluded-import', {
      'docker/Dockerfile': 'FROM oven/bun\n',
      'docker/Dockerfile.dockerignore': 'docs\n',
      'deploy/Containerfile': 'FROM oven/bun\n',
      'deploy/Containerfile.dockerignore': 'tools\n',
      'bin/image.sh': 'docker build -f deploy/Containerfile .\n',
      'tools/seed.ts': 'export const seed = 1;\n',
      'docs/sample.ts': 'export const sample = 1;\n',
      'apps/web/app/a.ts': "import { seed } from '../../../tools/seed';\n",
      'apps/web/app/b.ts': "import { sample } from '../../../docs/sample';\n",
    });
    expect(report.warnings.map((finding) => finding.at)).toEqual(['apps/web/app/a.ts:1']);
    expect(report.warnings[0]?.cause).toContain('which deploy/Containerfile.dockerignore keeps');
    expect(report.warnings[0]?.cause).toEndWith('nothing is published');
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

  // The one with no ignore file ships everything: rules held for certain were held for it too.
  test('a second Dockerfile with no ignore file at all is a doubt, said like any other', async () => {
    const files = {
      'docker/Dockerfile': 'FROM a\n',
      'docker/Dockerfile.dockerignore': 'tools\n',
      'deploy/web.Dockerfile': 'FROM a\n',
    };
    expect(await read(files)).toEqual({
      path: 'docker/Dockerfile.dockerignore',
      text: 'tools\n',
      doubt:
        ' (judged by docker/Dockerfile.dockerignore: no workflow, compose file or script says whether the image is built from deploy/web.Dockerfile or docker/Dockerfile)',
    });
    const both = 'docker build -f docker/Dockerfile .\ndocker build -f deploy/web.Dockerfile .\n';
    expect((await read({ ...files, 'bin/image.sh': both }))?.doubt).toContain(
      'the app builds from both deploy/web.Dockerfile and docker/Dockerfile',
    );
  });

  // Docker reads the `.dockerignore` of the folder it is handed, and nothing of the app is in there.
  test('an image built from another folder than the root is not the app’s', async () => {
    const files = {
      'docker/Dockerfile': 'FROM a\n',
      'docker/Dockerfile.dockerignore': 'tools\n',
      '.dockerignore': 'docs\n',
      'deploy/Dockerfile': 'FROM nginx\n',
      'bin/image.sh': 'docker build -f deploy/Dockerfile deploy\n',
    };
    expect(await read(files)).toEqual({
      path: 'docker/Dockerfile.dockerignore',
      text: 'tools\n',
      doubt: '',
    });
    const { 'docker/Dockerfile': _, 'docker/Dockerfile.dockerignore': __, ...only } = files;
    expect(await read(only)).toBeUndefined();
  });

  test('a compose service built from a folder is not the app’s, whatever lies at the root', async () => {
    const files = {
      Dockerfile: 'FROM a\n',
      '.dockerignore': 'docs\n',
      'docker/Dockerfile': 'FROM a\n',
      'docker/Dockerfile.dockerignore': 'tools\n',
      'compose.yaml':
        'services:\n  proxy:\n    build:\n      context: deploy\n      dockerfile: Dockerfile\n',
      'bin/image.sh': 'docker build -f docker/Dockerfile .\n',
    };
    // Read as the root's `Dockerfile`, it made a second one of the app's, and a doubt.
    expect(await read(files)).toEqual({
      path: 'docker/Dockerfile.dockerignore',
      text: 'tools\n',
      doubt: '',
    });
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

  test('every builder that takes a Dockerfile, however its command is broken over lines', () => {
    const web = ['deploy/web.Dockerfile'];
    for (const tool of ['docker image', 'docker buildx', 'podman', 'nerdctl', 'depot', 'buildah']) {
      expect(named('a.sh', `${tool} build -f deploy/web.Dockerfile .`)).toEqual(web);
    }
    // Folded YAML: no backslash, and a flag opens the line.
    expect(
      named('a.yml', '- run: >\n    docker build\n    -t app\n    -f deploy/web.Dockerfile\n    .'),
    ).toEqual(web);
    // The line that ends it is the folder, and says whose image it is.
    const folded = '- run: >\n    docker build\n    -f deploy/web.Dockerfile\n    deploy';
    expect(builtDockerfiles([{ path: 'a.yml', text: folded }])).toEqual({
      named: [],
      elsewhere: ['deploy/web.Dockerfile'],
    });
    const tagged = `docker build -t \${{ inputs.tag || 'app' }} -f deploy/web.Dockerfile .`;
    expect(named('a.yml', `- run: ${tagged}`)).toEqual(web);
  });

  test('a file a build names needs no name of a Dockerfile; one it fills in later names none', () => {
    const own = ['deploy/Containerfile'];
    expect(named('a.sh', 'docker build -f deploy/Containerfile .')).toEqual(own);
    expect(named('fly.toml', '[build]\n  dockerfile = "deploy/Containerfile"')).toEqual(own);
    // A quoted text is one word, whatever stands in it: no `&` in one ends the command.
    const web = ['deploy/web.Dockerfile'];
    const titled = "--build-arg 'TITLE=a & b; c' -f deploy/web.Dockerfile .";
    expect(named('a.sh', `docker build ${titled}`)).toEqual(web);
    const escaped = 'docker build --build-arg "TITLE=a | b" -f deploy/web.Dockerfile .';
    expect(named('package.json', JSON.stringify({ image: escaped }))).toEqual(web);
    expect(named('a.sh', 'docker build -f "deploy/my file" .')).toEqual(['deploy/my file']);
    expect(named('a.sh', 'docker build -f "deploy/my\tfile" .')).toEqual(['deploy/my\tfile']);
    // The quote that ends the command opens none.
    const spawned = `exec("docker build -f deploy/web.Dockerfile ."); exec("test -f a.Dockerfile")`;
    expect(named('scripts/image.ts', spawned)).toEqual(web);
    const step = (file: string): string =>
      `- uses: docker/build-push-action@v6\n  with:\n    context: .\n    file: ${file}`;
    expect(named('a.yml', step('deploy/Containerfile'))).toEqual(own);
    expect(named('a.yml', step(LATER))).toEqual([]);
    for (const file of ['-', '"$FILE"', LATER])
      expect(named('a.sh', `docker build -f ${file} .`), file).toEqual([]);
    // The key of anything else that is a file.
    expect(named('a.yml', '- uses: some/upload@v1\n  with:\n    file: deploy/report')).toEqual([]);
  });

  test('a compose service’s Dockerfile is found from its context, and that from its own file', () => {
    const service = (build: string): string => `services:\n  web:\n    build: ${build}\n`;
    const at = (path: string, build: string) => builtDockerfiles([{ path, text: service(build) }]);
    const web = { named: ['docker/web.Dockerfile'], elsewhere: [] };
    const file = 'dockerfile: docker/web.Dockerfile';
    expect(at('compose.yaml', `{ context: ., ${file} }`)).toEqual(web);
    expect(at('compose.yaml', `{ ${file} }`)).toEqual(web);
    expect(at('docker/compose.yaml', `{ context: .., ${file} }`)).toEqual(web);
    expect(at('compose.yaml', '.')).toEqual({ named: ['Dockerfile'], elsewhere: [] });
    const folder = { named: [], elsewhere: ['deploy/Dockerfile'] };
    expect(at('compose.yaml', '{ context: deploy, dockerfile: Dockerfile }')).toEqual(folder);
    expect(at('compose.yaml', './deploy/')).toEqual(folder);
    expect(at('ops/compose.yaml', '../deploy')).toEqual(folder);
    expect(at('compose.yaml', '{ context: api, dockerfile: ../deploy/Dockerfile }')).toEqual(
      folder,
    );
    const none = { named: [], elsewhere: [] };
    for (const context of ['https://example.com/a.git', '$DIR', '../other', '/srv/app'])
      expect(at('compose.yaml', `{ context: "${context}", ${file} }`), context).toEqual(none);
    // Written once and taken by each service.
    const shared = `x-build: &build\n  context: deploy\nservices:\n  web:\n    build: *build\n  jobs:\n    build:\n      <<: *build\n      dockerfile: jobs.Dockerfile\n`;
    expect(builtDockerfiles([{ path: 'compose.yaml', text: shared }])).toEqual({
      named: [],
      elsewhere: ['deploy/Dockerfile', 'deploy/jobs.Dockerfile'],
    });
  });

  test('a workflow’s Dockerfile is found from the root, and its context says whose image it is', () => {
    const step = (rows: string): string =>
      `jobs:\n  image:\n    steps:\n      - uses: docker/build-push-action@v6\n        with: { ${rows} }\n`;
    expect(elsewhere('a.yml', step('context: deploy, file: deploy/Dockerfile'))).toEqual([
      'deploy/Dockerfile',
    ]);
    expect(elsewhere('a.yml', step('context: ./deploy'))).toEqual(['deploy/Dockerfile']);
    expect(named('a.yml', step('context: ., push: true'))).toEqual(['Dockerfile']);
    expect(named('a.yml', step('push: true'))).toEqual(['Dockerfile']);
    const later = `context: "${LATER}", file: "${LATER}/Dockerfile"`;
    expect(builtDockerfiles([{ path: 'a.yml', text: step(later) }])).toEqual({
      named: [],
      elsewhere: [],
    });
    expect(named('a.yml', step('context: ".", file: ./docker/web.Dockerfile'))).toEqual([
      'docker/web.Dockerfile',
    ]);
  });

  test('YAML the parser refuses is read as text, and one that names itself ends', () => {
    expect(named('a.yml', 'a: *nope\ndockerfile: deploy/web.Dockerfile')).toEqual([
      'deploy/web.Dockerfile',
    ]);
    expect(named('a.yml', 'a: &a\n  dockerfile: deploy/web.Dockerfile\n  b: *a')).toEqual([
      'deploy/web.Dockerfile',
    ]);
  });

  test('the context is a folder only where the command says so', () => {
    const elsewhere = (text: string) => builtDockerfiles([{ path: 'a.sh', text }]).elsewhere;
    // A flag that takes no value stands before the context, and is none of its own.
    for (const flag of ['--pull', '--push', '--load', '--no-cache', '--quiet', '-q', '--rm']) {
      expect(elsewhere(`docker build -f deploy/Dockerfile ${flag} deploy`), flag).toEqual([
        'deploy/Dockerfile',
      ]);
    }
    // Wherever its flags stand, the context is the word that is none, and the last one of several.
    for (const words of [
      'deploy --pull',
      'deploy -t web',
      'deploy --tag web --pull -q',
      '--build-arg MODE=. deploy',
      '--build-arg "TITLE=a b" deploy',
      'deploy --build-arg "TITLE=a b"',
      "deploy --build-arg 'TITLE=a b' --label \"a='b c' d\"",
      'deploy --build-arg "TITLE=a b & c"',
      '--build-arg "TITLE=a b & c" deploy',
      '"deploy" --pull',
      `deploy -t web:${LATER}`,
      `-t ${LATER} deploy --push 2>&1`,
    ]) {
      expect(elsewhere(`docker build -f deploy/Dockerfile ${words}`), words).toEqual([
        'deploy/Dockerfile',
      ]);
    }
    expect(elsewhere('docker build deploy --file="$PWD/deploy/web.Dockerfile"')).toEqual([
      'deploy/web.Dockerfile',
    ]);
    for (const flag of ['-t', '--tag', '--target', '--platform'])
      expect(elsewhere(`docker build -f deploy/Dockerfile ${flag} deploy`), flag).toEqual([]);
    expect(elsewhere('docker build deploy')).toEqual(['deploy/Dockerfile']);
    expect(elsewhere('docker build -t web -f deploy/web.Dockerfile ./deploy/')).toEqual([
      'deploy/web.Dockerfile',
    ]);
    expect(elsewhere('docker build --file=deploy/web.Dockerfile deploy > log')).toEqual([
      'deploy/web.Dockerfile',
    ]);
    for (const root of [
      '. -t web',
      '. --build-arg "TITLE=a b"',
      ". --build-arg 'TITLE=a b' --pull",
      '. > log',
      '. 2>&1',
      '-t web "$PWD"',
      '--push $DIR',
      '-t web',
    ]) {
      expect(elsewhere(`docker build -f deploy/web.Dockerfile ${root}`)).toEqual([]);
    }
    // Built both ways, it is the app's.
    expect(elsewhere('docker build -f d/Dockerfile d\ndocker build -f d/Dockerfile .')).toEqual([]);
  });

  // Unclosed, an expression was looked for to the end of the file from each place one opened (#1775).
  test('a long file that closes nothing costs its length, not its square', () => {
    const from = performance.now();
    for (const piece of [
      'docker build ${{ ',
      '${{',
      'docker build -f x "',
      '\n   ',
      'file: ',
      '" ',
    ]) {
      builtDockerfiles([{ path: 'a.sh', text: piece.repeat(40_000) }]);
      builtDockerfiles([{ path: 'a.yml', text: `a: |\n  ${piece.repeat(40_000)}` }]);
    }
    expect(performance.now() - from).toBeLessThan(10_000);
  }, 60_000);

  test('a script on the line of another one is not part of its build', () => {
    const scripts = {
      image: 'docker build -f deploy/web.Dockerfile .',
      has: 'test -f docker/Dockerfile',
    };
    expect(named('package.json', JSON.stringify({ scripts }))).toEqual(['deploy/web.Dockerfile']);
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
    expect(named('a.sh', 'test -f docker/Dockerfile')).toEqual([]);
    expect(named('a.yml', '- run: hadolint --file docker/Dockerfile')).toEqual([]);
    // Beside a build on its own line, before it or after.
    const build = 'docker build -f deploy/web.Dockerfile .';
    for (const line of [
      `test -f docker/Dockerfile && ${build}`,
      `${build}; test -f docker/Dockerfile`,
      `${build} | grep -f docker/Dockerfile`,
    ]) {
      expect(named('a.sh', line)).toEqual(['deploy/web.Dockerfile']);
    }
    expect(named('a.sh', '')).toEqual([]);
  });
});
