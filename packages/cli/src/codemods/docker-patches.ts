// 33.5.0: the image's install keeps `*.patch`. `bun patch` writes the file and names it in
// package.json, and the stage that reduces the build context to what the install reads deleted it, so
// `bun install --frozen-lockfile` failed in the image and nowhere else.

import type { Codemod } from './codemod';

const DOCKERFILE = 'docker/Dockerfile';
/** The line `x new` wrote until 33.5.0. An app that wrote its own has its own answer: left alone. */
const BEFORE = "! -name bunfig.toml ! -name '*.tgz' -delete";
const AFTER = "! -name bunfig.toml ! -name '*.tgz' ! -name '*.patch' -delete";

export const codemod: Codemod = {
  id: 'docker-patches',
  since: '33.5.0',
  summary: `${DOCKERFILE} keeps *.patch for its install, so a dependency patched with bun patch builds`,
  async run(app) {
    const held = await app.read(DOCKERFILE);
    if (held === undefined || !held.includes(BEFORE)) return { changed: [], skipped: [] };
    await app.write(DOCKERFILE, held.replaceAll(BEFORE, AFTER));
    return { changed: [DOCKERFILE], skipped: [] };
  },
};
