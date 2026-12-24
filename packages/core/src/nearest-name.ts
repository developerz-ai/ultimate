// Single responsibility: the declared name a mistyped one most likely meant, so any error can lead
// with the real one. It lives in core because three packages need the same answer — `@ultimat3/cli`
// for an unknown command, flag or positional, `@ultimat3/policy` for an unknown permission — and
// two copies of one cutoff are two suggestions for one typo.

/**
 * Levenshtein distance. A grid rather than two rolling rows because `noUncheckedIndexedAccess`
 * makes every read an `?? 0`, and one `at()` reads better than four of them.
 */
const distance = (a: string, b: string): number => {
  const rows = a.length + 1;
  const cols = b.length + 1;
  const grid: number[] = new Array<number>(rows * cols).fill(0);
  const at = (r: number, c: number): number => grid[r * cols + c] ?? 0;
  for (let r = 0; r < rows; r += 1) grid[r * cols] = r;
  for (let c = 0; c < cols; c += 1) grid[c] = c;
  for (let r = 1; r < rows; r += 1) {
    for (let c = 1; c < cols; c += 1) {
      const cost = a[r - 1] === b[c - 1] ? 0 : 1;
      grid[r * cols + c] = Math.min(at(r - 1, c) + 1, at(r, c - 1) + 1, at(r - 1, c - 1) + cost);
    }
  }
  return at(rows - 1, cols - 1);
};

/** Past this many edits the "suggestion" is a different word, and a wrong lead is worse than none. */
const MAX_EDITS = 3;

/**
 * The cutoff for one pair: `MAX_EDITS`, but never as many edits as the longer name has
 * characters. A fixed 3 is a typo in `migrate` and a different word in `db` — replacing ALL of a
 * one- or two-letter input costs at most its length, so `nearestName('a', ['db', 'gen'])`
 * answered `db` with nothing typed in common.
 */
const cutoff = (input: string, candidate: string, maxEdits: number): number =>
  Math.min(MAX_EDITS, maxEdits, Math.max(input.length, candidate.length) - 1);

/**
 * The nearest candidate within its cutoff, or `undefined` when nothing is close enough. Ties keep
 * the FIRST candidate, which is the order the caller declared them in — `definePermissions([...])`
 * and a `CommandSpec` list are both authored orders, and a stable answer is what lets a test pin one.
 * `maxEdits` asks for a closer match than the default, never a looser one: for a caller whose names
 * share a part (`runs:read`, `banks:read`), where three edits are another name altogether.
 */
export const nearestName = (
  input: string,
  candidates: readonly string[],
  maxEdits: number = MAX_EDITS,
): string | undefined => {
  let best: string | undefined;
  let bestScore = MAX_EDITS + 1;
  for (const candidate of candidates) {
    // Edits are at least the length gap, so a gap past the cutoff can never answer — and skipping
    // it BEFORE `distance` is what bounds the cost: the input may be a caller's (an unknown input
    // key), and its grid is (input + 1) × (candidate + 1) numbers. A 1M-char key was ~300 MB.
    const allowed = cutoff(input, candidate, maxEdits);
    if (Math.abs(input.length - candidate.length) > allowed) continue;
    const score = distance(input, candidate);
    if (score < bestScore && score <= allowed) {
      best = candidate;
      bestScore = score;
    }
  }
  return best;
};
