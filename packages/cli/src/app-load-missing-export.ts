// An import of a name its module does not export. The runtime names the module that lacks it and
// never the file that asked, so the app's own sources are read for the import, and the framework's
// barrels for the package that does export the name. Loaded only when a load has already failed.

// why: Bun ships no path API; an import resolves from the directory of the file that wrote it.
import { dirname, join, resolve } from 'node:path';
import { stringField, stripComments } from '@ultimat3/core';
import { FRAMEWORK_PACKAGES } from './app-load-framework-package';
import { realPath } from './app-load-unresolved';
import { commentSafe } from './comment-safe';
import type { Finding } from './output';
import { posixRelative } from './posix-path';
import { quoteArg } from './shell-quote';

/**
 * Bun's own two sentences: `Export named 'gone' not found in module '/app/shared/leaf.ts'.` of an
 * import, and of a name passed on (`export … from`) `export 'gone' not found in './leaf'`, which
 * gives the specifier and says nothing of who wrote it.
 */
const MISSING_EXPORT = /^Export named '([^']+)' not found in module '(.+)'\.$/;
const MISSING_REEXPORT = /^export '([^']+)' not found in '(.+)'$/;

/** `import { a, b as c } from 'x'`, and the `export … from` that asks the same of a module. */
const NAMED_FROM =
  /\b(?:import|export)\s+(?:[\w$]+\s*,\s*)?\{([^{}]*)\}\s*from\s*(?:'([^'\n]+)'|"([^"\n]+)")/g;
const STAR_FROM = /\bexport\s*\*\s*from\s*(?:'([^'\n]+)'|"([^"\n]+)")/g;

/** `…/node_modules/@ultimat3/core/src/index.ts` → `@ultimat3/core`, under any linker. */
const PACKAGE = /^.*\/node_modules\/((?:@[^/]+\/)?[^/]+)\//;

interface Importer {
  /** Absolute, and as the finding names it: from the app root. */
  readonly path: string;
  readonly file: string;
  /** The line the import opens on. */
  readonly line: number;
  readonly specifier: string;
  /** The module the specifier is. */
  readonly module: string;
}

const resolved = (specifier: string, from: string): string | undefined => {
  try {
    return realPath(Bun.resolveSync(specifier, dirname(from)));
  } catch {
    return undefined;
  }
};

const asks = (names: string, name: string): boolean =>
  names.split(',').some((one) => one.trim().split(/\s+as\s+/)[0] === name);

/** `module`'s text with its comments blanked; `''` for one that cannot be read. */
const sourceOf = async (module: string): Promise<string> =>
  stripComments(
    await Bun.file(module)
      .text()
      .catch(() => ''),
  );

/** Whether `module` exports a value `name`, its own or through an `export *`. A type is none. */
async function exportsValue(
  module: string,
  name: string,
  seen = new Set<string>(),
): Promise<boolean> {
  if (seen.has(module)) return false;
  seen.add(module);
  const text = await sourceOf(module);
  try {
    const loader = module.endsWith('x') ? 'tsx' : 'ts';
    if (new Bun.Transpiler({ loader }).scan(text).exports.includes(name)) return true;
  } catch {
    return false;
  }
  for (const [, single, double] of text.matchAll(STAR_FROM)) {
    const next = resolved(single ?? double ?? '', module);
    if (next !== undefined && (await exportsValue(next, name, seen))) return true;
  }
  return false;
}

/** Every import of `name` in the app's sources that `wanted` keeps. */
async function importersOf(
  name: string,
  root: string,
  wanted: (one: Importer) => boolean | Promise<boolean>,
): Promise<readonly Importer[]> {
  const found: Importer[] = [];
  const sources = new Bun.Glob('{apps,packages}/**/*.{ts,tsx}');
  for await (const file of sources.scan({ cwd: root, onlyFiles: true })) {
    if (file.includes('node_modules/') || /\.test\.tsx?$/.test(file)) continue;
    const path = join(root, file);
    const text = await sourceOf(path);
    if (!text.includes(name)) continue;
    for (const { 0: whole, 1: names = '', 2: single, 3: double, index } of text.matchAll(
      NAMED_FROM,
    )) {
      const specifier = single ?? double ?? '';
      const module = asks(names, name) ? resolved(specifier, path) : undefined;
      if (module === undefined) continue;
      const line = text.slice(0, index + whole.indexOf('{')).split('\n').length;
      const one = { path, file: posixRelative(root, path), line, specifier, module };
      if (await wanted(one)) found.push(one);
    }
  }
  return found.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
}

