// The word a reader is typing at a list: type-ahead's buffer, one for `Menu` and `Tree`. What the word
// finds is each one's own rule; this only says which characters belong to it.

/** Characters typed within this many ms of each other are one word. */
export const TYPEAHEAD_MS = 500;

/**
 * The keys that move through a list: each ends the word, whether or not there is anywhere to go. Never
 * any named key: Shift is one, in the middle of a word with a capital.
 */
export const ROVES = /^(?:Arrow|Home$|End$)/;

interface TypedKey {
  readonly key: string;
  readonly timeStamp: number;
}

export interface TypedWord {
  /** What has been typed and still counts at `event`, `''` when the word is over. */
  at(event: TypedKey): string;
  /** The word with this event's character on it. */
  add(event: TypedKey): string;
  /** The reader went on by another key or the pointer: what comes next begins a word of its own. */
  end(): void;
}

export function typedWord(): TypedWord {
  let typed = '';
  let last = 0;
  const at = (event: TypedKey): string => {
    if (event.timeStamp - last > TYPEAHEAD_MS) typed = '';
    return typed;
  };
  return {
    at,
    add(event) {
      typed = at(event) + event.key;
      last = event.timeStamp;
      return typed;
    },
    end() {
      typed = '';
    },
  };
}

/**
 * One character, or the same one repeated, WALKS: it looks after the current item, so pressing it
 * again goes to the next match. A longer word looks from the current item, which it stays on for as
 * long as it fits.
 */
export function typeaheadStart(typed: string): { readonly word: string; readonly walks: boolean } {
  const characters = [...typed];
  const first = characters[0] ?? '';
  const walks = characters.every((character) => character === first);
  return { word: walks ? first : typed, walks };
}
