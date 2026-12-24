// major 32: a per-domain kit at `apps/<app>/app/<domain>/testing/` is in a role's boot scan and
// brings `@ultimat3/testing` into it (`X_BOUNDARY_DEV_IMPORT`). Each moves to
// `apps/<app>/testing/<domain>/`, outside the scan; a kit that cannot move whole stays, reported.

// Every specifier naming one, anywhere in the repository, follows: relative ones recomputed, alias
// ones its importer's tsconfig resolves made relative, the kit's own too. A load it cannot
// follow (computed, an unresolved alias, a `.module(…)` not Bun's mock), a config path, or a kit that
// finds its files from its own directory (`import.meta.dir`): it stays.

import { TESTING_KIT as KIT, testingKitHome } from '../testing-kit-home';
import { resolveAlias } from './alias-resolve';
import type { Codemod, CodemodApp, CodemodSkip } from './codemod';
import {
  type AstNode,
  applyEdits,
  child,
  identifier,
  memberName,
  parseSource,
  type TextEdit,
  walk,
} from './filtered-write-chain-ast';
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
/** Where a path can name a kit with no source file spelling `testing`: an alias, a script, a preload. */
const CONFIGS = '**/{tsconfig*.json,jsconfig*.json,package.json,bunfig.toml}';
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
  /** Each load no codemod can follow: a computed path, or a `.module(…)` not provably Bun's mock. */
  readonly unfollowed: readonly { readonly node: AstNode; readonly why: string }[];
  /** A kit's own use of the directory it stands in: moved, it would look for its files elsewhere. */
  readonly anchor?: AstNode;
}

/** What `import.meta` answers whatever directory the module stands in. */
const PLACELESS = new Set(['env', 'hot', 'main', 'resolve']);

/**
 * Where a source reads its own location: `import.meta.dir`, `.path`, a bare `import.meta`,
 * `__dirname`. Never `new URL('./x', import.meta.url)`, a module specifier `specifiersOf` follows.
 */
function anchorOf(ast: AstNode): AstNode | undefined {
  const above = new Map<AstNode, AstNode | undefined>();
  let found: AstNode | undefined;
  walk(ast, ({ node, parent, key }) => {
    above.set(node, parent);
    if (found !== undefined) return;
    const name = identifier(node);
    if ((name === '__dirname' || name === '__filename') && key !== 'property') found = node;
    if (node.type !== 'MetaProperty' || identifier(child(node, 'meta')) !== 'import') return;
    const asked = key === 'object' ? memberName(parent) : undefined;
    if (asked !== undefined && PLACELESS.has(asked)) return;
    const user = parent === undefined ? undefined : above.get(parent);
    const url = user?.type === 'NewExpression' && identifier(child(user, 'callee')) === 'URL';
    if (asked !== 'url' || !url) found = parent;
  });
  return found;
}

const dropExt = (path: string): string => path.replace(/\.[cm]?[jt]sx?$/, '');

/**
 * The kits an unresolved bare specifier may name: every kit of the domain its `app/<domain>/testing`
 * names, and every kit its path ends with (`testing/board.fixture` through a `baseUrl` unread here).
 */
const unresolvedKits = (value: string, kits: ReadonlyMap<string, string>): readonly string[] => {
  if (isRelative(value)) return [];
  const domain = KIT_TAIL.exec(value)?.[2];
  const stem = `/${dropExt(value)}`;
  return [...kits.keys()].filter((kit) => {
    const bare = dropExt(kit);
    if (bare.endsWith(stem) || bare.endsWith(`${stem}/index`)) return true;
    return domain !== undefined && KIT.exec(kit)?.[2] === domain;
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
      files.push({ path, source, named: undefined, unfollowed: [] });
      continue;
    }
    const named: Named[] = [];
    const specifiers = await specifiersOf(ast);
    for (const spec of specifiers.named) {
      let resolved: Resolved | undefined;
      if (isRelative(spec.value)) resolved = await resolveRelative(app, path, spec.value);
      // An alias is resolved as the importing file's own tsconfig resolves it, or not at all.
      else resolved = await resolveAlias(app, path, spec.value);
      named.push({ spec, resolved });
    }
    const unfollowed = [
      ...specifiers.computed.map((node) => ({ node, why: 'loads a path it computes' })),
      ...specifiers.uncertain.map((node) => ({
        node,
        why: "hands a path to a .module(…) no 'bun:test' import binds",
      })),
    ];
    const anchor = kits.has(path) ? anchorOf(ast) : undefined;
    files.push({ path, source, named, unfollowed, ...(anchor === undefined ? {} : { anchor }) });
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
        blocked.set(kit, `${config} names a path in its directory`);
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
      if (isRelative(spec.value) || resolved !== undefined) continue;
      // A bare specifier no tsconfig here resolves (a workspace package, a config outside the
      // app) lands somewhere unknown, so no kit it may name moves.
      for (const kit of unresolvedKits(spec.value, kits)) {
        blocked.set(kit, `'${spec.value}' in ${file.path} resolves through no tsconfig here`);
      }
    }
    if (file.anchor !== undefined) {
      const line = lineOf(file.source, file.anchor.start);
      blocked.set(file.path, `line ${line} finds files from the directory it stands in`);
    }
    // Every scanned file is a kit or names `testing`: a load it cannot follow may be a kit.
    const [load] = file.unfollowed;
    if (load === undefined) continue;
    const at = `${file.path}:${lineOf(file.source, load.node.start)}`;
    for (const kit of kits.keys()) blocked.set(kit, `${at} ${load.why}, which may be it`);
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
        await app.write(to, next, file.path);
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