const at = ({ file, line }: Importer): string => `${file}:${String(line)}`;

/** The framework packages the file at `from` can import `name` from. */
async function exportersOf(name: string, from: string): Promise<readonly string[]> {
  const found: string[] = [];
  for (const pkg of FRAMEWORK_PACKAGES) {
    const barrel = resolved(pkg, from);
    if (barrel !== undefined && (await exportsValue(barrel, name))) found.push(pkg);
  }
  return found.sort();
}

/** Whether `module` exports `name` as a type: `export type { A }`, `export { type A }`, `export interface A`. */
const exportsType = async (module: string, name: string): Promise<boolean> =>
  new RegExp(
    `\\bexport\\b(?:\\s+declare)?\\s*(?:(?:interface|type)\\s+(?:\\{[^}]*)?|\\{[^}]*\\btype\\s+)\\b${name.replaceAll('$', '\\$')}\\b`,
  ).test(await sourceOf(module));

/** What to do about `one`, from the line it is on. */
async function repairOf(name: string, one: Importer, type: boolean): Promise<string> {
  const edit = `edit ${commentSafe(one.file)}:${String(one.line)}`;
  const then = 'then: x manifest --json';
  const specifier = commentSafe(one.specifier);
  if (type) {
    return `${edit} — write it as \`type ${name}\`: in ${specifier} it is a type, and none is left when the module runs; ${then}`;
  }
  if (!specifier.startsWith('@ultimat3/')) {
    const there = PACKAGE.test(one.module) ? '' : ', or export it there';
    return `${edit} — ${specifier} exports no "${name}": correct the name${there}; ${then}`;
  }
  const elsewhere = await exportersOf(name, one.path);
  return elsewhere.length > 0
    ? `${edit} — import ${name} from '${elsewhere.join("' or '")}'; ${then}`
    : `x docs ${quoteArg(name)}   # no @ultimat3 package exports it: the topics name what does; then ${edit}`;
}

/** What one message says, told for the app module whose import failed with it. */
type Explained = (file: string) => Finding;

async function explain(
  root: string,
  word: string,
  where: { readonly module?: string | undefined; readonly specifier?: string | undefined },
): Promise<Explained> {
  const { module, specifier } = where;
  const base = resolve(root);
  // By the module, or by the specifier: another file may write the same one of a module that is right.
  const importers = await importersOf(word, base, async (one) =>
    module === undefined
      ? one.specifier === specifier && !(await exportsValue(one.module, word))
      : one.module === realPath(module),
  );
  const [first] = importers;
  const asked = module ?? first?.module;
  const from =
    asked === undefined
      ? (specifier ?? '')
      : (PACKAGE.exec(asked)?.[1] ?? posixRelative(realPath(base), realPath(asked)));
  // An importer in no source of the app's: a package asked another one. The word is all there is.
  if (first === undefined) {
    return (file) => ({
      code: 'X_APP_MODULE_LOAD_FAILED',
      cause: `${file} does not load: ${from} exports no "${word}", and a module it reaches imports that name`,
      fix: `grep -rnwF --include='*.ts' --include='*.tsx' --exclude-dir=node_modules -e ${quoteArg(word)} .   # the import to edit: ${commentSafe(from)} exports no such name`,
      at: file,
    });
  }
  const type = await exportsType(first.module, word);
  const finding: Finding = {
    code: 'X_APP_MODULE_LOAD_FAILED',
    cause: `${importers.map(at).join(', ')} import${importers.length === 1 ? 's' : ''} "${word}" from ${from}, which exports ${type ? 'a type of that name and no value' : 'no such name'}`,
    fix: await repairOf(word, first, type),
    at: at(first),
  };
  return () => finding;
}

/**
 * One scan's explanations; `undefined` for a throw that is not one. A module the whole app reaches
 * fails every module that reaches it, with one message: the app's sources are read once for it.
 */
export function missingExports(
  root: string,
): (error: unknown, file: string) => Promise<Finding | undefined> {
  const explained = new Map<string, Promise<Explained>>();
  return async (error, file) => {
    const message = stringField(error, 'message') ?? '';
    const [, name, module] = MISSING_EXPORT.exec(message) ?? [];
    const [, passed, specifier] = MISSING_REEXPORT.exec(message) ?? [];
    const word = name ?? passed;
    if (word === undefined) return undefined;
    const told = explained.get(message) ?? explain(root, word, { module, specifier });
    explained.set(message, told);
    return (await told)(file);
  };
}
