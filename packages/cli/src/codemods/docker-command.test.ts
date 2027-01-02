// The docker-command codemod: the image `x new` wrote before 33.6.0 takes a release command in place
// of its server, where the Dockerfile's last line is still the shipped one.

import { describe, expect, test } from 'bun:test';
import { names } from '../templates/naming';
import { containerFiles } from '../templates/scaffold-container';
import { memoryCodemodApp } from './codemod';
import { codemod } from './docker-command';

const PATH = 'docker/Dockerfile';
const TODAY = String(containerFiles(names('shop')).find((file) => file.path === PATH)?.contents);
const COMMAND = 'CMD ["bun", "apps/web/server.ts"]';
const SHIPPED = COMMAND.replace('CMD', 'ENTRYPOINT');
const OLDER = TODAY.replace(COMMAND, SHIPPED);

describe('unit · codemod docker-command', () => {
  test('an older Dockerfile ends as x new writes it today, once', async () => {
    expect(OLDER).not.toBe(TODAY);
    const app = memoryCodemodApp({ [PATH]: OLDER });
    expect(await codemod.run(app)).toEqual({ changed: [PATH], skipped: [] });
    expect(app.files[PATH]).toBe(TODAY);
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
  });

  test.each([
    ['today`s own', TODAY],
    ['one with a command of its own', `${OLDER}CMD ["--smol"]\n`],
    ['one with an indented command of its own', `${OLDER}  CMD ["--smol"]\n`],
    ['one with an indented stage after it', `${OLDER}  FROM acme/init:3\n`],
    ['one with another entrypoint', OLDER.replace('"bun", "apps', '"tini", "bun", "apps')],
    ['one on another base', OLDER.replaceAll('FROM oven/bun', 'FROM registry.acme.test/bun')],
    [
      'one that builds on Bun and runs on another image',
      OLDER.replace('FROM deps AS runtime', 'FROM acme/init:3 AS runtime'),
    ],
    [
      'one whose last stage is named over two lines',
      OLDER.replace('FROM deps AS runtime', 'FROM acme/init:3 \\\n  AS runtime'),
    ],
    ['one whose base is an argument', OLDER.replace('FROM deps AS runtime', 'FROM $BASE')],
    ['one with the line in an earlier stage', `${OLDER}FROM oven/bun:1.5-alpine\n`],
    [
      'one whose earlier stage starts something',
      OLDER.replace('FROM deps AS runtime', 'CMD ["sh"]\nFROM deps AS runtime'),
    ],
    ['one that only quotes the line', TODAY.replace(COMMAND, `# ${COMMAND}`)],
  ])('%s is left as it is', async (_name, held) => {
    const app = memoryCodemodApp({ [PATH]: held });
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
    expect(app.files[PATH]).toBe(held);
  });

  test('a stage is followed to its image, whatever its case and its platform', async () => {
    const app = memoryCodemodApp({
      [PATH]: `FROM --platform=linux/amd64 docker.io/oven/bun:1.5-alpine as Deps\n  FROM deps\n${SHIPPED}\n`,
    });
    expect((await codemod.run(app)).changed).toEqual([PATH]);
  });

  test.each([
    ['as a text', `expect(file).toContain('${SHIPPED}');`],
    [
      'as a pattern',
      String.raw`expect(file).toMatch(/ENTRYPOINT \["bun", "apps\/web\/server.ts"\]/);`,
    ],
  ])(
    'a test of the app that holds the older line, %s, keeps the file and is named',
    async (_as, source) => {
      const app = memoryCodemodApp({ [PATH]: OLDER, 'docker/image.test.ts': source });
      const { changed, skipped } = await codemod.run(app);
      expect(changed).toEqual([]);
      expect(app.files[PATH]).toBe(OLDER);
      expect(skipped.map(({ path }) => path)).toEqual([PATH]);
      expect(skipped[0]?.reason).toContain('docker/image.test.ts');
      expect(skipped[0]?.diff).toContain(`+${COMMAND}`);
    },
  );

  test('a test that reads another line, or is a dependency`s, holds nothing', async () => {
    const app = memoryCodemodApp({
      [PATH]: OLDER,
      'docker/image.test.ts': 'expect(file).toContain("ENTRYPOINT");',
      'node_modules/acme/docker.test.ts': `expect(file).toContain('${SHIPPED}');`,
    });
    expect((await codemod.run(app)).changed).toEqual([PATH]);
  });

  test('no Dockerfile is nothing', async () => {
    expect(await codemod.run(memoryCodemodApp({}))).toEqual({ changed: [], skipped: [] });
  });
});
