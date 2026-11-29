// Whether a source is still one of a project's root files, as tsc's `matchFiles` decides it from the
// CURRENT `files`/`include`/`exclude` — the build info's `root` list is the last build's answer and
// goes stale the moment the config changes (`typecheck-references.ts`, #1413 review).

// why: Bun ships no path primitives; `join` builds tsc's default patterns under the project.
import { basename, join } from 'node:path';
import type { Membership, OutputOptions } from './tsconfig-effective';

/** tsc's defaults when `exclude` is not set anywhere in the chain — the output dirs join them. */
const DEFAULT_EXCLUDES = ['node_modules', 'bower_components', 'jspm_packages'] as const;

/** `src` names a directory: tsc reads a last segment with no `.`, `*` or `?` as `src/**\/*`. */
const pattern = (path: string): string => (/[.*?]/.test(basename(path)) ? path : `${path}/**/*`);

/** tsc's wildcards skip a `.`-named file or directory; only a literal segment can name one. */
function dotUnderWildcard(glob: string, source: string): boolean {
  const literal = glob.split('/').findIndex((segment) => /[*?]/.test(segment));
  if (literal < 0) return false;
  return source
    .split('/')
    .slice(literal)
    .some((segment) => segment.startsWith('.'));
}

const matches = (
  patterns: readonly string[],
  source: string,
  wildcardsSkipDots: boolean,
): boolean =>
  patterns.some((each) => {
    const glob = pattern(each);
    if (glob === source) return true;
    if (wildcardsSkipDots && dotUnderWildcard(glob, source)) return false;
    return new Bun.Glob(glob).match(source);
  });

/**
 * True when `source` (absolute) is a root file of the project at `projectDir`: listed in `files`,
 * or matched by `include` (by default everything under the project, unless `files` is set) and by
 * no `exclude` (by default the package dirs and the project's own output dirs).
 */
export function isMember(
  source: string,
  membership: Membership,
  options: OutputOptions,
  projectDir: string,
): boolean {
  if (membership.files?.includes(source) === true) return true;
  const include =
    membership.include ?? (membership.files === undefined ? [join(projectDir, '**/*')] : []);
  const exclude = membership.exclude ?? [
    ...DEFAULT_EXCLUDES.map((dir) => join(projectDir, dir)),
    ...[options.outDir, options.declarationDir].filter((dir) => dir !== undefined),
  ];
  return matches(include, source, true) && !matches(exclude, source, false);
}
