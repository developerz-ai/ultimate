// What the runtime says of a module it would not link: an import that resolves to nothing, a source
// that does not parse. Both were `X_CLI_UNEXPECTED`, once per module reaching them, with `x doctor
// --json` as the fix, and doctor answered "shippable": the cycle closed on itself.
// Leaf module: `output.ts` reads it for a throw outside the scan, and the scan for one inside it.

// why: a synchronous probe and read of an installed package's manifest; Bun ships no path helpers.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { isJsonObject, stringField } from '@ultimat3/core';
import { nearestModule } from './app-load-nearest-file';
import type { Finding } from './output';
import { hasPathSegment, isPathUnder } from './path-segments';
import { posixRelative } from './posix-path';
import { quoteArg } from './shell-quote';

export const IMPORT_UNRESOLVED = 'X_APP_IMPORT_UNRESOLVED';

/** npm's own shape, so `@/lib/x` (a path alias) and `node:nope` are not offered to `bun add`. */
const PACKAGE_NAME = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*/;

/** `@scope/pkg/sub` → `@scope/pkg`, or `undefined` for what no install can resolve. */
export const installablePackage = (specifier: string): string | undefined => {
  const name = PACKAGE_NAME.exec(specifier)?.[0];
  if (name === undefined) return undefined;
  const rest = specifier.slice(name.length);
  return rest === '' || rest.startsWith('/') ? name : undefined;
};

/** Is `pkg` in a `node_modules` the referrer resolves through, as the resolver walks: up to `/`. */
const isInstalled = (pkg: string, referrer: string): boolean => {
  for (let dir = dirname(referrer); ; dir = dirname(dir)) {
    if (existsSync(join(dir, 'node_modules', pkg, 'package.json'))) return true;
    if (dirname(dir) === dir) return false;
  }
};

/**
 * Whose module it is. `installed`: under a `node_modules`, so an install is what writes it. `linked`:
 * neither the app's nor installed — a checkout a link reaches, which its owner edits and installs.
 */
type Place = 'app' | 'installed' | 'linked';

function placeOf(root: string, path: string): Place {
  const base = realPath(resolve(root));
  const real = realPath(path);
  // Relative to the app, so one that itself sits under some `node_modules` is still an app.
  if (hasPathSegment(posixRelative(base, real), 'node_modules')) return 'installed';
  return isPathUnder(base, real) ? 'app' : 'linked';
}

/**
 * `path` with its links followed, as Bun reports a referrer — or itself when they cannot be: this
 * runs while a failure is being reported, over a tree an install may be rewriting.
 */
export function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** The package a module belongs to. `manifest` is absent when there is none that can be read. */
interface Owner {
  readonly dir: string;
  readonly manifest?: Readonly<Record<string, unknown>>;
}

/** The nearest named manifest above `file`, and never one above the package's own directory. */
function ownerOf(file: string): Owner {
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    const manifest = readManifest(join(dir, 'package.json'));
    if (manifest === 'unreadable') return { dir };
    if (manifest !== 'absent' && typeof manifest['name'] === 'string') return { dir, manifest };
    const above = dirname(dir);
    if (above === dir || basename(above) === 'node_modules') return { dir };
  }
}

/**
 * Best effort by design: the caller is reporting a failed import, and a manifest an install is
 * replacing — gone, half-written, a directory — must not become the failure that is reported.
 */
function readManifest(path: string): Readonly<Record<string, unknown>> | 'absent' | 'unreadable' {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return isJsonObject(parsed) ? parsed : 'unreadable';
  } catch (error) {
    return stringField(error, 'code') === 'ENOENT' ? 'absent' : 'unreadable';
  }
}

/** An import that resolved to nothing, as the runtime reported it. */
export interface UnresolvedImport {
  readonly specifier: string;
  /** Absolute, when the runtime named it. */
  readonly referrer?: string;
  /** `referrer` is a package's module, installed or linked: not a file of the app's. */
  readonly outside: boolean;
  /** The package nobody installed; absent for a path, and for a subpath of an installed one. */
  readonly pkg?: string;
  /** What is missing, as a clause: `left-pad, which is not installed`. */
  readonly missing: string;
  readonly fix: string;
}

