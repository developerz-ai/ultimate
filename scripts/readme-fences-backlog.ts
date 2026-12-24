// The ratchet under `scripts/readme-fences.ts`: every fenced `ts`/`tsx` example in a package's
// `README.md` that does not typecheck today, keyed by FENCE — `<package>: <its first code line>` —
// with how many fences of that package open with that line. A row may FALL and may never rise.
//
// Empty as of 2026-12: every README example compiles. The table shipped at 155 failing of 170 and
// is kept for the example that truly cannot compile — not for a fragment. What retired the last 19:
// a fragment is written out as the whole declaration around it, a function body gets its function,
// and an import of the app's own file becomes a declaration with that import named in a comment.
//
// Keyed on the fence's FIRST CODE LINE, never its README line or a content hash: the prose around
// an example is rewritten constantly and neither of those survives a paragraph edit, while the
// example's own opening line moves only when the example does. A per-package count — this table
// until plan 101 sweep 11c — let one fixed example be swapped for a new broken one unseen.
//
// Every row carries a `// why:` naming what stops the fence compiling. A row without one is
// `X_FINISHED_PIN_UNREASONED`.
//
// Shrink it with `bun run scripts/readme-fences.ts --pin`, which lowers a row and refuses to
// raise one. Adding or raising a row is a hand edit, on purpose, in a review.

export const README_FENCE_BACKLOG: Readonly<Record<string, number>> = {};

/** How many fences at this site may fail today. Absent means zero: a new example compiles or
 * its first `x verify` says so. */
export const pinnedFor = (
  site: string,
  backlog: Readonly<Record<string, number>> = README_FENCE_BACKLOG,
): number => (Object.hasOwn(backlog, site) ? (backlog[site] ?? 0) : 0);
