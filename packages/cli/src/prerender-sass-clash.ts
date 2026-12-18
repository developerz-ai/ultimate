// Sass's "two forwarded modules both define a mixin named X", told once. The member clash is one
// edit in one barrel, but every stylesheet that loads the barrel fails on it, so a build reported
// one `X_PRERENDER_FAILED` per page — dozens — naming the symptom and neither definition.

// why: Bun ships no path API; `relative` turns the resolved package file into a stable label.
import { dirname, join, relative } from 'node:path';
import { UltimateError } from '@ultimat3/core';
import { PrerenderLoadFailedError } from './errors';
import type { Finding } from './output';

const CODE = 'X_SASS_MEMBER_CLASH';
const TOKENS = '@ultimat3/ui/tokens';

// The sheet's path, which may hold spaces: from the start or after a wrapper's `: `, up to the
// first `.scss`/`.sass` the compiler's verdict follows.
const SHEET = String.raw`(?:^|:\s)((?:(?!:\s).)+?\.s[ac]ss) did not compile: (?:Error: )?`;

// The compiler's first line, as `compileStylesheet` keeps it behind the sheet's path. Both
// spellings Dart Sass uses for one member reached by two forwards (`@forward` beside `@forward`,
// or a module's own beside a forwarded one)...
const FORWARD_CLASH = new RegExp(
  `${SHEET}(?:Two forwarded modules|This module and the new module) both define an? (mixin|function|variable) named \\$?([\\w-]+)\\.`,
);

// ...and one member two `@use … as *` both load, named by `@ultimat3/render`'s `compileStylesheet`
// (Sass's own first line names no member).
const USE_CLASH = new RegExp(
  `${SHEET}This (mixin|function|variable) named \\$?([\\w-]+) is available from multiple global modules\\.`,
);

type Kind = 'mixin' | 'function' | 'variable';

export interface SassClash {
  readonly kind: Kind;
  readonly name: string;
  /** Every sheet that failed on it — reported as a count, never a line each. */
  readonly sheets: readonly string[];
  /** Two `@forward`s (one barrel to `hide` in) or two `@use … as *` (a sheet to namespace). */
  readonly via: 'forward' | 'use';
}

const clashOf = (
  cause: string,
): { sheet: string; kind: Kind; name: string; via: SassClash['via'] } | undefined => {
  for (const [pattern, via] of [
    [FORWARD_CLASH, 'forward'],
    [USE_CLASH, 'use'],
  ] as const) {
    const [, sheet, kind, name] = pattern.exec(cause) ?? [];
    if (sheet !== undefined && name !== undefined && isKind(kind))
      return { sheet, kind, name, via };
  }
  return undefined;
};

/** The clashes in a load's findings, one per member however many sheets met it; the rest as-is. */
export function splitSassClashes(findings: readonly Finding[]): {
  readonly clashes: readonly SassClash[];
  readonly rest: readonly Finding[];
} {
  const byMember = new Map<string, SassClash & { sheets: string[] }>();
  const rest: Finding[] = [];
  for (const finding of findings) {
    const clash = clashOf(finding.cause);
    if (clash === undefined) {
      rest.push(finding);
      continue;
    }
    const { sheet, kind, name, via } = clash;
    const key = `${via} ${kind} ${name}`;
    const entry = byMember.get(key) ?? { kind, name, sheets: [], via };
    entry.sheets.push(sheet);
    byMember.set(key, entry);
  }
  return { clashes: [...byMember.values()], rest };
}

const isKind = (value: string | undefined): value is Kind =>
  value === 'mixin' || value === 'function' || value === 'variable';

/** Sass reads `-` and `_` in a member name as one character. */
const namePattern = (name: string): string =>
  name.replace(/[-_]/g, '[-_]').replace(/[^\w[\]-]/g, '\\$&');

const declaration = (kind: Kind, name: string): RegExp =>
  kind === 'variable'
    ? new RegExp(`^\\s*\\$${namePattern(name)}\\s*:`)
    : // `(?![\w-])`, not `\b`: a `-` ends a word, so `\b` let `shimmer` match `shimmer-fast`.
      new RegExp(`^\\s*@${kind}\\s+${namePattern(name)}(?![\\w-])`);

const FORWARD = new RegExp(`^\\s*@forward\\s+['"]${TOKENS}['"]`);

/** One line of a stylesheet: `file:line`, the file it is in, and its text. */
interface Line {
  readonly at: string;
  readonly file: string;
  readonly text: string;
}

/**
 * `path:line` of every line of `files` (read under `base`, labelled `label + path`) that matches.
 * A sheet that cannot be read (EACCES, a dangling link) is skipped like an unwalkable root: the
 * clash is still reported, never replaced by the read's own error.
 */
async function linesMatching(
  base: string,
  files: Iterable<string>,
  pattern: RegExp,
  label = '',
): Promise<Line[]> {
  const found: Line[] = [];
  for (const file of files) {
    const lines = await Bun.file(join(base, file))
      .text()
      .then((text) => text.split('\n'))
      .catch(() => []);
    lines.forEach((text, index) => {
      if (pattern.test(text)) found.push({ at: `${label}${file}:${index + 1}`, file, text });
    });
  }
  return found;
}

