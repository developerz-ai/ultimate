// 33.6.0: the image names its server in CMD. Behind an ENTRYPOINT a platform's release command
// arrived as arguments the server reads none of, so `env ROLE=migrate bun apps/web/server.ts` served
// ROLE=web and migrated nothing. Compose and the chart set ROLE and give no command: unchanged.

import type { Codemod, CodemodApp } from './codemod';
import { unifiedDiff } from './engine-diff';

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

/** The app's tests that hold its Dockerfile to the older line, spelled in a text or in a pattern. */
async function pinnedBy(app: CodemodApp, line: string): Promise<readonly string[]> {
  const pins: string[] = [];
  for (const path of await app.glob('**/*.test.{ts,tsx}')) {
    if (path.split('/').includes('node_modules')) continue;
    if ((await app.read(path))?.replaceAll('\\', '').includes(line) === true) pins.push(path);
  }
  return pins;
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
    const pins = await pinnedBy(app, SHIPPED.exec(held)?.[0] ?? '');
    if (pins.length > 0) {
      const reason = `left on ENTRYPOINT: ${pins.join(', ')} expects that line, and would fail. A host that gives the image a release command needs the change: apply the diff, and expect CMD there`;
      const diff = unifiedDiff(DOCKERFILE, held, text);
      return { changed: [], skipped: [{ path: DOCKERFILE, reason, diff }] };
    }
    await app.write(DOCKERFILE, text);
    return { changed: [DOCKERFILE], skipped: [] };
  },
};
