// major 32: Solid 2. An app's `solid-js` 1.x pins move to the 2.x `x new` writes, each in its own
// shape, `@solidjs/web` (Solid 2's DOM renderer, its own package) joins beside each one, and a
// tsconfig compiling JSX against `solid-js` compiles it against `@solidjs/web`. A range the app
// wrote itself is reported whole; the app's own `.tsx` still takes Solid's 2.0 migration by hand.

import { isJsonObject } from '@ultimat3/core';
import { SOLID_VERSION } from '../templates/scaffold-repo';
import type { Codemod, CodemodApp, CodemodResult } from './codemod';
import { mergeResults } from './engine-edits';

const NOTHING: CodemodResult = { changed: [], skipped: [] };
const MANIFESTS = ['package.json', 'apps/*/package.json', 'packages/*/package.json'];
const TSCONFIGS = ['tsconfig.json', 'apps/*/tsconfig.json', 'packages/*/tsconfig.json'];
const DEPENDENCIES = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
];
const PIN = /^([~^]?)(\d+)\.\d+\.\d+$/;
const JSX_SOURCE = /("jsxImportSource"\s*:\s*)"solid-js"/g;

/** The pin `range` becomes, `null` when it is at 2 already, `undefined` when only the app knows. */
function raised(range: string): string | null | undefined {
  const pin = PIN.exec(range);
  if (pin === null) return undefined;
  const [, operator = '', major = ''] = pin;
  if (major === '1') return `${operator}${SOLID_VERSION}`;
  return Number(major) >= 2 ? null : undefined;
}

async function pinManifest(app: CodemodApp, path: string): Promise<CodemodResult> {
  const source = await app.read(path);
  if (source === undefined || !source.includes('solid-js')) return NOTHING;
  let manifest: unknown;
  try {
    manifest = JSON.parse(source);
  } catch {
    manifest = undefined;
  }
  if (!isJsonObject(manifest)) {
    return {
      changed: [],
      skipped: [
        {
          path,
          reason: 'package.json is not a readable JSON object; update Solid dependencies by hand',
        },
      ],
    };
  }
  const foreign: string[] = [];
  const next = { ...manifest };
  let changed = false;
  for (const field of DEPENDENCIES) {
    const dependencies = manifest[field];
    if (!isJsonObject(dependencies) || !Object.hasOwn(dependencies, 'solid-js')) continue;
    const range = dependencies['solid-js'];
    const to = typeof range === 'string' ? raised(range) : undefined;
    if (to === undefined) {
      foreign.push(typeof range === 'string' ? range : JSON.stringify(range));
      continue;
    }
    if (to === null) continue;
    const updated: [string, unknown][] = [];
    for (const [name, value] of Object.entries(dependencies)) {
      if (name === 'solid-js' && !Object.hasOwn(dependencies, '@solidjs/web')) {
        updated.push(['@solidjs/web', to]);
      }
      updated.push([name, name === 'solid-js' ? to : value]);
    }
    next[field] = Object.fromEntries(updated);
    changed = true;
  }
  if (foreign.length > 0) {
    const ranges = foreign.map((range) => `solid-js ${range}`).join(', ');
    const reason = `${ranges} is the app's own range, so the file is left as it is; Solid 2 needs solid-js and @solidjs/web ${SOLID_VERSION}`;
    return { changed: [], skipped: [{ path, reason }] };
  }
  if (!changed) return NOTHING;
  const indent = /\n([ \t]+)"/.exec(source)?.[1];
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  let updated = JSON.stringify(next, null, indent);
  if (newline === '\r\n') updated = updated.replaceAll('\n', newline);
  await app.write(path, updated + (source.endsWith('\n') ? newline : ''));
  return { changed: [path], skipped: [] };
}

async function retargetJsx(app: CodemodApp, path: string): Promise<CodemodResult> {
  const source = await app.read(path);
  if (source === undefined) return NOTHING;
  const next = source.replace(JSX_SOURCE, '$1"@solidjs/web"');
  if (next === source) return NOTHING;
  await app.write(path, next);
  return { changed: [path], skipped: [] };
}

const globAll = async (app: CodemodApp, patterns: readonly string[]): Promise<string[]> => {
  const found = await Promise.all(patterns.map((pattern) => app.glob(pattern)));
  return [...new Set(found.flat())].sort();
};

export const codemod: Codemod = {
  id: 'solid-2-pins',
  since: '32.0.0',
  summary: `solid-js 1.x pins to ${SOLID_VERSION} with @solidjs/web beside them, and jsxImportSource @solidjs/web`,
  async run(app) {
    const results: CodemodResult[] = [];
    for (const path of await globAll(app, MANIFESTS)) results.push(await pinManifest(app, path));
    for (const path of await globAll(app, TSCONFIGS)) results.push(await retargetJsx(app, path));
    return mergeResults(results);
  },
};
