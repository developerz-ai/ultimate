// Single responsibility: the name Postgres gives an index that its statement does not name, as the
// fold of a migration chain has to know it: which one is free is the fold's to say.

import { MAX_IDENTIFIER_BYTES } from './sql';

/** The longest prefix of `name` within `bytes` bytes that cuts no character (`pg_mbcliplen`). */
function clip(name: string, bytes: number): string {
  let used = 0;
  let kept = '';
  for (const char of name) {
    used += new TextEncoder().encode(char).length;
    if (used > bytes) return kept;
    kept += char;
  }
  return kept;
}

/** `makeObjectName`: `name1_name2_label`, the longer of the two parts cut until it fits 63 bytes. */
function objectName(name1: string, name2: string, label: string): string {
  const available = MAX_IDENTIFIER_BYTES - 1 - (label.length + 1);
  // A character is three bytes at the most: as a rule nothing has to be cut.
  if ((name1.length + name2.length) * 3 <= available) return `${name1}_${name2}_${label}`;
  let first = new TextEncoder().encode(name1).length;
  let second = new TextEncoder().encode(name2).length;
  while (first + second > available) {
    if (first > second) first -= 1;
    else second -= 1;
  }
  return `${clip(name1, first)}_${clip(name2, second)}_${label}`;
}

/** `t_keys_idx`, then `t_keys_idx1`, `t_keys_idx2`, …: the candidates, as `ChooseRelationName` asks. */
export const nameAt = (table: string, keys: string, pass: number): string =>
  objectName(table, keys, pass === 0 ? 'idx' : `idx${pass}`);

/** The first free one. */
export function freeName(isTaken: (name: string) => boolean, table: string, keys: string): string {
  let pass = 0;
  while (isTaken(nameAt(table, keys, pass))) pass += 1;
  return nameAt(table, keys, pass);
}
