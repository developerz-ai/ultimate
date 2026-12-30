// 33.5.0: the image's install keeps `*.patch`. `bun patch` writes the file and names it in
// package.json, and the stage that reduces the build context to what the install reads deleted it, so
// `bun install --frozen-lockfile` failed in the image and nowhere else.

import type { Codemod } from './codemod';

const DOCKERFILE = 'docker/Dockerfile';
/**
 * The instruction `x new` wrote until 33.5.0, from the start of its line: quoted in a comment it runs
 * nothing. An app that wrote its own has its own answer: left alone.
 */
const SHIPPED =
  /^(RUN find \. ! -type d ! -name package\.json ! -name bunfig\.toml ! -name '\*\.tgz') -delete/gm;

export const codemod: Codemod = {
  id: 'docker-patches',
  since: '33.5.0',
  summary: `${DOCKERFILE} keeps *.patch for its install, so a dependency patched with bun patch builds`,
  async run(app) {
    const held = await app.read(DOCKERFILE);
    const text = held?.replace(SHIPPED, "$1 ! -name '*.patch' -delete");
    if (text === undefined || text === held) return { changed: [], skipped: [] };
    await app.write(DOCKERFILE, text);
    return { changed: [DOCKERFILE], skipped: [] };
  },
};
