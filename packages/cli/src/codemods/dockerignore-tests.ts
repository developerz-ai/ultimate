// 33.2.0: an image's build context leaves the tests out, as `x new` has written it since 30.0.0. An
// older app copies every `*.test.ts` into the image and reruns Babel and Sass on an edit to one.
// Appended, since an ignore file's last match wins; a file with any test line of its own is left.

import type { Codemod } from './codemod';

const DOCKERIGNORE = 'docker/Dockerfile.dockerignore';

export const IGNORED_TESTS = `# Tests run in CI, never in a container, and an edit to one would rerun every line below COPY . .
**/*.test.ts
**/*.test.tsx
`;

export const codemod: Codemod = {
  id: 'dockerignore-tests',
  since: '33.2.0',
  summary: `${DOCKERIGNORE} leaves *.test.ts and *.test.tsx out of the image, as x new writes it`,
  async run(app) {
    const text = await app.read(DOCKERIGNORE);
    const decided = text
      ?.split('\n')
      .some((line) => !line.trimStart().startsWith('#') && /\.test\.|\*test\*/.test(line));
    if (text === undefined || decided === true) return { changed: [], skipped: [] };
    const base = text === '' || text.endsWith('\n') ? text : `${text}\n`;
    await app.write(DOCKERIGNORE, `${base}${IGNORED_TESTS}`);
    return { changed: [DOCKERIGNORE], skipped: [] };
  },
};
