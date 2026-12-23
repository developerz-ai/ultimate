// One reader of a stranger's text: what it reads, how much of it at most, and how to call it. The
// tables beside this file (`input-growth-rows-*.ts`) are the list; `scripts/input-growth.ts` times
// every row and refuses a new reader that is in none.

/** One slow shape a row carries until its reader is fixed; refused as stale once it is. */
export interface KnownSlow {
  /** Matched on a shape's label: these are not timed. */
  readonly skip: RegExp;
  /** The slow input itself, `n` characters of it, timed to prove it still is. */
  readonly still: (n: number) => string;
  /** The line that is slow, and why it stands. */
  readonly why: string;
}

export interface InputRow {
  /** What a stranger sends, in the words an error is read in: `Accept-Language header`. */
  readonly name: string;
  /**
   * The exports `run` exercises, as `packages/<pkg>/src/<file>.ts#<export>`. Their source is where
   * the pumps come from, so a new regex in one is tried the day it is written.
   */
  readonly reads: readonly string[];
  /** Files `reads` leans on whose own regexes are worth trying: a tokenizer, a decoder. */
  readonly also?: readonly string[];
  /** The longest text it is ever handed, in characters: the reader's own cap where it has one. */
  readonly limit: number;
  readonly run: (text: string) => unknown;
  /** Texts that lead to the slow part: an opened tag, a list item. `''` is always tried. */
  readonly starts?: readonly string[];
  readonly pumps?: readonly string[];
  /** What this reader is slow on today. Every other shape is still held. */
  readonly known?: KnownSlow;
}

/** Bun refuses a request whose start line and headers pass this (`--max-http-header-size`). */
export const HEADER_LIMIT = 16 * 1024;
/** `bodyLimitBytes`' default, `packages/http/src/config.ts`. */
export const BODY_LIMIT = 1_048_576;

const encoder = new TextEncoder();
/** Text as an upload holds it. */
export const utf8 = (text: string): Uint8Array<ArrayBuffer> => encoder.encode(text);
/** Text as raw octets, for a binary reader: one byte per character, whatever the character. */
export const octets = (text: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(text, (char) => char.charCodeAt(0) & 0xff);

/** One reader of several in a row: its refusal ends its own turn, never the next one's. */
export function settle(read: () => unknown): void {
  try {
    read();
  } catch {
    // Refusing is an answer; what is measured is how long it took to give.
  }
}