/** The line that shows the import to edit, in the file that holds it, and what it likely meant. */
const editFix = (specifier: string, where: string, referrer?: string): string => {
  const meant = referrer === undefined ? undefined : nearestModule(specifier, referrer);
  const to = meant === undefined ? '' : ` to ${quoteArg(meant)}, the nearest file there is`;
  return `grep -nF -- ${quoteArg(specifier)} ${quoteArg(where)}   # the import no file resolves: edit it${to}`;
};

const declares = (owner: Owner, pkg: string): boolean => {
  const declared = owner.manifest?.['dependencies'];
  return isJsonObject(declared) && Object.hasOwn(declared, pkg);
};

/**
 * The directory whose install wrote `file`, when the app's own line does not reach it: the one above
 * the outermost `node_modules` on the way there. `undefined` is the app's install, in the app or in
 * the workspace root above it. A directory INSIDE the app is named whichever it is: a checkout
 * standing alone there has its own lockfile, and from a workspace `bun` finds the root's.
 */
function foreignInstall(root: string, file: string): string | undefined {
  const base = realPath(resolve(root));
  const parts = posixRelative(base, realPath(file)).split('/');
  const dir = resolve(base, parts.slice(0, parts.indexOf('node_modules')).join('/'));
  return dir === base || isPathUnder(dir, base) ? undefined : dir;
}

/** Inside an installed package: nobody has a line to edit, and an install is what writes it. */
function installedFix(
  root: string,
  referrer: string,
  named: string | undefined,
  pkg: string | undefined,
): string {
  const owner = ownerOf(referrer);
  const foreign = foreignInstall(root, referrer);
  const cwd = foreign === undefined ? '' : ` --cwd ${quoteArg(foreign)}`;
  if (pkg === undefined || owner.manifest === undefined) {
    const why = `bun why ${String(named)}${foreign === undefined ? '' : ' there'}`;
    return `bun install --force${cwd}   # the installed copy lacks what it imports: reinstall it${named === undefined ? '' : `; still so: ${why}, then align the two versions`}`;
  }
  if (!declares(owner, pkg)) return `bun add ${quoteArg(pkg)}${cwd}`;
  // A dependency the importing package DECLARES is missing from the install, not from the app's
  // manifest: `bun add` would copy it into the app and leave the pruned install as it was.
  return foreign === undefined
    ? `bun install --frozen-lockfile   # ${pkg} is a declared dependency of an installed package: restore it, and prune no declared dependency from an image`
    : `bun install${cwd}   # ${pkg} is a declared dependency of a package installed there: restore it`;
}

/**
 * Inside a linked checkout: no install of the app's writes it, and nothing installed in the app
 * resolves from it — a module resolves from its real path.
 */
function linkedFix(
  specifier: string,
  where: string,
  referrer: string,
  pkg: string | undefined,
): string {
  const owner = ownerOf(realPath(referrer));
  // No manifest to install from: what is left is the import itself.
  if (pkg === undefined || owner.manifest === undefined) return editFix(specifier, where, referrer);
  return declares(owner, pkg)
    ? `bun install --cwd ${quoteArg(owner.dir)}`
    : `bun add ${quoteArg(pkg)} --cwd ${quoteArg(owner.dir)}`;
}

/**
 * Bun's `ResolveMessage`, read through `stringField`: a caught value this process did not build. The
 * `specifier` and `referrer` are the failing import's own, however many modules were importing the
 * file that holds it.
 */
