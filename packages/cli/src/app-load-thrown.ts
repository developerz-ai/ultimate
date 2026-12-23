// A module of the app's that parsed and still did not load: it threw at module scope, or a module it
// reaches imports a name nobody exports. The finding names the line of the app's own code that did
// it. Loaded only when a load has already failed (`app-load.ts`), so no boot evaluates it.

// why: Bun ships no path API; the root is compared as an absolute path.
import { resolve } from 'node:path';
import { failureStack, renderThrowable, stringField } from '@ultimat3/core';
import type { SourcePlace } from './app-load-unresolved';
import { codeFrame, placed } from './app-load-unresolved';
import { commentSafe } from './comment-safe';
import type { Finding } from './output';
import { isUltimateErrorShape } from './output';
import { hasPathSegment, isPathUnder } from './path-segments';
import { posixRelative } from './posix-path';
import { quoteArg } from './shell-quote';

const POSITION = /:(\d+):(\d+)$/;

/** `at fn (/a/b.ts:5:1)` or `at /a/(group)/b.ts:5:1` → its location; `undefined` for any other line. */
function locationOf(line: string): string | undefined {
  const text = line.trim();
  if (!text.startsWith('at ')) return undefined;
  const named = text.endsWith(')') ? text.indexOf(' (') : -1;
  return named === -1 ? text.slice(3).replace(/^async /, '') : text.slice(named + 2, -1);
}

/** The newest frame in the app's own source: under `root`, and in no `node_modules`. */
function firstAppFrame(error: unknown, root: string): SourcePlace | undefined {
  const base = resolve(root);
  for (const line of (failureStack(error) ?? '').split('\n')) {
    const location = locationOf(line);
    const position = location === undefined ? null : POSITION.exec(location);
    if (location === undefined || position === null) continue;
    const path = location.slice(0, position.index).replace(/^file:\/\//, '');
    if (!isPathUnder(base, path)) continue;
    const file = posixRelative(base, path);
    if (hasPathSegment(file, 'node_modules')) continue;
    return { file, line: Number(position[1]), column: Number(position[2]) };
  }
  return undefined;
}

/** The text of `place`'s line as the file reads now; a file that went away has none to show. */
async function lineAt(root: string, place: SourcePlace): Promise<string | undefined> {
  const text = await Bun.file(resolve(root, place.file))
    .text()
    .catch(() => undefined);
  return text?.split(/\r?\n/)[place.line - 1];
}

/** Bun's own sentence: `Export named 'gone' not found in module '/app/shared/leaf.ts'.` */
const MISSING_EXPORT = /^Export named '([^']+)' not found in module '(.+)'\.$/;

/**
 * The runtime names the module that lacks the export and never the one importing it, so the fix is
 * the command that prints it: the whole word, over the app's own sources.
 */
function missingExportFinding(error: unknown, file: string, root: string): Finding | undefined {
  const [, name, module] = MISSING_EXPORT.exec(stringField(error, 'message') ?? '') ?? [];
  if (name === undefined || module === undefined) return undefined;
  const from = posixRelative(resolve(root), module);
  return {
    code: 'X_APP_MODULE_LOAD_FAILED',
    cause: `${file} does not load: ${from} exports no "${name}", and a module it reaches imports that name`,
    fix: `grep -rnwF --include='*.ts' --include='*.tsx' --exclude-dir=node_modules -e ${quoteArg(name)} .   # the import to edit: ${commentSafe(from)} exports no such name`,
    at: file,
  };
}

/**
 * What `importing file` threw, told at the app line that threw it; `undefined` when nothing in the
 * throw says more than its message does, and for a coded error, which already carries its own fix.
 */
export async function moduleScopeFinding(
  error: unknown,
  file: string,
  root: string,
): Promise<Finding | undefined> {
  if (isUltimateErrorShape(error)) return undefined;
  const missing = missingExportFinding(error, file, root);
  if (missing !== undefined) return missing;
  const place = firstAppFrame(error, root);
  if (place === undefined) return undefined;
  const text = await lineAt(root, place);
  return {
    code: 'X_APP_MODULE_LOAD_FAILED',
    cause: `${placed(place)} threw while it was imported: ${renderThrowable(error)}`,
    fix: `edit ${commentSafe(place.file)}:${String(place.line)} — module scope runs on import: move the read into the function that uses it, or guard the value; then: x manifest --json`,
    at: placed(place),
    ...(text === undefined ? {} : { frame: codeFrame(text, place) }),
  };
}
