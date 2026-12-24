/**
 * A `load` that threw, told at the app line that threw it: the newest stack frame in the app's own
 * source, past every package and past the framework. The frames above it are the library that
 * noticed and the ones below are the framework that asked. Loaded once a `load` has failed.
 */

import { failureStack, renderThrowable } from '@ultimat3/core';
import { RouteLoadFailedError } from './errors';

/** A place in the app's source, 1-based, the path relative to the working directory. */
export interface AppFrame {
  readonly file: string;
  readonly line: number;
  readonly column: number;
}

const POSITION = /:(\d+):(\d+)$/;

/**
 * The directory every framework package sits in, `…/node_modules/@ultimat3/` installed and
 * `packages/` in the framework's own checkout. Read off this module's URL and not its path: a
 * bundler writes `import.meta.dir` into its output, and this module is in the package's barrel.
 */
const frameworkRoot = (): string => {
  try {
    return Bun.fileURLToPath(new URL('../../', import.meta.url)).replaceAll('\\', '/');
  } catch {
    return '/';
  }
};

const workingDirectory = (): string => {
  try {
    return `${process.cwd().replaceAll('\\', '/').replace(/\/$/, '')}/`;
  } catch {
    return '';
  }
};

/**
 * `at load (/app/a.ts:5:1)` and `at async /app/(group)/a.ts:5:1` → the location. A name is what
 * stands before ` (` on a line that ends with `)`: a route group's own parentheses are neither.
 */
function locationOf(line: string): string | undefined {
  const text = line.trim();
  if (!text.startsWith('at ')) return undefined;
  const named = text.endsWith(')') ? text.indexOf(' (') : -1;
  const location = named === -1 ? text.slice(3).replace(/^async /, '') : text.slice(named + 2, -1);
  return location.replace(/^file:\/\//, '').replaceAll('\\', '/');
}

/** The frames of `error`'s stack without its header, or `''` when it carries none. */
export function framesOf(error: unknown): string {
  const lines = (failureStack(error) ?? '').split('\n');
  const first = lines.findIndex((line) => locationOf(line) !== undefined);
  return first === -1 ? '' : lines.slice(first).join('\n').trimEnd();
}

/** The app line that threw `error`; `undefined` when no frame of its stack is the app's. */
export function firstAppFrame(error: unknown): AppFrame | undefined {
  const framework = frameworkRoot();
  const cwd = workingDirectory();
  for (const line of framesOf(error).split('\n')) {
    const location = locationOf(line);
    const position = location === undefined ? null : POSITION.exec(location);
    // A runtime's own frame (`native:1:11`) has a position and no directory.
    if (location === undefined || position === null || !location.includes('/')) continue;
    const path = location.slice(0, position.index);
    if (path.startsWith(framework) || path.includes('/node_modules/')) continue;
    return {
      file: cwd !== '' && path.startsWith(cwd) ? path.slice(cwd.length) : path,
      line: Number(position[1]),
      column: Number(position[2]),
    };
  }
  return undefined;
}

/**
 * `X_ROUTE_LOAD_FAILED` for what `load` threw, told at the app line that threw it. The stack is the
 * ORIGINAL one: this frame's own names only the framework, in the overlay and in the log alike, and
 * the author was left with a URL and a message to search their source for.
 */
export function loadFailed(path: string, cause: unknown): RouteLoadFailedError {
  // `renderThrowable`, not `.message`/`String()`: `load` is app code and may throw a value
  // whose `message` getter or `toString` throws in turn — this frame is the last thing between
  // that and a page with no error at all.
  const detail = renderThrowable(cause);
  const at = firstAppFrame(cause);
  const failed =
    at === undefined
      ? new RouteLoadFailedError(
          `load() threw while rendering ${path}: ${detail}`,
          `fix the load function for ${path}, or return a fallback so the page can render`,
        )
      : new RouteLoadFailedError(
          `load() threw while rendering ${path}, at ${at.file}:${at.line}:${at.column}: ${detail}`,
          `edit ${at.file}:${at.line} — handle the failure there, or have the load for ${path} return a fallback so the page can render`,
        );
  const frames = framesOf(cause);
  if (frames !== '') failed.stack = `${failed.name}: ${failed.message}\n${frames}`;
  return failed;
}
