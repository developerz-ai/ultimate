// A codemod's offer to one file, as a stable fingerprint: its ordered edit hunks, each anchored by
// the unchanged line on either side, whitespace-settled and hashed. What a `codemodsDeclined` row holds,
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

/** One edit and its anchors: the unchanged line just before it and just after it (null at an end). */
interface Hunk {
  readonly before: string | null;
  readonly removed: readonly string[];
  readonly added: readonly string[];
  readonly after: string | null;
  /** Where in `a` (the middle's own index) the hunk's removed lines, or its insertion, begin. */
  readonly at: number;
}

/**
 * The ordered hunks turning `a` into `b`: a longest-common-subsequence walk, ties to removal.
 * `lead` and `trail` are the unchanged lines around this middle, the first and last anchors.
 */
function middleHunks(
  a: readonly string[],
  b: readonly string[],
  lead: string | null,
  trail: string | null,
): readonly Hunk[] {
  if (a.length * b.length > LCS_CELLS) {
    return [{ before: lead, removed: a, added: b, after: trail, at: 0 }];
  }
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
  let open: { removed: string[]; added: string[]; at: number } | undefined;
  let previous = lead;
  const close = (after: string | null): void => {
    if (open !== undefined) hunks.push({ before: previous, ...open, after });
    open = undefined;
  };
  let [i, j] = [0, 0];
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      const same = a[i] ?? '';
      close(same);
      previous = same;
      i += 1;
      j += 1;
      continue;
    }
    open ??= { removed: [], added: [], at: i };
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
  close(trail);
  return hunks;
}

/** Whether the hunk's anchored text — `before`, the removed lines, `after` — stands at `p` in `a`. */
const standsAt = (a: readonly string[], hunk: Hunk, p: number): boolean => {
  const end = p + hunk.removed.length;
  if (end > a.length) return false;
  if (hunk.before === null ? p !== 0 : a[p - 1] !== hunk.before) return false;
  if (hunk.after === null ? end !== a.length : a[end] !== hunk.after) return false;
  return hunk.removed.every((line, k) => a[p + k] === line);
};

/** An anchored hunk as fingerprinted: the text, and which of its places in the file it edits. */
interface PlacedHunk {
  readonly before: string | null;
  readonly removed: readonly string[];
  readonly added: readonly string[];
  readonly after: string | null;
  /** 0 for the first place this anchored text stands in the file, 1 for the next. */
  readonly occurrence: number;
}

/**
 * `before` → `after` as ordered hunks; the common head and tail never enter the table. Each hunk
 * carries its occurrence among the places its anchored text stands, so the same edit to two
 * identical blocks is two offers.
 */
export function hunksOf(
  before: string | undefined,
  after: string | undefined,
): readonly PlacedHunk[] {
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
  const hunks = middleHunks(
    a.slice(head, a.length - tail),
    b.slice(head, b.length - tail),
    a[head - 1] ?? null,
    a[a.length - tail] ?? null,
  );
  return hunks.map((hunk) => {
    let occurrence = 0;
    for (let p = 0; p < head + hunk.at; p += 1) if (standsAt(a, hunk, p)) occurrence += 1;
    return {
      before: hunk.before,
      removed: hunk.removed,
      added: hunk.added,
      after: hunk.after,
      occurrence,
    };
  });
}

/**
 * The fingerprint a row stores and a later run compares: the ordered hunks, each with its removed
 * and added lines, the unchanged line on either side, and which place of that anchored text it
 * edits. Placement is part of it — the same lines on the other side of an unchanged one, or in a
 * second identical block, are another offer; blocks that move re-offer. The trade-off, chosen: an edit right
 * beside a hunk, or an unchanged line put between two, offers the change again. A spurious re-offer
 * is a notice again; a wrong suppression would hide a change.
 */
export function offerOf(before: string | undefined, after: string | undefined): string {
  const change = JSON.stringify(hunksOf(before, after));
  return new Bun.CryptoHasher('sha256').update(change).digest('hex').slice(0, OFFER_LENGTH);
}
