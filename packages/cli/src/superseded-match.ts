// The superseded-workaround matcher, pure over one file's text: its comment blocks (`//` or `#`, by
// path), which table rows one of them names, and which code rows its code holds (`superseded.ts`).
// No I/O — `doctor-superseded.ts` walks the app.

import type { SupersededWorkaround } from './superseded';
import { NEAR_LINES } from './superseded';

/** Consecutive comment lines, joined: a note wrapped over three lines is one sentence. */
export interface CommentBlock {
  /** 1-based, inclusive. */
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

export interface SupersededHit {
  readonly id: string;
  /** `path:line` of the note's first line. */
  readonly at: string;
}

interface Syntax {
  readonly whole: RegExp;
  readonly tail: RegExp;
}

const SLASH: Syntax = { whole: /^(?:\/\/+|\/\*+|\*+\/?|\{\/\*+)\s?(.*)$/, tail: /\s\/\/\s(.*)$/ };
const HASH: Syntax = { whole: /^#+\s?(.*)$/, tail: /\s#\s(.*)$/ };

/**
 * Shell, TOML, YAML, a Dockerfile and an extensionless `bin/` script comment with `#`: where a
 * build wrapper, a preload list or a CI symlink step lives. Everything else read here is `//`.
 */
const HASH_FILE =
  /\.(?:sh|bash|toml|ya?ml)$|(?:^|\/)Dockerfile[^/]*$|(?:^|\/)bin\/(?:[^/]+\/)*[^/.]+$/;

const syntaxOf = (path: string): Syntax => (HASH_FILE.test(path) ? HASH : SLASH);

/** A whole-line comment's text, or the tail after a trailing comment; `undefined` for code. */
function commentText(line: string, syntax: Syntax): string | undefined {
  const whole = syntax.whole.exec(line.trim());
  if (whole !== null) return whole[1] ?? '';
  return syntax.tail.exec(line)?.[1];
}

/** The code on a line: nothing for a whole-line comment, the head before a trailing comment. */
function codePart(line: string, syntax: Syntax): string {
  if (syntax.whole.test(line.trim())) return '';
  const tail = syntax.tail.exec(line);
  return tail === null ? line : line.slice(0, tail.index);
}

/** Markdown is prose throughout: each paragraph is a block. Code reads its comments only. */
export function commentBlocks(path: string, text: string): readonly CommentBlock[] {
  const prose = path.endsWith('.md');
  const syntax = syntaxOf(path);
  const lines = text.split(/\r?\n/);
  const blocks: CommentBlock[] = [];
  let open: { start: number; parts: string[] } | undefined;
  const close = (end: number): void => {
    if (open !== undefined) blocks.push({ start: open.start, end, text: open.parts.join(' ') });
    open = undefined;
  };
  lines.forEach((line, index) => {
    const part = prose ? (line.trim() === '' ? undefined : line.trim()) : commentText(line, syntax);
    if (part === undefined) {
      close(index);
      return;
    }
    if (open === undefined) open = { start: index + 1, parts: [] };
    open.parts.push(part);
  });
  close(lines.length);
  return blocks;
}

/** A code row's first line, once per file: the construct itself is the workaround. Never prose. */
function codeHit(path: string, lines: readonly string[], code: RegExp): string | undefined {
  if (path.endsWith('.md')) return undefined;
  const syntax = syntaxOf(path);
  const index = lines.findIndex((line) => code.test(codePart(line, syntax)));
  return index === -1 ? undefined : `${path}:${String(index + 1)}`;
}

/** Every row `text` holds: a comment row once per block that names it, a code row once per file. */
export function matchSuperseded(
  path: string,
  text: string,
  rows: readonly SupersededWorkaround[],
): readonly SupersededHit[] {
  const prose = path.endsWith('.md');
  const syntax = syntaxOf(path);
  const lines = text.split(/\r?\n/);
  const applies = rows.filter((row) => row.pattern.files?.test(path) ?? true);
  const hits: SupersededHit[] = [];
  for (const row of applies) {
    if (!('code' in row.pattern)) continue;
    const at = codeHit(path, lines, row.pattern.code);
    if (at !== undefined) hits.push({ id: row.id, at });
  }
  for (const block of commentBlocks(path, text)) {
    for (const row of applies) {
      if (!('comment' in row.pattern)) continue;
      if (!row.pattern.comment.every((pattern) => pattern.test(block.text))) continue;
      const near = row.pattern.near;
      if (near !== undefined) {
        // Prose has no code to stand beside: a page quoting the workaround is not holding it.
        if (prose) continue;
        const from = Math.max(0, block.start - 1 - NEAR_LINES);
        const window = lines.slice(from, block.end + NEAR_LINES);
        // Code only: a note quoting `render: 'ssr'` is not the page declaring it.
        if (!window.some((line) => near.test(codePart(line, syntax)))) continue;
      }
      hits.push({ id: row.id, at: `${path}:${block.start}` });
    }
  }
  // File order across both kinds: `sort` is stable, so one line's hits keep their row order.
  return hits.sort((a, b) => lineOf(a) - lineOf(b));
}

const lineOf = (hit: SupersededHit): number => Number(hit.at.slice(hit.at.lastIndexOf(':') + 1));
