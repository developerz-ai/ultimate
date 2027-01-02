// TS2883: a workspace exports a value whose type comes from a package it does not list, so its
// declaration has no name to write. The compiler says where it met the type; what ends it is one
// `bun add` in that workspace, and here is that command.

// why: Bun ships no synchronous file read, and the finding is built in one synchronous pass.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path'; // why: Bun exposes no path primitive.
import { isJsonObject } from '@ultimat3/core';
import { isPathUnder } from './path-segments';
import { posixRelative } from './posix-path';
import { quoteArg } from './shell-quote';
import type { TypeError as CompilerError } from './typecheck-errors';

const UNLISTED = '2883';
const RERUN = 'then: x verify --only typecheck';
const NAMED = /cannot be named without a reference to '[^']*' from '([^']+)'/;
/** The package a module path is in: what follows its last `node_modules/`. */
const PACKAGE = /^.*\bnode_modules\/((?:@[^/]+\/)?[^/]+)/;
/** The version in the name of its folder in Bun's store: `.bun/@ultimat3+schema@33.5.1+hash/`. */
const STORED = /\.bun\/[^/]+@(\d[^/+]*)[^/]*\/node_modules\/(?:@[^/]+\/)?[^/]+/;
const FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];

interface Unlisted {
  /** The workspace the error is in, from the app's root; `''` for the root itself. */
  readonly workspace: string;
  readonly name: string;
  /** The version the compiler read it at, where the path says so. */
  readonly version: string | undefined;
}

const manifestAt = (dir: string): Record<string, unknown> | undefined => {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    return isJsonObject(parsed) ? parsed : undefined;
  } catch {
    // No manifest to add to, or one `bun install` refuses by its line: the error stays an edit.
    return undefined;
  }
};

const rangeIn = (dir: string, name: string): string | undefined => {
  const manifest = manifestAt(dir);
  for (const field of FIELDS) {
    const block = manifest?.[field];
    const range = isJsonObject(block) ? block[name] : undefined;
    if (typeof range === 'string') return range;
  }
  return undefined;
};

/** The directory of the nearest manifest at or above `file`, inside `root`. */
function workspaceOf(root: string, file: string): string | undefined {
  for (let dir = dirname(join(root, file)); dir === root || isPathUnder(root, dir); ) {
    if (existsSync(join(dir, 'package.json'))) return posixRelative(root, dir);
    dir = dirname(dir);
  }
  return undefined;
}

function unlistedIn(root: string, error: CompilerError): Unlisted | undefined {
  const from = error.code === UNLISTED ? NAMED.exec(error.said)?.[1] : undefined;
  const name = from === undefined ? undefined : PACKAGE.exec(from)?.[1];
  if (from === undefined || name === undefined || error.file === undefined) return undefined;
  const workspace = workspaceOf(root, error.file);
  if (workspace === undefined) return undefined;
  return { workspace, name, version: STORED.exec(from)?.[1] };
}

/**
 * The command that ends `first` and every other TS2883 of its workspace, or `undefined` when it is
 * none. At the range the app's root pins, else the version that is installed: the registry's latest
 * would be a second copy, whose types are not the ones the compiler met.
 */
export function unlistedPackageFix(
  root: string,
  first: CompilerError,
  errors: readonly CompilerError[],
): string | undefined {
  const one = unlistedIn(root, first);
  if (one === undefined) return undefined;
  const at = one.workspace === '' ? '' : ` --cwd ${quoteArg(one.workspace)}`;
  const same = errors.flatMap((error) => {
    const other = unlistedIn(root, error);
    return other?.workspace === one.workspace ? [other] : [];
  });
  const missing = new Map(
    same
      .filter(({ name }) => rangeIn(join(root, one.workspace), name) === undefined)
      .map(({ name, version }) => [name, rangeIn(root, name) ?? version]),
  );
  const where = one.workspace === '' ? 'package.json' : `${one.workspace}/package.json`;
  // Listed, and still not reached from there: the install is behind the manifest.
  if (!missing.has(one.name))
    return `bun install   # ${where} lists ${one.name}, which is not installed there; ${RERUN}`;
  const specs = [...missing].map(([name, range]) =>
    quoteArg(range === undefined ? name : `${name}@${range}`),
  );
  return `bun add ${specs.join(' ')}${at}   # ${where} lists no ${[...missing.keys()].join(', ')}, and a type it exports comes from there; ${RERUN}`;
}
