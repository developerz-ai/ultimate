// major 32: a per-domain test kit under app/<domain>/testing/ is loaded by a role, which pulls the
// test harness into a boot image. Move each kit to testing/<domain>/ and repoint every importer, but
// only where the destination is free and every importer can be rewritten: a conflict leaves the
// source and ALL its importers exactly as they were, reported for the author.

import type { Codemod, CodemodApp, CodemodResult } from './codemod';
import { mergeResults } from './engine-edits';

const KIT = /^(?:.+\/)?app\/([^/]+)\/testing\/(.+\.tsx?)$/;
const SPECIFIER = /(['"])([^'"\n]+)\1/g;
interface Kit {
  readonly from: string;
  readonly to: string;
  readonly domain: string;
  readonly rest: string;
}

interface Pending {
  readonly importers: readonly string[];
  readonly rewrites: ReadonlyMap<string, string>;
  readonly blocked: boolean;
}

/** A specifier names the kit when it ends at the kit's app-relative path, with no extra segments. */
function namesKit(spec: string, kit: Kit): boolean {
  const clean = spec.replace(/^\//, '').replace(/\.[jt]sx?$/, '');
  const suffix = `app/${kit.domain}/testing/${kit.rest.replace(/\.[jt]sx?$/, '')}`;
  return clean === suffix || clean.endsWith(`/${suffix}`);
}

/** Repoint only quoted specifiers naming this kit; no other string in the file is touched. */
function repoint(source: string, kit: Kit): string {
  const to = `testing/${kit.domain}/${kit.rest.replace(/\.[jt]sx?$/, '')}`;
  return source.replace(SPECIFIER, (match: string, quote: string, spec: string) => {
    if (!namesKit(spec, kit)) return match;
    return `${quote}${to}${quote}`;
  });
}

async function plan(app: CodemodApp, kit: Kit): Promise<Pending> {
  if (await app.exists(kit.to)) return { importers: [], rewrites: new Map(), blocked: true };
  const importers: string[] = [];
  const rewrites = new Map<string, string>();
  for (const path of await app.glob('**/*.{ts,tsx,js,jsx,mts,mjs}')) {
    if (path === kit.from || path.includes('/node_modules/')) continue;
    const source = await app.read(path);
    if (source === undefined || !source.includes(`app/${kit.domain}/testing/`)) continue;
    const next = repoint(source, kit);
    if (next === source) continue;
    if ((await app.exists(next)) && next !== path) {
      return { importers: [], rewrites: new Map(), blocked: true };
    }
    importers.push(path);
    rewrites.set(path, next);
  }
  return { importers, rewrites, blocked: false };
}

/** One kit, all-or-nothing: nothing is written until the destination and every importer check out. */
async function migrate(app: CodemodApp, kit: Kit): Promise<CodemodResult> {
  const text = await app.read(kit.from);
  if (text === undefined) return { changed: [], skipped: [] };
  const pending: Pending = await plan(app, kit);
  if (pending.blocked) {
    return {
      changed: [],
      skipped: [
        {
          path: kit.from,
          reason: `the destination ${kit.to} or an importer's destination is occupied, so ${kit.from} and all its importers were left untouched; move the kit by hand and repoint every importer`,
        },
      ],
    };
  }
  await app.write(kit.to, text);
  await app.remove(kit.from);
  for (const [path, next] of pending.rewrites) await app.write(path, next);
  return { changed: [kit.from, kit.to, ...pending.importers], skipped: [] };
}

export const codemod: Codemod = {
  id: 'testing-kits-out-of-app',
  since: '32.0.0',
  summary:
    'per-domain test kits move from app/<domain>/testing/ to testing/<domain>/ with importers',
  async run(app) {
    const kits: Kit[] = [];
    for (const path of await app.glob('**/testing/*.{ts,tsx}')) {
      const match = KIT.exec(path);
      if (match === null) continue;
      const [, domain, rest] = match;
      if (domain === undefined || rest === undefined) continue;
      kits.push({ from: path, to: `testing/${domain}/${rest}`, domain, rest });
    }
    return mergeResults(await Promise.all(kits.map((kit) => migrate(app, kit))));
  },
};
