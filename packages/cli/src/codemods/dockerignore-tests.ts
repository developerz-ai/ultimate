// 33.2.0: an image's build context leaves the tests out, as `x new` has written it since 30.0.0. An
// older app copies every `*.test.ts` into the image and reruns Babel and Sass on an edit to one.
// Only a glob the file lacks is added. The last matching line of an ignore file decides, so it goes
// ahead of a line keeping a test in the image, and whatever still puts one back is said, not moved.

import { trimTrailingSlashes } from '@ultimat3/core';
import type { Codemod, CodemodSkip } from './codemod';

const DOCKERIGNORE = 'docker/Dockerfile.dockerignore';

const NOTE =
  '# Tests run in CI, never in a container, and an edit to one would rerun every line below COPY . .';
const GLOBS = ['**/*.test.ts', '**/*.test.tsx'] as const;

export const IGNORED_TESTS = `${[NOTE, ...GLOBS].join('\n')}\n`;

/** Where a test file sits in an app that may hold none yet: the root, a page, a package. */
const PLACES = ['', 'apps/web/app/', 'packages/db/src/'] as const;

/** The line keeping one test file in the image, or several by name. A folder let back in is no such line. */
const keepsTests = (line: string): boolean => /^!.*(?:\.test\b|\*test\*)/.test(line);

/** As Docker reads the file: the last line matching `path`, or a folder above it. */
function decidedBy(lines: readonly string[], path: string): string | undefined {
  return lines.findLast((line) => {
    const pattern = trimTrailingSlashes(line.replace(/^!\s*/, '').replace(/^(?:\.?\/)+/, ''));
    return new Bun.Glob(pattern).match(path) || new Bun.Glob(`${pattern}/**`).match(path);
  });
}

/** The line that puts `path` in the image, `''` when none names it; `undefined` when it is left out. */
function shippedBy(lines: readonly string[], path: string): string | undefined {
  const line = decidedBy(lines, path);
  return line === undefined ? '' : line.startsWith('!') ? line : undefined;
}

const rulesOf = (text: string): readonly string[] =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));

export const codemod: Codemod = {
  id: 'dockerignore-tests',
  since: '33.2.0',
  summary: `${DOCKERIGNORE} leaves *.test.ts and *.test.tsx out of the image, as x new writes it`,
  async run(app) {
    const held = await app.read(DOCKERIGNORE);
    if (held === undefined) return { changed: [], skipped: [] };
    const tests = await app.glob('**/*.test.{ts,tsx}');
    const own = rulesOf(held);
    const general = own.filter((line) => !keepsTests(line));
    const missing = GLOBS.filter(
      (glob) =>
        !own.includes(glob) &&
        PLACES.some((place) => shippedBy(general, glob.replace('**/*', `${place}x`)) !== undefined),
    );
    let text = held;
    if (missing.length > 0) {
      const lines = (held === '' || held.endsWith('\n') ? held : `${held}\n`).split('\n');
      const first = lines.findIndex((line) => keepsTests(line.trim()));
      lines.splice(first === -1 ? lines.length - 1 : first, 0, NOTE, ...missing);
      text = lines.join('\n');
      await app.write(DOCKERIGNORE, text);
    }
    const rules = rulesOf(text);
    const kept = tests.flatMap((path) => shippedBy(rules, path) ?? []);
    const skipped: CodemodSkip[] =
      kept.length === 0
        ? []
        : [
            {
              path: DOCKERIGNORE,
              reason: `${String(kept.length)} test ${kept.length === 1 ? 'file stays' : 'files stay'} in the image, let back in by the app's own ${[...new Set(kept)].join(', ')}, which comes after ${GLOBS.join(' and ')}: left as it is; move the two below it to leave every test out`,
            },
          ];
    return { changed: missing.length === 0 ? [] : [DOCKERIGNORE], skipped };
  },
};
