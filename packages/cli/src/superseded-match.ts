// The superseded-workaround matcher, pure over one file's text: its comment blocks (`//` or `#`, by
// path), which table rows one of them names, and which its code holds (`superseded.ts`).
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

// `s` on each `tail`: a line may still hold a `\r`, and the first marker is where the comment starts.
const SLASH: Syntax = { whole: /^(?:\/\/+|\/\*+|\*+\/?|\{\/\*+)\s?(.*)$/, tail: /\s\/\/\s(.*)$/s };
const HASH: Syntax = { whole: /^#+\s?(.*)$/, tail: /\s#\s(.*)$/s };

/**
 * Shell, TOML, YAML, a Dockerfile and an extensionless `bin/` script comment with `#`: where a
 * build wrapper, a preload list or a CI symlink step lives. Everything else read here is `//`.
 */
const HASH_FILE =
  /\.(?:sh|bash|toml|ya?ml)$|(?:^|\/)Dockerfile[^/]*$|(?:^|\/)bin\/(?:[^/]+\/)*[^/.]+$/;

const syntaxOf = (path: string): Syntax => (HASH_FILE.test(path) ? HASH : SLASH);

/** One line, read: its comment text (`undefined` when it has none) and the code it holds. */
interface LinePart {
  readonly comment: string | undefined;
  readonly code: string;
}

/** A line outside any block comment: a whole-line comment, a trailing one, or code. */
function partOf(line: string, syntax: Syntax): LinePart {
  const whole = syntax.whole.exec(line.trim());
  if (whole !== null) return { comment: whole[1] ?? '', code: '' };
  const tail = syntax.tail.exec(line);
  return tail === null
    ? { comment: undefined, code: line }
    : { comment: tail[1], code: line.slice(0, tail.index) };
}

/**
 * Every line's comment and code. A `/*` that opens a `//`-syntax line and does not close on it
 * makes each line up to its `*\/` comment, starred or not: an example inside a block is not code.
 * Only a line OPENING with `/*` opens a block — a `/*` mid-line is as likely a glob in a string.
 */
function lineParts(path: string, lines: readonly string[]): readonly LinePart[] {
  if (path.endsWith('.md')) {
    return lines.map((line) => ({
      comment: line.trim() === '' ? undefined : line.trim(),
      code: '',
    }));
  }
  const syntax = syntaxOf(path);
  let inBlock = false;
  return lines.map((line): LinePart => {
    if (inBlock) {
      const close = line.indexOf('*/');
      const inside = (close === -1 ? line : line.slice(0, close)).trim().replace(/^\*+\s?/, '');
      if (close === -1) return { comment: inside, code: '' };
      inBlock = false;
      return { comment: inside, code: line.slice(close + 2) };
    }
    const trimmed = line.trim();
    const opens = /^\{?\/\*/.exec(trimmed);
    if (syntax === SLASH && opens !== null) {
      const close = trimmed.indexOf('*/', opens[0].length);
      if (close === -1) {
        inBlock = true;
        return { comment: trimmed.slice(opens[0].length).replace(/^\*+/, '').trim(), code: '' };
      }
    }
    return partOf(line, syntax);
  });
}

/** Markdown is prose throughout: each paragraph is a block. Code reads its comments only. */
export function commentBlocks(path: string, text: string): readonly CommentBlock[] {
  const parts = lineParts(path, text.split(/\r?\n/));
  const blocks: CommentBlock[] = [];
  let open: { start: number; parts: string[] } | undefined;
  const close = (end: number): void => {
    if (open !== undefined) blocks.push({ start: open.start, end, text: open.parts.join(' ') });
    open = undefined;
  };
  parts.forEach(({ comment }, index) => {
    if (comment === undefined) {
      close(index);
      return;
    }
    if (open === undefined) open = { start: index + 1, parts: [] };
    // A bare `/*` or a blank line inside a block keeps the note open and adds no word to it.
    if (comment !== '') open.parts.push(comment);
  });
  close(parts.length);
  return blocks;
}

/** A code row's first line, once per file: the construct itself is the workaround. Never prose. */
function codeHit(path: string, parts: readonly LinePart[], code: RegExp): string | undefined {
  if (path.endsWith('.md')) return undefined;
  const index = parts.findIndex((part) => code.test(part.code));
  return index === -1 ? undefined : `${path}:${String(index + 1)}`;
}

/** Every row `text` holds: a comment row once per block that names it, a code row once per file. */
export function matchSuperseded(
  path: string,
  text: string,
  rows: readonly SupersededWorkaround[],
): readonly SupersededHit[] {
  const prose = path.endsWith('.md');
  const parts = lineParts(path, text.split(/\r?\n/));
  const code = parts.map((part) => part.code).join('\n');
  const applies = rows.filter(
    ({ pattern }) =>
      (pattern.files?.test(path) ?? true) &&
      !('unless' in pattern && pattern.unless?.(code) === true),
  );
  const hits: SupersededHit[] = [];
  for (const row of applies) {
    if ('script' in row.pattern) {
      const index = row.pattern.script(text);
      if (index === undefined) continue;
      hits.push({ id: row.id, at: `${path}:${String(text.slice(0, index).split('\n').length)}` });
      continue;
    }
    if (!('code' in row.pattern)) continue;
    const at = codeHit(path, parts, row.pattern.code);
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
        const window = parts.slice(from, block.end + NEAR_LINES);
        // Code only: a note quoting `render: 'ssr'` is not the page declaring it.
        if (!window.some((part) => near.test(part.code))) continue;
      }
      hits.push({ id: row.id, at: `${path}:${block.start}` });
    }
  }
  // File order across both kinds: `sort` is stable, so one line's hits keep their row order.
  return hits.sort((a, b) => lineOf(a) - lineOf(b));
}

const lineOf = (hit: SupersededHit): number => Number(hit.at.slice(hit.at.lastIndexOf(':') + 1));
