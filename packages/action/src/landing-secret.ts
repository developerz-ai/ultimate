// Whether an address may rest in the idempotency store, where a form's landing is kept for its copy
// (`form-gate.ts`) and whoever reads the table or its backup reads it. An address that opens something
// by itself is not kept, and a copy of that form then runs, as with no key.

import { isRedactedKey } from '@ultimat3/core';

/** A signature in an address opens what it signs: this framework's own (`x-sig`), S3's, a CDN's. */
const SIGNED = /(?:^|[-_])sig(?:nature)?$/i;

/** Deeper than an app nests one address in another; past it, what is in there is not known. */
const MAX_ENCODINGS = 4;

/**
 * Whether an address carries what must not rest: a fragment (`#access_token=…`), or a member core's
 * table names a credential or that signs it, at any depth (`?next=%2Freset%3Ftoken%3D…`). Read as
 * text and decoded until it stops changing. A secret in a path or under an innocent name is not seen.
 */
export function holdsSecret(address: string): boolean {
  let text = address;
  for (let depth = 0; depth <= MAX_ENCODINGS; depth += 1) {
    if (text.includes('#')) return true;
    for (const part of text.split(/[?&;/\s]/)) {
      // Every name but the last piece, which is a value: `state=token=…` names two. A bracketed one
      // is judged by its parts: `token[]`, `user[token]`.
      const named = part.split('=').slice(0, -1);
      const names = named.flatMap((name) => name.split(/[[\]]/));
      if (names.some((name) => isRedactedKey(name) || SIGNED.test(name))) return true;
    }
    const plain = decoded(text);
    if (plain === text) return false;
    text = plain;
  }
  return true;
}

/** One layer of `%XX` undone, ASCII only: names are, and a stray `%` must not hide the rest. */
const decoded = (text: string): string =>
  text.replace(/%([0-7][0-9a-f])/gi, (_all, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
