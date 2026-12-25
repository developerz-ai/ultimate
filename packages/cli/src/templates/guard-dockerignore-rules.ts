// An ignore file, read as Docker reads it (`moby/patternmatcher`), never as a `Bun.Glob`: that one
// expands `{ts,tsx}`, and Docker knows no braces, so a line that keeps nothing out read as an answer.
// The one reader: the two image guards carry this file as text, the `dockerignore-tests` codemod imports it.

// why: Bun exposes no path normaliser, and Docker cleans each pattern as Go's `filepath.Clean` does.
import { posix } from 'node:path';

interface Rule {
  readonly line: string;
  /** A `!` line, which lets back in what an earlier one left out. */
  readonly keep: boolean;
  readonly matches: (path: string) => boolean;
}

/** `*`, `?` and `[…]` stop at a slash; `**` does not, and is a folder boundary unless it is last. */
function patternOf(glob: string): RegExp {
  // `**.test.ts`, with no other wildcard: what the path ends in, whatever stands before it.
  if (/^\*\*[^/*?[\\]+$/.test(glob)) return new RegExp(`${RegExp.escape(glob.slice(2))}$`);
  const source = glob.replace(
    /\*\*\/?$|\*\*\/?|\*|\?|\[(?:\\.|[^\]\\])+\]|\\(.)|[^*?[\\]+|[\\[]/gs,
    (part, escaped: string | undefined, at: number) => {
      if (part.startsWith('**')) return at + part.length === glob.length ? '.*' : '(?:.*/)?';
      if (part === '*') return '[^/]*';
      if (part === '?') return '[^/]';
      if (escaped !== undefined) return RegExp.escape(escaped);
      return part.length > 1 && part.startsWith('[') ? part : RegExp.escape(part);
    },
  );
  try {
    return new RegExp(`^${source}$`, 's');
  } catch {
    // `[z-a]`: Docker builds no image from a file holding it, and says so itself. It names no path.
    return /(?!)/;
  }
}

/** A line is a comment only from its first column; `/apps`, `./apps` and `apps/` are all `apps`. */
const rulesOf = (text: string): readonly Rule[] =>
  text.split('\n').flatMap((raw) => {
    const line = raw.trim();
    const keep = line.startsWith('!');
    const written = keep ? line.slice(1).trim() : line;
    if (raw.startsWith('#') || written === '') return [];
    const pattern = patternOf(posix.normalize(written).replace(/^\/(?=.)|(?<=.)\/$/g, ''));
    return [{ line, keep, matches: (path: string) => pattern.test(path) }];
  });

/**
 * For a path from the context's root: the `!` line that put it in the image, `''` when no line keeps
 * it out, `undefined` when it is left out. The last line that matches decides, a folder's answer
 * holding for what is in it; and a `!` line is asked only about what is out at that point, so `!pkg`
 * after a glob of tests lets none of them back in: the folder `pkg` was never out.
 */
export function imageRules(text: string): (path: string) => string | undefined {
  const rules = rulesOf(text);
  return (path) => {
    const parts = path.split('/');
    let above: readonly boolean[] = [];
    let letIn: string | undefined = '';
    for (const depth of parts.keys()) {
      const here = parts.slice(0, depth + 1).join('/');
      letIn = '';
      above = rules.map((rule, at) => {
        const out = letIn === undefined;
        const hit = above[at] === true || (rule.keep === out && rule.matches(here));
        if (hit) letIn = rule.keep ? rule.line : undefined;
        return hit;
      });
    }
    return letIn;
  };
}
