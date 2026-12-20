// The app barrel whose two `@forward`s carry one member in from two of the app's own modules
// (#1774): each forward resolved the way Sass resolves a relative URL, followed through further
// forwards, until it reaches a file that defines the member. Pure over lines already read.

// why: Bun ships no path API; posix joins match the `/`-separated labels the lines carry.
import { posix } from 'node:path';

/** One line of an app stylesheet, as `prerender-sass-clash.ts` reads it. */
export interface SheetLine {
  readonly at: string;
  readonly file: string;
  readonly text: string;
}

const FORWARD_URL = /^\s*@forward\s+['"]([^'"]+)['"]/;

/**
 * The file `@forward '<url>'` in `from` loads, among `files`: Sass's order — the file, its partial,
 * then the directory's `_index`/`index`. Undefined for a package or built-in URL, or no file.
 */
export function resolveForward(
  from: string,
  url: string,
  files: ReadonlySet<string>,
): string | undefined {
  if (url.startsWith('sass:') || url.startsWith('@') || url.startsWith('/')) return undefined;
  const path = posix.normalize(posix.join(posix.dirname(from), url));
  const dir = posix.dirname(path);
  const base = posix.basename(path);
  const named = /\.s[ac]ss$/.test(base)
    ? [path, posix.join(dir, `_${base}`)]
    : ['scss', 'sass'].flatMap((ext) => [`${path}.${ext}`, posix.join(dir, `_${base}.${ext}`)]);
  const index = ['scss', 'sass'].flatMap((ext) => [
    posix.join(path, `_index.${ext}`),
    posix.join(path, `index.${ext}`),
  ]);
  return [...named, ...index].find((candidate) => files.has(candidate));
}

/** Every `@forward` line, by the file that holds it. */
function forwardsByFile(lines: readonly SheetLine[]): Map<string, SheetLine[]> {
  const byFile = new Map<string, SheetLine[]>();
  for (const line of lines) {
    if (!FORWARD_URL.test(line.text)) continue;
    const held = byFile.get(line.file) ?? [];
    held.push(line);
    byFile.set(line.file, held);
  }
  return byFile;
}

/**
 * The barrel's forward to `hide` the member on: of two forwards in one file that reach DISJOINT
 * sets of definitions, the later — the one Sass reports as the new `@forward`. A file forwarding
 * the barrel itself beside one side reaches overlapping sets, so it is never mistaken for it.
 */
export function clashingBarrelForward(
  lines: readonly SheetLine[],
  definers: ReadonlySet<string>,
): SheetLine | undefined {
  const files = new Set(lines.map((line) => line.file));
  const forwards = forwardsByFile(lines);
  const reached = new Map<string, ReadonlySet<string>>();
  const reach = (file: string, seen: ReadonlySet<string>): ReadonlySet<string> => {
    const known = reached.get(file);
    if (known !== undefined) return known;
    const found = new Set<string>(definers.has(file) ? [file] : []);
    // A forward cycle is a Sass error of its own; `seen` keeps this walk finite over one.
    for (const line of seen.has(file) ? [] : (forwards.get(file) ?? [])) {
      const target = resolveForward(file, FORWARD_URL.exec(line.text)?.[1] ?? '', files);
      if (target === undefined) continue;
      for (const definer of reach(target, new Set([...seen, file]))) found.add(definer);
    }
    reached.set(file, found);
    return found;
  };
  // In path order, never the walk's: two look-alike barrels name the same one on every machine.
  for (const [file, held] of [...forwards].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const sets = held.map((line) => {
      const target = resolveForward(file, FORWARD_URL.exec(line.text)?.[1] ?? '', files);
      return target === undefined ? new Set<string>() : reach(target, new Set([file]));
    });
    for (let later = 1; later < held.length; later += 1) {
      const mine = sets[later] ?? new Set<string>();
      if (mine.size === 0) continue;
      const disjoint = sets
        .slice(0, later)
        .some((earlier) => earlier.size > 0 && [...earlier].every((d) => !mine.has(d)));
      if (disjoint) return held[later];
    }
  }
  return undefined;
}
