// The docker-patches codemod: the image's install keeps the files `bun patch` wrote, where the
// Dockerfile's `find` line is still the one `x new` writes.

import { describe, expect, test } from 'bun:test';
import { names } from '../templates/naming';
import { containerFiles } from '../templates/scaffold-container';
import { memoryCodemodApp } from './codemod';
import { codemod } from './docker-patches';

const PATH = 'docker/Dockerfile';
const TODAY = String(containerFiles(names('shop')).find((file) => file.path === PATH)?.contents);
const KEPT = " ! -name '*.patch'";

describe('unit · codemod docker-patches', () => {
  test('an older Dockerfile gains the one name x new writes today, once', async () => {
    expect(TODAY.split(KEPT)).toHaveLength(2);
    const app = memoryCodemodApp({ [PATH]: TODAY.replace(KEPT, '') });
    expect(await codemod.run(app)).toEqual({ changed: [PATH], skipped: [] });
    expect(app.files[PATH]).toBe(TODAY);
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
  });

  test.each([
    ['today`s own', TODAY],
    [
      'one that copies the folder itself',
      'COPY package.json bun.lock ./\nCOPY patches ./patches\n',
    ],
    [
      'one that only quotes the line',
      `# was: ${TODAY.split('\n')
        .find((line) => line.startsWith('RUN find'))
        ?.replace(KEPT, '')}\nCOPY package.json ./\n`,
    ],
    ['one whose find keeps other names', "RUN find . ! -type d ! -name '*.json' -delete\n"],
  ])('%s is left as it is', async (_name, held) => {
    const app = memoryCodemodApp({ [PATH]: held });
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
    expect(app.files[PATH]).toBe(held);
  });

  test('no Dockerfile is nothing', async () => {
    expect(await codemod.run(memoryCodemodApp({}))).toEqual({ changed: [], skipped: [] });
  });
});
