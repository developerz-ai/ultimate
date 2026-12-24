// One value expression, read out of an app's own text: a string, a boolean or an object literal —
// written in place, held in a module-scope `const`, or imported from another of the files. Each
// answer carries the file and line it is WRITTEN at, because that is the edit. Anything computed
// answers `undefined`: a value this guessed at would be a false finding.

import { endOfLiteral, maskLiterals, QUOTES, stripComments } from '@ultimat3/core';
import type { SourceFile } from './app-boundaries';
import { resolveSpecifier } from './app-boundaries';
import { CLOSERS, lineIndex, OPENERS } from './ts-scan';

/** A fact, and the place an edit changes it. */
export interface Written<T> {
  readonly value: T;
  readonly at: string;
  readonly line: number;
}

/** Where an expression starts. */
export interface Place {
  readonly at: string;
  readonly index: number;
}

/** An object literal: where each key's value starts, and whether a spread or a computed key hides more. */
export interface ObjectLiteral {
  readonly at: string;
  readonly line: number;
  readonly entries: ReadonlyMap<string, Place>;
  readonly open: boolean;
}

export type Value =
  | { readonly kind: 'text'; readonly read: Written<string> }
  | { readonly kind: 'flag'; readonly read: Written<boolean> }
  | { readonly kind: 'object'; readonly read: ObjectLiteral };

/** One file, masked once: comments and string contents are spaces, every offset kept. */
export interface ScannedSource {
  readonly path: string;
  readonly source: string;
  readonly masked: string;
  readonly lineAt: (index: number) => number;
  /** Local name → the module it comes from and the name it has there; `export { … } from` too. */
  readonly bindings: ReadonlyMap<string, { readonly from: string; readonly name: string }>;
}

/** How many `const`s and modules one value is followed through; a cycle ends here too. */
const MAX_HOPS = 4;

const WORD = /[A-Za-z_$][\w$]*/y;
const BLANK = /\s*/y;
/** `import { A as B, type C } from`, and the re-export of the same shape. */
const NAMED = /\b(?:import|export)\s+(?:type\s+)?(?:[\w$]+\s*,\s*)?\{([^{}]*)\}\s*from\s*(['"])/g;
/** What a value expression ends at. Anything else — `+`, `.`, `(`, `?` — computes a value. */
const ENDS = /[,;)\]}]|(?:as|satisfies)\b|$/y;

function matchAt(pattern: RegExp, text: string, index: number): string | undefined {
  pattern.lastIndex = index;
  return pattern.exec(text)?.[0];
}

/** The next character that is not blank — `text.length` when there is none. */
export const skipBlank = (text: string, index: number): number =>
  index + (matchAt(BLANK, text, index)?.length ?? 0);

function scanSource(file: SourceFile): ScannedSource {
  const masked = maskLiterals(file.source);
  const text = stripComments(file.source);
  const bindings = new Map<string, { from: string; name: string }>();
  for (const found of masked.matchAll(NAMED)) {
    const quote = found.index + found[0].length - 1;
    const from = text.slice(quote + 1, endOfLiteral(masked, quote) - 1);
    for (const entry of (found[1] ?? '').split(',')) {
      const [name = '', local = name] = entry
        .trim()
        .replace(/^type\s+/, '')
        .split(/\s+as\s+/);
      if (name !== '') bindings.set(local, { from, name });
    }
  }
  return { path: file.path, source: file.source, masked, lineAt: lineIndex(masked), bindings };
}

/** The index past the bracket closing the one at `open`; `undefined` when nothing closes it. */
function pastBracket(masked: string, open: number): number | undefined {
  let depth = 0;
  for (let i = open; i < masked.length; i += 1) {
    const ch = masked[i] as string;
    if (QUOTES.has(ch)) i = Math.max(i, endOfLiteral(masked, i) - 1);
    else if (OPENERS.has(ch)) depth += 1;
    else if (CLOSERS.has(ch) && --depth === 0) return i + 1;
  }
  return undefined;
}

/**
 * Where each comma-separated item inside the bracket at `open` starts, blanks skipped — call
 * arguments and object members alike. `undefined` when the bracket never closes.
 */
export function itemsIn(masked: string, open: number): readonly number[] | undefined {
  const end = pastBracket(masked, open);
  if (end === undefined) return undefined;
  const starts = [open + 1];
  for (let i = open + 1; i < end - 1; i += 1) {
    const ch = masked[i] as string;
    if (QUOTES.has(ch)) i = Math.max(i, endOfLiteral(masked, i) - 1);
    else if (OPENERS.has(ch)) i = Math.max(i, (pastBracket(masked, i) ?? end) - 1);
    else if (ch === ',') starts.push(i + 1);
  }
  // A trailing comma opens no item, and neither does an empty bracket.
  return starts.map((start) => skipBlank(masked, start)).filter((start) => start < end - 1);
}