export function unresolvedImport(error: unknown, root: string): UnresolvedImport | undefined {
  if (stringField(error, 'code') !== 'ERR_MODULE_NOT_FOUND') return undefined;
  const specifier = stringField(error, 'specifier');
  if (specifier === undefined) return undefined;
  const referrer = stringField(error, 'referrer');
  const place = referrer === undefined ? 'app' : placeOf(root, referrer);
  const where = referrer === undefined ? 'an app module' : posixRelative(root, referrer);
  const named = installablePackage(specifier);
  // Installed, and missing only the subpath: `bun add` would exit 0 and change nothing.
  const installed = named !== undefined && referrer !== undefined && isInstalled(named, referrer);
  const pkg = installed ? undefined : named;
  const ownFix =
    pkg === undefined ? editFix(specifier, where, referrer) : `bun add ${quoteArg(pkg)}`;
  const fixAt = (from: string): string =>
    place === 'linked'
      ? linkedFix(specifier, where, from, pkg)
      : place === 'installed'
        ? installedFix(root, from, named, pkg)
        : ownFix;
  return {
    specifier,
    ...(referrer === undefined ? {} : { referrer }),
    outside: place !== 'app',
    ...(pkg === undefined ? {} : { pkg }),
    missing: installed
      ? `"${specifier}", and ${String(named)} is installed with no such subpath`
      : pkg === undefined
        ? `"${specifier}", which resolves to no file`
        : `${pkg}, which is not installed`,
    fix: referrer === undefined ? ownFix : fixAt(referrer),
  };
}

/** The finding as the failing import alone tells it: at the module that holds it. */
export function unresolvedImportFinding(error: unknown, root: string): Finding | undefined {
  const found = unresolvedImport(error, root);
  if (found === undefined) return undefined;
  const at = found.referrer === undefined ? undefined : posixRelative(root, found.referrer);
  // A package the app itself imports is one `bun add`, so its cause names no importer: the render
  // layer collapses findings by cause, and every importer of it is one repair.
  const appsOwnPackage = !found.outside && found.pkg !== undefined;
  return {
    code: IMPORT_UNRESOLVED,
    cause: `${appsOwnPackage ? 'an app module' : (at ?? 'an app module')} imports ${found.missing}`,
    fix: found.fix,
    ...(at === undefined ? {} : { at }),
    meta: { specifier: found.specifier },
  };
}

const MODULE_LOAD_FAILED = 'X_APP_MODULE_LOAD_FAILED';

/** A place in a source file, 1-based as an editor counts it. */
export interface SourcePlace {
  /** App-root-relative, POSIX. */
  readonly file: string;
  readonly line: number;
  readonly column: number;
}

/** Characters of a source line shown around the fault: a minified module is one line of 60 kB. */
const FRAME_WIDTH = 100;

/** The faulty line and a caret under its column, as `Finding.frame` carries them. */
export function codeFrame(text: string, place: SourcePlace): readonly string[] {
  const at = Math.max(0, Math.min(place.column - 1, text.length));
  const from = text.length <= FRAME_WIDTH ? 0 : Math.max(0, at - FRAME_WIDTH / 2);
  // A tab is one column to the parser and up to eight to the terminal: one space keeps the caret
  // under the character it names.
  const shown = text
    .slice(from, from + FRAME_WIDTH)
    .replaceAll('\t', ' ')
    .trimEnd();
  const gutter = `> ${String(place.line)} | `;
  return [`${gutter}${shown}`, `${' '.repeat(gutter.length - 2)}| ${' '.repeat(at - from)}^`];
}

/** `stringField` for a value that is no string: total, on a value this process did not build. */
const fieldOf = (value: unknown, key: string): unknown => {
  try {
    return typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
  } catch {
    return undefined;
  }
};

/** Where a compiler stopped, as an error carries it in `meta.place`: `file` absolute. */
export interface CompileFault extends SourcePlace {
  readonly text: string;
}

/**
 * What `@ultimat3/render`'s `.tsx` loader writes ahead of a module's first line, on that same line
 * so that no line number moves: its pragmas and the factory's import. A column counts it, and the
 * author's file does not hold it.
 */
const JSX_PRELUDE =
  /^\/\*\* @jsxRuntime classic \*\/.*?\bfrom "(?:ultimate:render-jsx|@ultimat3\/render)";/;

