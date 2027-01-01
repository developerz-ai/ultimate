// 33.6.0: the image names its server in CMD. Behind an ENTRYPOINT a platform's release command
// arrived as arguments the server reads none of, so `env ROLE=migrate bun apps/web/server.ts` served
// ROLE=web and migrated nothing. Compose and the chart set ROLE and give no command: unchanged.

import type { Codemod } from './codemod';

const DOCKERFILE = 'docker/Dockerfile';
/** The instruction `x new` wrote until 33.6.0, the whole of its line. */
const SHIPPED = /^ENTRYPOINT (\["bun", "apps\/web\/server\.ts"\])$/m;
/**
 * The image `x new` builds on: its own entrypoint runs the command it is given. Another base may have
 * one that does something else with it, and a CMD already there would be a second one: left alone.
 */
const BUN_BASE = /^FROM (?:docker\.io\/)?oven\/bun[:@]/m;
const HAS_COMMAND = /^CMD\b/m;

export const codemod: Codemod = {
  id: 'docker-command',
  since: '33.6.0',
  summary: `${DOCKERFILE} starts the server with CMD, so a host's release command replaces it and migrates`,
  async run(app) {
    const held = await app.read(DOCKERFILE);
    if (held === undefined || !BUN_BASE.test(held) || HAS_COMMAND.test(held)) {
      return { changed: [], skipped: [] };
    }
    const text = held.replace(SHIPPED, 'CMD $1');
    if (text === held) return { changed: [], skipped: [] };
    await app.write(DOCKERFILE, text);
    return { changed: [DOCKERFILE], skipped: [] };
  },
};