/** Whether nothing but the end of the expression, or a type operator, follows `index`. */
function endsAt(masked: string, index: number): boolean {
  const next = skipBlank(masked, index);
  if (matchAt(ENDS, masked, next) !== undefined) return true;
  // No semicolon: the next statement starts on a line of its own.
  return masked.slice(index, next).includes('\n') && matchAt(WORD, masked, next) !== undefined;
}

/** One object member: its key and where its value starts, or `undefined` for a spread or `[key]:`. */
function memberAt(file: ScannedSource, index: number): readonly [string, number] | undefined {
  const { masked, source } = file;
  const quoted = QUOTES.has(masked[index] ?? '');
  const end = quoted
    ? endOfLiteral(masked, index)
    : index + (matchAt(WORD, masked, index)?.length ?? 0);
  if (end === index) return undefined;
  const key = quoted ? source.slice(index + 1, end - 1) : source.slice(index, end);
  const after = skipBlank(masked, end);
  if (masked[after] === ':') return [key, skipBlank(masked, after + 1)];
  // Shorthand `{ name }`: the key is its own value. A method is neither.
  return !quoted && /[,}]/.test(masked[after] ?? '') ? [key, index] : undefined;
}

/** Every file of an app, read by path. Masking is the costly half, so a file is scanned when asked for. */
export class SourceReader {
  readonly #sources: ReadonlyMap<string, SourceFile>;
  readonly #paths: ReadonlySet<string>;
  readonly #scanned = new Map<string, ScannedSource>();

  constructor(files: readonly SourceFile[]) {
    this.#sources = new Map(files.map((file) => [file.path, file]));
    this.#paths = new Set(this.#sources.keys());
  }

  file(path: string): ScannedSource | undefined {
    const known = this.#scanned.get(path);
    if (known !== undefined) return known;
    const source = this.#sources.get(path);
    if (source === undefined) return undefined;
    const scanned = scanSource(source);
    this.#scanned.set(path, scanned);
    return scanned;
  }

  /** The value the expression at `place` evaluates to, or `undefined` when text cannot say. */
  valueAt(place: Place, hops = 0): Value | undefined {
    const file = this.file(place.at);
    if (file === undefined || hops > MAX_HOPS) return undefined;
    const { masked } = file;
    const index = skipBlank(masked, place.index);
    const written = { at: file.path, line: file.lineAt(index) };
    const first = masked[index] ?? '';
    if (QUOTES.has(first)) {
      const end = endOfLiteral(masked, index);
      const value = file.source.slice(index + 1, end - 1);
      // An escape or a `${}` is a value the text only half spells. No name is written over two
      // lines, and quoting one would break the finding's own.
      if (end === index + 1 || /[\\$\r\n]/.test(value) || !endsAt(masked, end)) return undefined;
      return { kind: 'text', read: { value, ...written } };
    }
    if (first === '{') return this.#objectAt(file, index, written.line);
    const word = matchAt(WORD, masked, index);
    if (word === undefined || !endsAt(masked, index + word.length)) return undefined;
    if (word === 'true' || word === 'false') {
      return { kind: 'flag', read: { value: word === 'true', ...written } };
    }
    return this.#named(file, word, hops + 1);
  }

  #objectAt(file: ScannedSource, index: number, line: number): Value | undefined {
    const end = pastBracket(file.masked, index);
    const items = itemsIn(file.masked, index);
    if (end === undefined || items === undefined || !endsAt(file.masked, end)) return undefined;
    const members = items.map((item) => memberAt(file, item));
    const entries = new Map(
      members
        .filter((member) => member !== undefined)
        .map(([key, value]) => [key, { at: file.path, index: value }] as const),
    );
    return {
      kind: 'object',
      read: { at: file.path, line, entries, open: members.includes(undefined) },
    };
  }

  /** A module-scope `const` of this file — column 0, so no other scope's — else an import. */
  #named(file: ScannedSource, name: string, hops: number): Value | undefined {
    const declared = new RegExp(
      `^(?:export\\s+)?const\\s+${RegExp.escape(name)}(?![\\w$])[^=;]*=(?![=>])`,
      'm',
    ).exec(file.masked);
    if (declared !== null) {
      return this.valueAt({ at: file.path, index: declared.index + declared[0].length }, hops);
    }
    const bound = file.bindings.get(name);
    const target =
      bound === undefined
        ? undefined
        : this.file(resolveSpecifier(file.path, bound.from, this.#paths));
    if (bound === undefined || target === undefined || hops > MAX_HOPS) return undefined;
    return this.#named(target, bound.name, hops + 1);
  }
}