/**
 * `place` as a fault, or nothing: a line of 0 is Bun's for an error a plugin threw, which says where
 * nothing is. `given` is the file whose TEXT the compiler was handed — it names that `input.tsx`,
 * which no disk holds and no reader can be sent to.
 */
function faultIn(place: unknown, textKey: string, given?: string): CompileFault | undefined {
  const named = stringField(place, 'file');
  const file = named !== undefined && isAbsolute(named) ? named : given;
  const line = fieldOf(place, 'line');
  const column = fieldOf(place, 'column');
  const text = stringField(place, textKey);
  if (file === undefined || text === undefined) return undefined;
  if (typeof line !== 'number' || typeof column !== 'number' || line < 1) return undefined;
  const ahead = line === 1 ? (JSX_PRELUDE.exec(text)?.[0].length ?? 0) : 0;
  return { file, line, column: Math.max(1, column - ahead), text: text.slice(ahead) };
}

/** Bun packs one entry per fault into an `AggregateError`, and rejects with a lone one bare. */
export const compilerErrors = (error: unknown): readonly unknown[] => {
  const several = fieldOf(error, 'errors');
  return Array.isArray(several) ? several : [error];
};

/**
 * Where a failed compile stopped, whichever compiler it was: a build message's own position, or the
 * `meta.place` of a coded error (a stylesheet's, `@ultimat3/render`). The first that has one.
 */
export function compileFault(error: unknown, given?: string): CompileFault | undefined {
  for (const one of compilerErrors(error)) {
    const fault =
      faultIn(fieldOf(one, 'position'), 'lineText', given) ??
      faultIn(fieldOf(fieldOf(one, 'meta'), 'place'), 'text');
    if (fault !== undefined) return fault;
  }
  return undefined;
}

/** The absolute file a build message is about, its line known or not. */
export const compileFile = (error: unknown): string | undefined =>
  stringField(fieldOf(error, 'position'), 'file');

/** What a finding prints of `error`'s place; nothing for an error that carries none. */
export function faultPlace(error: unknown, root: string): Pick<Finding, 'at' | 'frame'> {
  const fault = compileFault(error);
  if (fault === undefined) return {};
  const at = placed({ ...fault, file: posixRelative(root, fault.file) });
  return { at, frame: codeFrame(fault.text, fault) };
}

interface ParseFault extends CompileFault {
  readonly message: string;
}

/** One `BuildMessage`: the fault, where it is, and the text of its line. */
function parseFault(error: unknown, root: string): ParseFault | undefined {
  if (stringField(error, 'name') !== 'BuildMessage') return undefined;
  const fault = faultIn(fieldOf(error, 'position'), 'lineText');
  if (fault === undefined) return undefined;
  const message = stringField(error, 'message') ?? 'the parser stopped here';
  return { ...fault, file: posixRelative(root, fault.file), message };
}

/** `apps/web/site/page.tsx:5:13`: what an editor opens and a terminal links. */
export const placed = (place: SourcePlace): string =>
  `${place.file}:${String(place.line)}:${String(place.column)}`;

/**
 * A module the parser refused: Bun rejects the import with one `BuildMessage`, or an
 * `AggregateError` of them, and neither has a stack. The position is the only place the file, the
 * line and the column exist, and `renderThrowable` reads none of it.
 */
export function syntaxErrorFinding(error: unknown, root: string): Finding | undefined {
  const faults = compilerErrors(error).flatMap((one) => parseFault(one, root) ?? []);
  const [first, ...rest] = faults;
  if (first === undefined) return undefined;
  const others = rest.map((one) => `; and at ${placed(one)}: ${one.message}`).join('');
  return {
    code: MODULE_LOAD_FAILED,
    cause: `${placed(first)} does not parse: ${first.message}${others}`,
    fix: `edit ${quoteArg(first.file)}:${String(first.line)} — the parser stopped at column ${String(first.column)}; then: bun build --no-bundle ${quoteArg(first.file)} > /dev/null`,
    at: placed(first),
    frame: codeFrame(first.text, first),
  };
}
