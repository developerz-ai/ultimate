// The two edits a template codemod is made of: swap exact snippets of the old template for the new
// ones, or add a file the template added. Mechanical or nothing: a snippet the app rewrote leaves
// the file as it is, reported with the template's own change as a diff to apply by hand.

import type { CodemodApp, CodemodResult } from './codemod';
import { unifiedDiff } from './engine-diff';

export interface SnippetEdit {
  /** The old template's exact text. */
  readonly from: string;
  /** What the new template says in its place. */
  readonly to: string;
  /** Prose (a comment) the app may have reworded: swapped when found, never a reason to skip. */
  readonly optional?: boolean;
  /**
   * For an `optional` edit that carries a fact and not only wording: whether a copy that no longer
   * holds `from` still lacks it. Such a copy is listed with the change, never left in silence.
   */
  readonly owes?: (text: string) => boolean;
}

const NOTHING: CodemodResult = { changed: [], skipped: [] };

/** A file's text as LF without a BOM, and how to put both back: a Windows checkout is supported. */
export interface FileText {
  readonly text: string;
  readonly restore: (text: string) => string;
}

export function fileText(source: string): FileText {
  const bom = source.startsWith('\uFEFF') ? '\uFEFF' : '';
  const body = source.slice(bom.length);
  const crlf = body.includes('\r\n');
  return {
    text: crlf ? body.replaceAll('\r\n', '\n') : body,
    restore: (text) => `${bom}${crlf ? text.replaceAll('\n', '\r\n') : text}`,
  };
}

/** `path` read as LF text; undefined when the app has no such file. */
export async function readText(app: CodemodApp, path: string): Promise<FileText | undefined> {
  const source = await app.read(path);
  return source === undefined ? undefined : fileText(source);
}

/**
 * A line as a formatter may respace it and leave its meaning: trailing blanks gone, and the gap
 * around a trailing comment one space each side. Indentation (structure) and every other gap (a
 * quoted value's) are kept, so `ttl` under `nested:` never equals `ttl` beside it.
 */
const formatted = (text: string): string =>
  text
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, '').replace(/(\S)[ \t]+#[ \t]*(?=[^"'`]*$)/, '$1 # '))
    .join('\n');

/** Every run of spaces and tabs as one: a near match, which is reported and never written over. */
const squash = (text: string): string => text.replace(/[ \t]+/g, ' ');

const inserts = (edit: SnippetEdit): boolean =>
  !edit.from.includes(edit.to) && edit.to.includes(edit.from);

/** A `key:` line's indentation and key, quotes and the gap before the colon dropped. */
const KEY_LINE = /^([ \t]*)(?:"([^"]+)"|'([^']+)'|([^\s:#"'][^:#]*?))[ \t]*:(?:\s|$)/;

const keyOf = (line: string): { readonly indent: string; readonly key: string } | undefined => {
  const match = KEY_LINE.exec(line);
  const key = match?.[2] ?? match?.[3] ?? match?.[4];
  // A list item (`- name: x`) opens a mapping of its own: its key is no sibling of another item's.
  if (match === null || key === undefined || key.startsWith('-')) return undefined;
  return { indent: match[1] ?? '', key };
};

const indentOf = (line: string): number => (/^[ \t]*/.exec(line)?.[0] ?? '').length;

/** Whether a line is a key of the mapping at `indent`, spelled `key`; blanks and comments skipped. */
const holds = (line: string, indent: string, key: string): boolean =>
  line.trim() !== '' && keyOf(line)?.indent === indent && keyOf(line)?.key === key;

/** Lines of the mapping at `width` from `lines`, read in order until one sits left of it. */
const mappingLines = (lines: readonly string[], width: number): readonly string[] => {
  const kept: string[] = [];
  for (const line of lines) {
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    if (indentOf(line) < width) break;
    kept.push(line);
  }
  return kept;
};

/**
 * An insert after `from` whose key the mapping it lands in already holds, in any spelling
 * (`ttl : 600`, `"ttl": 30`): every line of that mapping at the inserted line's indentation, above
 * the insertion point and below it, until the mapping ends either way. A second key there is a
 * duplicate, so it is reported, never written.
 */
function keyAlreadyHeld(source: string, edit: SnippetEdit): boolean {
  if (!edit.to.startsWith(edit.from)) return false;
  const at = source.indexOf(edit.from);
  if (at === -1) return false;
  const lines = source.split('\n');
  // The insertion point, as a line index: after `from`'s last line, which it may have ended.
  const head = source.slice(0, at + edit.from.length);
  const split = head.split('\n').length - (edit.from.endsWith('\n') ? 1 : 0);
  const above = lines.slice(0, split).reverse();
  const below = lines.slice(split);
  const inserted = edit.to
    .slice(edit.from.length)
    .split('\n')
    .filter((line) => line.trim() !== '' && !line.trimStart().startsWith('#'));
  // Only the block's outermost lines land in the destination mapping; deeper ones are their children.
  const outer = Math.min(...inserted.map(indentOf));
  for (const line of inserted) {
    const wanted = keyOf(line);
    if (wanted === undefined || wanted.indent === '' || wanted.indent.length !== outer) continue;
    const width = wanted.indent.length;
    const mapping = [...mappingLines(above, width), ...mappingLines(below, width)];
    if (mapping.some((line) => holds(line, wanted.indent, wanted.key))) return true;
  }
  return false;
}