const IGNORED = /(^|\/)(node_modules|\.x|\.git|static|dist)\//;

/** The app's stylesheets; none when the root cannot be walked — the clash is still reported. */
function appSheets(root: string): string[] {
  try {
    return [...new Bun.Glob('**/*.{scss,sass}').scanSync({ cwd: root })].filter(
      (file) => !IGNORED.test(file),
    );
  } catch {
    return [];
  }
}

/** The tokens' own definitions, labelled from the package name so a checkout path never shows. */
async function tokenDefinitions(root: string, pattern: RegExp): Promise<Line[]> {
  let manifest: string;
  try {
    manifest = Bun.resolveSync('@ultimat3/ui/package.json', root);
  } catch {
    return [];
  }
  const dir = dirname(manifest);
  const tokens = join(dir, 'src', 'tokens');
  const files = [...new Bun.Glob('*.scss').scanSync({ cwd: tokens })].sort();
  return linesMatching(tokens, files, pattern, `@ultimat3/ui/${relative(dir, tokens)}/`);
}

const hideEdit = (forward: Line, member: string): string => {
  const kept = forward.text.trim().replace(/;\s*$/, '');
  return /\bhide\b/.test(kept) ? `${kept}, ${member};` : `${kept} hide ${member};`;
};

/** One clash, both sides located: the app's definitions, the tokens', and the forward to edit. */
export class SassMemberClashError extends UltimateError {
  constructor(input: { readonly cause: string; readonly fix: string }) {
    super({ code: CODE, cause: input.cause, fix: input.fix });
  }
}

/** The error for `clashes`, its definitions read off the app at `root` and its `@ultimat3/ui`. */
export async function sassMemberClashError(
  root: string,
  clashes: readonly SassClash[],
): Promise<SassMemberClashError> {
  const sheets = appSheets(root);
  const forwards = await linesMatching(root, sheets, FORWARD);
  const causes: string[] = [];
  const fixes: string[] = [];
  for (const { kind, name, sheets: failed, via } of clashes) {
    const pattern = declaration(kind, name);
    const app = await linesMatching(root, sheets, pattern);
    const framework = await tokenDefinitions(root, pattern);
    const where = (lines: readonly Line[]): string =>
      lines.length === 0
        ? 'a module this build could not locate'
        : lines.map((l) => l.at).join(', ');
    const how =
      via === 'forward' ? 'one module forwards both' : 'two `@use … as *` load both into one sheet';
    causes.push(
      `the ${kind} \`${name}\` is defined by the app (${where(app)}) and by ${TOKENS} (${where(framework)}), and ${how}, so Sass refuses each of the ${failed.length} stylesheet(s) that load it`,
    );
    const member = kind === 'variable' ? `$${name}` : name;
    const [forward] = forwards;
    const rename = `rename the app's ${kind} ${member}${app[0] === undefined ? '' : ` at ${app[0].at}`}`;
    const [sheet] = failed;
    fixes.push(
      via === 'use' && sheet !== undefined
        ? `edit ${relative(root, sheet)} — load one of the two with a namespace, e.g. @use '${TOKENS}' as t;   # or ${rename}; \`@use\` takes no hide`
        : forward === undefined
          ? `grep -rnE '${pattern.source.replace(/'/g, "'\\''")}' apps packages   # then ${rename}`
          : `edit ${forward.at} — ${hideEdit(forward, member)}   # or ${rename}; \`@use\` takes no hide`,
    );
  }
  return new SassMemberClashError({ cause: causes.join('; '), fix: fixes.join('; ') });
}

/**
 * A load's findings with every clash folded to ONE `X_SASS_MEMBER_CLASH` finding — what `x verify`
 * reports (`load-findings.ts`). Unchanged, and nothing read off disk, when there is no clash.
 */
export async function foldSassClashes(
  root: string,
  findings: readonly Finding[],
): Promise<readonly Finding[]> {
  const { clashes, rest } = splitSassClashes(findings);
  if (clashes.length === 0) return findings;
  const clash = await sassMemberClashError(root, clashes);
  return [...rest, { code: CODE, cause: clash.cause, fix: clash.fix }];
}

/**
 * What a static build over a load that left findings throws: the clash alone when it is all there
 * is, else the load failure with each clash folded to one finding.
 */
export async function prerenderLoadFailure(
  root: string,
  findings: readonly Finding[],
): Promise<UltimateError> {
  const { clashes, rest } = splitSassClashes(findings);
  if (clashes.length === 0) return new PrerenderLoadFailedError(findings);
  const clash = await sassMemberClashError(root, clashes);
  if (rest.length === 0) return clash;
  return new PrerenderLoadFailedError([
    ...rest,
    { code: CODE, cause: clash.cause, fix: clash.fix },
  ]);
}
