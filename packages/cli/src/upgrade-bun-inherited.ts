// Single responsibility: which Bun pin files outside the app root a hop names, and how. An app in a
// subfolder of a larger repository owns only the files under its root (#1812): an ancestor's file
// or the repository's workflows may build it, so a stale pin there is listed by hand; a sibling
// stack's file is another app's, so it is neither edited nor named.

// why: Bun has no realpath primitive; a symlink's target decides whose pin it is.
import { realpath } from 'node:fs/promises';
import { posixRelative } from './posix-path';
import type { BunManual } from './upgrade-bun-floor';
import { editBunSites } from './upgrade-bun-floor';

/** A path as the app reads it (`posixRelative(root, …)`) that leaves the app root. */
export const isOutsideApp = (shown: string): boolean => shown === '..' || shown.startsWith('../');

/**
 * A tracked symlink whose target is outside the checkout: listed by its path alone, with no line and
 * no text, because the target was never read — it may be any private file the link points at.
 */
export const linkedOutside = (shown: string): BunManual => ({
  path: shown,
  line: 0,
  text: '',
  why: 'a symlink to a file outside the checkout, so x upgrade never reads it: if it pins Bun for this app, raise that pin where the file lives',
});

/** Whether `absolute`, under `realRoot` by its path, is a link to a file outside it. */
export async function resolvesOutside(realRoot: string, absolute: string): Promise<boolean> {
  return isOutsideApp(posixRelative(realRoot, await realpath(absolute)));
}

/**
 * Whether a pin file outside the app root is one the app inherits: a file directly in an ancestor
 * directory (`../.bun-version`), or under the repository's `.github/`, the only workflows GitHub
 * runs whatever folder the app lives in. `fromTop` is the same path relative to the git top level.
 */
export const isInherited = (shown: string, fromTop: string): boolean =>
  /^(?:\.\.\/)+[^/]+$/.test(shown) || fromTop.startsWith('.github/');

const outsideWhy = (floor: string): string =>
  `outside the app root, so x upgrade leaves it as it is: raise it to Bun ${floor} by hand if it builds or runs this app`;

/** Every site below `floor` in an inherited file, listed by line and never written. */
export function inheritedSites(shown: string, source: string, floor: string): readonly BunManual[] {
  const edit = editBunSites(shown, source, floor);
  const why = outsideWhy(floor);
  const before = source.split('\n');
  const after = edit.text.split('\n');
  const lines = new Set(edit.manual.map((site) => site.line));
  // An edit keeps the line count, so a line that would change is a site the floor would raise.
  before.forEach((line, index) => {
    if (after[index] !== line) lines.add(index + 1);
  });
  return [...lines]
    .sort((a, b) => a - b)
    .map((line) => ({ path: shown, line, text: (before[line - 1] ?? '').trim(), why }));
}
