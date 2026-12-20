// A codemod's offer to one file, as a stable fingerprint: its ordered edit hunks — the lines each
// removes and adds, in order — whitespace-settled and hashed. What a `codemodsDeclined` row holds,
// so an edit elsewhere in the file or a formatter keeps a decline and a moved template does not.

const OFFER_LENGTH = 16;

/** Past this many cells the middle is one hunk: a rewrite that large is one offer anyway. */
const LCS_CELLS = 4_000_000;

/** A line as a formatter may leave it: runs of whitespace are one space, the ends trimmed. */
const settled = (line: string): string => line.replace(/\s+/g, ' ').trim();

/** Blank lines dropped: a formatter adds and removes them, and they carry no change of their own. */
const linesOf = (text: string | undefined): readonly string[] =>
  (text ?? '')
    .split('\n')
    .map(settled)
    .filter((line) => line !== '');

interface Hunk {
  readonly removed: readonly string[];
  readonly added: readonly string[];
}

/** The ordered hunks turning `a` into `b`: a longest-common-subsequence walk, ties to removal. */
function middleHunks(a: readonly string[], b: readonly string[]): readonly Hunk[] {
  if (a.length * b.length > LCS_CELLS) return [{ removed: a, added: b }];
  const width = b.length + 1;
  const table = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i * width + j] =
        a[i] === b[j]
          ? (table[(i + 1) * width + j + 1] ?? 0) + 1
          : Math.max(table[(i + 1) * width + j] ?? 0, table[i * width + j + 1] ?? 0);
    }
  }
  const hunks: Hunk[] = [];
  let open: { removed: string[]; added: string[] } | undefined;
  const close = (): void => {
    if (open !== undefined) hunks.push(open);
    open = undefined;
  };
  let [i, j] = [0, 0];
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      close();
      i += 1;
      j += 1;
      continue;
    }
    open ??= { removed: [], added: [] };
    const down = table[(i + 1) * width + j] ?? 0;
    const right = table[i * width + j + 1] ?? 0;
    if (j >= b.length || (i < a.length && down >= right)) {
      open.removed.push(a[i] ?? '');
      i += 1;
    } else {
      open.added.push(b[j] ?? '');
      j += 1;
    }
  }
  close();
  return hunks;
}

/** `before` → `after` as ordered hunks; the common head and tail never enter the table. */
export function hunksOf(before: string | undefined, after: string | undefined): readonly Hunk[] {
  const [a, b] = [linesOf(before), linesOf(after)];
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  ) {
    tail += 1;
  }
  return middleHunks(a.slice(head, a.length - tail), b.slice(head, b.length - tail));
}

/** The fingerprint a row stores and a later run compares. */
export function offerOf(before: string | undefined, after: string | undefined): string {
  const change = JSON.stringify(hunksOf(before, after));
  return new Bun.CryptoHasher('sha256').update(change).digest('hex').slice(0, OFFER_LENGTH);
}
