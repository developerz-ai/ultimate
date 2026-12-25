// A module of the app's that parsed and still did not load: it threw at module scope, or a module it
// reaches imports a name nobody exports. The finding names the line of the app's own code that did
// it. Loaded only when a load has already failed (`app-load.ts`), so no boot evaluates it.

// why: Bun ships no path API; the root is compared as an absolute path.
import { resolve } from 'node:path';
import { failureStack, renderThrowable } from '@ultimat3/core';
import { missingExports } from './app-load-missing-export';
import type { SourcePlace } from './app-load-unresolved';
import { codeFrame, placed } from './app-load-unresolved';
import { commentSafe } from './comment-safe';
import type { Finding } from './output';
import { findingFrom, isUltimateErrorShape } from './output';
import { hasPathSegment, isPathUnder } from './path-segments';
import { posixRelative } from './posix-path';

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

/**
 * A coded error's own cause and fix, at the app line that made the refused call. `can('post:wirte')`
 * and `$view(['gone'])` were told at `apps/web/api/index.ts`, the first module that reaches them,
 * and a fix saying "in the file this finding names" named the wrong one. `undefined` where it has no
 * such line: the caller tells it as it is, at the module whose import failed.
 */
function codedPlace(error: unknown, root: string): Finding | undefined {
  const finding = findingFrom(error, root);
  const place = finding.at === undefined ? firstAppFrame(error, root) : undefined;
  return place === undefined ? undefined : { ...finding, at: placed(place) };
}

/**
 * One scan's reading of what `importing file` threw, told at the app line that threw it; `undefined`
 * when nothing in the throw says more than its message does.
 */
export function moduleScopeFindings(
  root: string,
): (error: unknown, file: string) => Promise<Finding | undefined> {
  const missingExport = missingExports(root);
  return async (error, file) => {
    if (isUltimateErrorShape(error)) return codedPlace(error, root);
    const missing = await missingExport(error, file);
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
  };
}