/**
 * Carried across. A removal (`to` inside `from`): `from` is gone. An insert (`from` inside `to`):
 * `to` is there, however a formatter respaced it since (#1767: an exact match re-inserted a line
 * whose comment had been realigned, a duplicate key). A swap: `to` is there and `from` is not.
 */
const done = (source: string, edit: SnippetEdit): boolean => {
  if (edit.from.includes(edit.to)) return !source.includes(edit.from);
  if (edit.to.includes(edit.from)) return formatted(source).includes(formatted(edit.to));
  return source.includes(edit.to) && !source.includes(edit.from);
};

const count = (source: string, part: string): number => source.split(part).length - 1;

/** An edit's first line of words, cut to what names it: a brief's table row runs to 300 columns. */
const named = (text: string): string => {
  const line = text.trim().split('\n')[0] ?? '';
  return JSON.stringify(line.length > 72 ? `${line.slice(0, 72)}…` : line);
};

/** The facts `source` lacks and says in no words of its own, as the one entry that lists them. */
function owed(
  path: string,
  source: string,
  edits: readonly SnippetEdit[],
): CodemodResult['skipped'] {
  const left = edits.filter((edit) => !source.includes(edit.from) && edit.owes?.(source) === true);
  if (left.length === 0) return [];
  const side = (key: 'from' | 'to'): string => `${left.map((edit) => edit[key]).join('\n\n')}\n`;
  const reason = `it does not hold ${left.map((edit) => named(edit.from)).join(', ')} as x new wrote it, so what replaces it was not written over the app's own words: the diff below is the change, to make by hand`;
  return [{ path, reason, diff: unifiedDiff(path, side('from'), side('to')) }];
}

/**
 * Every pending `from` swapped for its `to`, or nothing: an edit already carried across is done;
 * one whose `from` is gone too means the app wrote its own, and one whose `from` stands in more than
 * one place is a guess — which the template meant is not in the text — so the file is the author's.
 * Matched on LF text without a BOM, written back with the file's own line ending and BOM.
 */
export async function editSnippets(
  app: CodemodApp,
  path: string,
  edits: readonly SnippetEdit[],
): Promise<CodemodResult> {
  const file = await readText(app, path);
  if (file === undefined) return NOTHING;
  const source = file.text;
  const pending = edits.filter((edit) => !done(source, edit));
  if (pending.every((edit) => edit.optional === true && !source.includes(edit.from))) {
    return { changed: [], skipped: owed(path, source, pending) };
  }
  const wanted = (side: 'from' | 'to'): string =>
    `${edits.map((edit) => edit[side]).join('\n\n')}\n`;
  const skip = (reason: string): CodemodResult => ({
    changed: [],
    skipped: [{ path, reason, diff: unifiedDiff(path, wanted('from'), wanted('to')) }],
  });
  // Only its spacing differs, inside the line or before it: a sibling for a child, a quoted value
  // respaced; or the key it inserts is already in its mapping, spelled or valued otherwise.
  // Neither done nor safe to insert beside — a second key — so the author decides.
  const near = pending.find(
    (edit) =>
      inserts(edit) && (squash(source).includes(squash(edit.to)) || keyAlreadyHeld(source, edit)),
  );
  if (near !== undefined) {
    return skip(
      `the app's copy holds a line like the one this change inserts (${JSON.stringify(near.to.split('\n').at(-1) ?? '')}) that differs in its indentation or inside a value, or already sets the key it inserts, so it was neither inserted again nor taken as done: the diff below is the change, to check by hand`,
    );
  }
  const missing = pending.filter((edit) => edit.optional !== true && !source.includes(edit.from));
  if (missing.length > 0) {
    return skip(
      `the app's copy no longer holds the template text this change replaces (${missing.map((edit) => JSON.stringify(edit.from.split('\n')[0] ?? '')).join(', ')}), so the diff below is the template's change, to make by hand`,
    );
  }
  const twice = pending.find((edit) => count(source, edit.from) > 1);
  if (twice !== undefined) {
    return skip(
      `the template text this change replaces stands in ${String(count(source, twice.from))} places (${JSON.stringify(twice.from.split('\n')[0] ?? '')}), and which one it meant is not decidable: the diff below is the change, to make by hand`,
    );
  }
  let next = source;
  for (const edit of pending) next = next.replace(edit.from, () => edit.to);
  // Asked of the text as written: one edit may write what a later one replaces.
  const skipped = owed(
    path,
    next,
    pending.filter((edit) => !done(next, edit)),
  );
  if (next === source) return { changed: [], skipped };
  await app.write(path, file.restore(next));
  return { changed: [path], skipped };
}

/** A file the template added since: written when the app has none, never over one it has. */
export async function writeIfAbsent(
  app: CodemodApp,
  path: string,
  source: string,
): Promise<CodemodResult> {
  if (await app.exists(path)) return NOTHING;
  await app.write(path, source);
  return { changed: [path], skipped: [] };
}

/** Several results as one, in order. */
export const mergeResults = (results: readonly CodemodResult[]): CodemodResult => ({
  changed: results.flatMap((result) => result.changed),
  skipped: results.flatMap((result) => result.skipped),
});
