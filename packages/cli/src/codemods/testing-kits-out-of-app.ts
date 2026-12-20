// major 32: a per-domain kit at `apps/<app>/app/<domain>/testing/` is in a role's boot scan and
// brings `@ultimat3/testing` into it (`X_BOUNDARY_DEV_IMPORT`). Each moves to
// `apps/<app>/testing/<domain>/`, outside the scan; a kit that cannot move whole stays, reported.

// Every specifier naming one follows: relative ones recomputed, alias ones (`@app/web/app/…`)
// re-tailed, the kit's own relative imports too.

import type { Codemod, CodemodApp, CodemodSkip } from './codemod';
import { applyEdits, parseSource, type TextEdit } from './filtered-write-chain-ast';
import {
  isRelative,
  type Resolved,
  resolveRelative,
  respell,
  type Specifier,
  specifiersOf,
} from './module-specifiers';

const KIT = /^(apps\/[^/]+\/)app\/([^/]+)\/testing\/(.+\.tsx?)$/;
/** An alias or base-url specifier into a kit: `@demo/web/app/board/testing/board.fixture`. */
const KIT_TAIL = /^(.*?)app\/([^/]+)\/testing\/(.+)$/;
const SOURCES = '{apps,packages}/**/*.{ts,tsx,mts,mjs,js,jsx}';

interface Named {
  readonly spec: Specifier;
  /** A relative specifier's file; undefined when it is not relative or names no file. */
  readonly resolved: Resolved | undefined;
}

interface Scanned {
  readonly path: string;
  readonly source: string;
  /** Undefined when Babel refused the file. */
  readonly named: readonly Named[] | undefined;
}

const dropExt = (path: string): string => path.replace(/\.[cm]?[jt]sx?$/, '');

/** The kits an alias specifier's tail names: same domain, same file with or without extension. */
const tailKits = (value: string, kits: ReadonlyMap<string, string>): readonly string[] => {
  const tail = KIT_TAIL.exec(value);
  if (tail === null || isRelative(value)) return [];
  const [, , domain, rest] = tail;
  return [...kits.keys()].filter((kit) => {
    const [, , kitDomain, kitRest] = KIT.exec(kit) ?? [];
    return kitDomain === domain && dropExt(kitRest ?? '') === dropExt(rest ?? '');
  });
};

async function scan(app: CodemodApp, kits: ReadonlyMap<string, string>): Promise<Scanned[]> {
  const files: Scanned[] = [];
  for (const path of await app.glob(SOURCES)) {
    if (path.includes('/node_modules/')) continue;
    const source = await app.read(path);
    // Only a kit, or a file whose text says `testing`, can name one.
    if (source === undefined || (!kits.has(path) && !source.includes('testing'))) continue;
    const ast = await parseSource(source, path);
    if (ast === undefined) {
      files.push({ path, source, named: undefined });
      continue;
    }
    const named: Named[] = [];
    for (const spec of specifiersOf(ast)) {
      const relative = isRelative(spec.value);
      named.push({
        spec,
        resolved: relative ? await resolveRelative(app, path, spec.value) : undefined,
      });
    }
    files.push({ path, source, named });
  }
  return files;
}

/** Why each kit cannot move, by kit path: what an author must settle before moving it by hand. */
async function blockers(app: CodemodApp, kits: ReadonlyMap<string, string>, files: Scanned[]) {
  const blocked = new Map<string, string>();
  for (const [kit, to] of kits) {
    if (await app.exists(to)) blocked.set(kit, `${to} already exists`);
  }
  for (const file of files) {
    if (file.named === undefined) {
      for (const kit of kits.keys()) {
        const stem = dropExt(kit.slice(kit.lastIndexOf('/') + 1));
        if (kit === file.path || file.source.includes(stem)) {
          blocked.set(kit, `${file.path} would not parse, and may name it`);
        }
      }
      continue;
    }
    for (const { spec, resolved } of file.named) {
      if (kits.has(file.path) && isRelative(spec.value) && resolved === undefined) {
        blocked.set(file.path, `its import '${spec.value}' names no file to repoint`);
      }
    }
  }
  // An alias tail shared by kits in two apps is rewritten once for all: all move, or none.
  for (let grew = true; grew; ) {
    grew = false;
    for (const file of files) {
      for (const { spec } of file.named ?? []) {
        const mates = tailKits(spec.value, kits);
        if (!mates.some((kit) => blocked.has(kit))) continue;
        for (const kit of mates.filter((one) => !blocked.has(one))) {
          blocked.set(kit, `'${spec.value}' in ${file.path} also names a kit that stays`);
          grew = true;
        }
      }
    }
  }
  return blocked;
}

/** The edits one file needs once `moves` land. */
function repoint(file: Scanned, moves: ReadonlyMap<string, string>): readonly TextEdit[] {
  const edits: TextEdit[] = [];
  const at = moves.get(file.path) ?? file.path;
  for (const { spec, resolved } of file.named ?? []) {
    let value: string | undefined;
    if (resolved !== undefined) {
      const target = moves.get(resolved.path) ?? resolved.path;
      if (at !== file.path || target !== resolved.path) {
        value = respell(at, target, spec.value, resolved.spelling);
      }
    } else if (tailKits(spec.value, moves).length > 0) {
      value = spec.value.replace(KIT_TAIL, '$1testing/$2/$3');
    }
    if (value === undefined || value === spec.value) continue;
    const quote = file.source[spec.start] ?? "'";
    edits.push({ start: spec.start, end: spec.end, text: `${quote}${value}${quote}` });
  }
  return edits;
}

export const codemod: Codemod = {
  id: 'testing-kits-out-of-app',
  since: '32.0.0',
  shippedIn: '33.1.0',
  summary:
    'per-domain kits move from apps/<app>/app/<domain>/testing/ to apps/<app>/testing/<domain>/, every importer following',
  async run(app) {
    const kits = new Map<string, string>();
    for (const path of await app.glob('apps/*/app/*/testing/**/*.{ts,tsx}')) {
      const [, workspace, domain, rest] = KIT.exec(path) ?? [];
      if (workspace !== undefined) kits.set(path, `${workspace}testing/${domain}/${rest}`);
    }
    if (kits.size === 0) return { changed: [], skipped: [] };
    const files = await scan(app, kits);
    const blocked = await blockers(app, kits, files);
    const moves = new Map([...kits].filter(([kit]) => !blocked.has(kit)));
    const changed: string[] = [];
    for (const file of files) {
      const edits = repoint(file, moves);
      const to = moves.get(file.path);
      if (edits.length === 0 && to === undefined) continue;
      const next = applyEdits(file.source, edits);
      if (to === undefined) {
        await app.write(file.path, next);
        changed.push(file.path);
      } else {
        await app.write(to, next);
        await app.remove(file.path);
        changed.push(file.path, to);
      }
    }
    const skipped: CodemodSkip[] = [...blocked].map(([path, why]) => ({
      path,
      reason: `not moved to ${kits.get(path)}: ${why}. Settle that, then move it outside apps/*/app/ and repoint every importer by hand`,
    }));
    return { changed, skipped };
  },
};
