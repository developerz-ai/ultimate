// major 32: a per-domain kit at `apps/<app>/app/<domain>/testing/` is in a role's boot scan and
// brings `@ultimat3/testing` into it (`X_BOUNDARY_DEV_IMPORT`). Each moves to
// `apps/<app>/testing/<domain>/`, outside the scan; a kit that cannot move whole stays, reported.

// Every specifier naming one, anywhere in the repository, follows: relative ones recomputed, alias
// ones (`@app/web/app/…`) made relative, the kit's own too. A computed load or a config mapping a
// path into one is nothing it can follow, so that kit stays.

// why: Bun exposes no posix extname; app paths are posix whatever the host.
import { posix } from 'node:path';
import { TESTING_KIT as KIT, testingKitHome } from '../testing-kit-home';
import type { Codemod, CodemodApp, CodemodSkip } from './codemod';
import { type AstNode, applyEdits, parseSource, type TextEdit } from './filtered-write-chain-ast';
import {
  isRelative,
  quoted,
  type Resolved,
  resolveRelative,
  respell,
  type Specifier,
  specifiersOf,
} from './module-specifiers';

/** An alias or base-url specifier into a kit: `@demo/web/app/board/testing/board.fixture`. */
const KIT_TAIL = /^(.*?)app\/([^/]+)\/testing\/(.+)$/s;
/** Every source in the repository — a root `test/setup.ts` imports a kit as well as an app's. */
const SOURCES = '**/*.{ts,tsx,mts,cts,mjs,cjs,js,jsx}';
/** Where a path alias can point into a kit without a source file spelling `testing`. */
const CONFIGS = '**/{tsconfig*,jsconfig*,package}.json';
/** A dependency, or a dot directory (`.git`, `.x` build output): never the app's own source. */
const outside = (path: string): boolean => /(?:^|\/)(?:node_modules|\.[^/]*)\//.test(path);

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
  /** Each loader handed a module it computes, by its source text. */
  readonly computed: readonly AstNode[];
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
    if (outside(path)) continue;
    const source = await app.read(path);
    // Only a kit, or a file whose text says `testing`, can name one.
    if (source === undefined || (!kits.has(path) && !source.includes('testing'))) continue;
    const ast = await parseSource(source, path);
    if (ast === undefined) {
      files.push({ path, source, named: undefined, computed: [] });
      continue;
    }
    const named: Named[] = [];
    const specifiers = specifiersOf(ast);
    for (const spec of specifiers.named) {
      const relative = isRelative(spec.value);
      named.push({
        spec,
        resolved: relative ? await resolveRelative(app, path, spec.value) : undefined,
      });
    }
    files.push({ path, source, named, computed: specifiers.computed });
  }
  return files;
}

const lineOf = (source: string, index: number): number => source.slice(0, index).split('\n').length;

/** Why each kit cannot move, by kit path: what an author must settle before moving it by hand. */
async function blockers(app: CodemodApp, kits: ReadonlyMap<string, string>, files: Scanned[]) {
  const blocked = new Map<string, string>();
  for (const [kit, to] of kits) {
    if (await app.exists(to)) blocked.set(kit, `${to} already exists`);
  }
  for (const config of await app.glob(CONFIGS)) {
    const text = outside(config) ? undefined : await app.read(config);
    for (const kit of kits.keys()) {
      const [, , domain] = KIT.exec(kit) ?? [];
      if (text?.includes(`app/${domain}/testing`)) {
        blocked.set(kit, `${config} maps a module path into its directory`);
      }
    }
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
      // An alias tail two apps' kits share names one of them; which, only the config knows.
      const mates = tailKits(spec.value, kits);
      if (mates.length < 2) continue;
      for (const kit of mates)
        blocked.set(kit, `'${spec.value}' in ${file.path} names a kit in two apps`);
    }
    for (const load of file.computed) {
      if (!file.source.slice(load.start, load.end).includes('testing')) continue;
      const at = `${file.path}:${lineOf(file.source, load.start)}`;
      for (const kit of kits.keys())
        blocked.set(kit, `${at} loads a path it computes, which may be it`);
    }
  }
  return blocked;
}

/** How an alias spelled the kit's file: with its extension, none, or `.js` for its `.ts`. */
function aliasSpelling(value: string, target: string): Resolved['spelling'] {
  const ext = posix.extname(value);
  if (ext === posix.extname(target)) return 'exact';
  return ext === '.js' || ext === '.jsx' ? 'swapped' : 'added';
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
    } else {
      // An alias resolves through a config the move cannot check: name the kit relatively.
      const [kit, ...more] = tailKits(spec.value, moves);
      const target = kit === undefined ? undefined : moves.get(kit);
      if (target !== undefined && more.length === 0) {
        value = respell(at, target, spec.value, aliasSpelling(spec.value, target));
      }
    }
    if (value === undefined || value === spec.value) continue;
    const quote = file.source[spec.start] ?? "'";
    edits.push({ start: spec.start, end: spec.end, text: quoted(value, quote) });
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
      const home = testingKitHome(path);
      if (home !== undefined) kits.set(path, home);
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
