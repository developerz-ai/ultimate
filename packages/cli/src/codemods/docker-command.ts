// 33.6.0: the image names its server in CMD. Behind an ENTRYPOINT a platform's release command
// arrived as arguments the server reads none of, so `env ROLE=migrate bun apps/web/server.ts` served
// ROLE=web and migrated nothing. Compose and the chart set ROLE and give no command: unchanged.

import type { Codemod } from './codemod';

const DOCKERFILE = 'docker/Dockerfile';
/** The instruction `x new` wrote until 33.6.0, the whole of its line. */
const SHIPPED = /^ENTRYPOINT (\["bun", "apps\/web\/server\.ts"\])$/m;
/** Docker reads an instruction behind spaces too. */
const FROM = /^\s*FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?\s*$/i;
const STARTS = /^[ \t]*(?:CMD|ENTRYPOINT)\b/gim;
const BUN_IMAGE = /^(?:docker\.io\/)?oven\/bun(?:[:@]|$)/;

/**
 * The image the last stage stands on, through the stages it is built `FROM`. That one decides what a
 * CMD means: Bun's entrypoint runs the command it is given, and another image's may do anything.
 */
function finalBase(dockerfile: string): string | undefined {
  const stages = new Map<string, string>();
  let base: string | undefined;
  for (const line of dockerfile.split('\n')) {
    if (!/^\s*FROM\b/i.test(line)) continue;
    // One this does not read whole, as where a `\` carries it on, leaves the last stage unknown.
    const [, image, name] = FROM.exec(line) ?? [];
    if (image === undefined) return undefined;
    base = stages.get(image.toLowerCase()) ?? image;
    if (name !== undefined) stages.set(name.toLowerCase(), base);
  }
  return base;
}

export const codemod: Codemod = {
  id: 'docker-command',
  since: '33.6.0',
  summary: `${DOCKERFILE} starts the server with CMD, so a host's release command replaces it and migrates`,
  async run(app) {
    const held = await app.read(DOCKERFILE);
    const text = held?.replace(SHIPPED, 'CMD $1');
    if (held === undefined || text === undefined || text === held) {
      return { changed: [], skipped: [] };
    }
    // One start instruction, in the last stage: a second one, in any stage, is the app's own design.
    const alone =
      held.match(STARTS)?.length === 1 && !/^[ \t]*FROM\b/im.test(held.split(SHIPPED).at(-1) ?? '');
    if (!alone || !BUN_IMAGE.test(finalBase(held) ?? '')) return { changed: [], skipped: [] };
    await app.write(DOCKERFILE, text);
    return { changed: [DOCKERFILE], skipped: [] };
  },
};
