// Sass's "two forwarded modules both define a mixin named X", told once. The member clash is one
// edit in one barrel, but every stylesheet that loads the barrel fails on it, so a build reported
// one `X_PRERENDER_FAILED` per page — dozens — naming the symptom and neither definition.

// why: Bun ships no path API; `relative` turns the resolved package file into a stable label.
import { dirname, join } from 'node:path';
import { UltimateError } from '@ultimat3/core';
import { PrerenderLoadFailedError } from './errors';
import type { Finding } from './output';
import { posixRelative } from './posix-path';
import { clashingBarrelForward } from './prerender-sass-barrel';
import { forwardEdit } from './prerender-sass-hide';

const CODE = 'X_SASS_MEMBER_CLASH';
const TOKENS = '@ultimat3/ui/tokens';

// The sheet's path, which may hold spaces: from the start or after a wrapper's `: `, up to the
// first `.scss`/`.sass` the compiler's verdict follows.
const SHEET = String.raw`(?:^|:\s)((?:(?!:\s).)+?\.s[ac]ss) did not compile: (?:Error: )?`;

// The compiler's first line, as `compileStylesheet` keeps it behind the sheet's path. Both
// spellings Dart Sass uses for one member reached by two forwards (`@forward` beside `@forward`,
// or a module's own beside a forwarded one)...
// Where Sass located it, when that is a partial (`@ultimat3/render`'s `compileStylesheet`): up to
// the `:<line>)` that closes it, so a path holding `(copy)` keeps its location.
const SOURCE = String.raw`(?: \(in (.+?\.s[ac]ss):(\d+)\))?`;

const FORWARD_CLASH = new RegExp(
  `${SHEET}(Two forwarded modules|This module and the new module) both define an? (mixin|function|variable) named \\$?([\\w-]+)\\.${SOURCE}`,
);

// ...and one member two `@use … as *` both load, named by `@ultimat3/render`'s `compileStylesheet`
// (Sass's own first line names no member).
const USE_CLASH = new RegExp(
  `${SHEET}This (mixin|function|variable) named \\$?([\\w-]+) is available from multiple global modules\\.${SOURCE}`,
);

type Kind = 'mixin' | 'function' | 'variable';

export interface SassClash {
  readonly kind: Kind;
  readonly name: string;
  /** Every sheet that failed on it — reported as a count, never a line each. */
  readonly sheets: readonly string[];
  /** Two `@forward`s (one barrel to `hide` in) or two `@use … as *` (a sheet to namespace). */
  readonly via: 'forward' | 'use';
  /** The partial Sass located it in (absolute) and the 1-based line, when one sheet said so. */
  readonly source?: { readonly file: string; readonly line: number };
  /** Sass's "This module and the new module": the module's own member beside a forwarded one. */
  readonly own?: true;
}

type Met = Omit<SassClash, 'sheets'> & { readonly sheet: string };

const clashOf = (cause: string): Met | undefined => {
  const forward = FORWARD_CLASH.exec(cause);
  const [, sheet, kind, name, file, line] =
    forward === null
      ? (USE_CLASH.exec(cause) ?? [])
      : [forward[0], forward[1], forward[3], forward[4], forward[5], forward[6]];
  if (sheet === undefined || name === undefined || !isKind(kind)) return undefined;
  const source = file === undefined ? {} : { source: { file, line: Number(line) } };
  const own = forward?.[2] === 'This module and the new module' ? { own: true as const } : {};
  return { sheet, kind, name, via: forward === null ? 'use' : 'forward', ...source, ...own };
};

/**
 * The clashes in a load's findings, one per member AND compiler location however many sheets met
 * it — two partials clashing on one member are two edits; the rest as-is.
 */
export function splitSassClashes(findings: readonly Finding[]): {
  readonly clashes: readonly SassClash[];
  readonly rest: readonly Finding[];
} {
  const byMember = new Map<string, Omit<SassClash, 'sheets'> & { sheets: string[] }>();
  const rest: Finding[] = [];
  for (const finding of findings) {
    const clash = clashOf(finding.cause);
    if (clash === undefined) {
      rest.push(finding);
      continue;
    }
    const { sheet, ...met } = clash;
    const where = met.source === undefined ? '' : `${met.source.file}:${met.source.line}`;
    const key = `${met.via} ${met.kind} ${met.name} ${where} ${met.own === true ? 'own' : ''}`;
    const entry = byMember.get(key) ?? { ...met, sheets: [] };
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
 * Every line of `files`, read ONCE under `base` and labelled `label + path`, so each clash's
 * patterns match in memory. A sheet that cannot be read (EACCES, a dangling link) is skipped like
 * an unwalkable root: the clash is still reported, never replaced by the read's own error.
 */
async function readLines(base: string, files: Iterable<string>, label = ''): Promise<Line[]> {
  const all: Line[] = [];
  for (const file of files) {
    const lines = await Bun.file(join(base, file))
      .text()
      .then((text) => text.split('\n'))
      .catch(() => []);
    lines.forEach((text, index) => {
      all.push({ at: `${label}${file}:${index + 1}`, file, text });
    });
  }
  return all;
}

const matching = (lines: readonly Line[], pattern: RegExp): Line[] =>
  lines.filter((line) => pattern.test(line.text));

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

/** The tokens' own lines, labelled from the package name so a checkout path never shows. */
async function tokenLines(root: string): Promise<Line[]> {
  let manifest: string;
  try {
    manifest = Bun.resolveSync('@ultimat3/ui/package.json', root);
  } catch {
    return [];
  }
  const dir = dirname(manifest);
  const tokens = join(dir, 'src', 'tokens');
  const files = [...new Bun.Glob('*.scss').scanSync({ cwd: tokens })].sort();
  return readLines(tokens, files, `@ultimat3/ui/${posixRelative(dir, tokens)}/`);
}

/** `_effects.scss`, `shared/effects` → `effects`: the module name a `@forward` names a file by. */
const moduleName = (path: string): string =>
  (path.split('/').at(-1) ?? '').replace(/\.s[ac]ss$/, '').replace(/^_/, '');

const FORWARD_TARGET = /^\s*@forward\s+['"]([^'"]+)['"]/;

/**
 * The tokens forward Sass refused: in the barrel that also defines the member, or forwards the
 * module that does. Of two barrels forwarding the tokens, the first was not always it, and the
 * fix edited a barrel whose build never failed. The first forward when none can be told apart.
 */
function clashingForward(
  forwards: readonly Line[],
  app: readonly Line[],
  lines: readonly Line[],
): Line | undefined {
  const definers = new Set(app.map((line) => line.file));
  const modules = new Set(app.map((line) => moduleName(line.file)));
  const forwardsDefiner = (file: string): boolean =>
    lines.some((line) => {
      const target = line.file === file ? FORWARD_TARGET.exec(line.text)?.[1] : undefined;
      return target !== undefined && modules.has(moduleName(target));
    });
  return (
    forwards.find((line) => definers.has(line.file) || forwardsDefiner(line.file)) ?? forwards[0]
  );
}

/** The edit at the clashing forward, or the rename when no one-line edit is safe. */
const forwardFix = (forward: Line, member: string, rename: string): string => {
  const edit = forwardEdit(forward.text, member);
  return edit === undefined
    ? `${rename}   # or edit ${forward.at}: keep ${member} out of that @forward — drop it from its show, or add hide before any with; \`@use\` takes no hide`
    : `edit ${forward.at} — ${edit}   # or ${rename}; \`@use\` takes no hide`;
};

/**
 * The partial Sass named, as the app's lines label it: `file:line`, and that line when it is an
 * `@forward` — the one Sass refused, so the one to edit.
 */
function locate(
  root: string,
  lines: readonly Line[],
  source: NonNullable<SassClash['source']>,
): { readonly file: string; readonly at: string; readonly forward?: Line } {
  const file = posixRelative(root, source.file);
  const at = `${file}:${String(source.line)}`;
  const line = lines.find((held) => held.at === at);
  return line !== undefined && FORWARD_TARGET.test(line.text)
    ? { file, at, forward: line }
    : { file, at };
}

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
  const lines = await readLines(root, appSheets(root));
  const tokens = await tokenLines(root);
  const forwards = matching(lines, FORWARD);
  const causes: string[] = [];
  const fixes: string[] = [];
  for (const clash of clashes) {
    const { kind, name, sheets: failed, via, source, own } = clash;
    const pattern = declaration(kind, name);
    const app = matching(lines, pattern);
    const framework = matching(tokens, pattern);
    const where = (lines: readonly Line[]): string =>
      lines.length === 0
        ? 'a module this build could not locate'
        : lines.map((l) => l.at).join(', ');
    const located = source === undefined ? undefined : locate(root, lines, source);
    const member = kind === 'variable' ? `$${name}` : name;
    const rename = `rename the app's ${kind} ${member}${app[0] === undefined ? '' : ` at ${app[0].at}`}`;
    const refused = `so Sass refuses each of the ${failed.length} stylesheet(s) that load it`;
    // Two of the app's own modules: the barrel forwarding both, as Sass named it or as resolved.
    // The forward Sass named wins unless that partial loads the tokens: a same-named token in a
    // package the barrel never forwards is not what clashed.
    const loadsTokens = forwards.some((line) => line.file === located?.file);
    const definers = new Set(app.map((line) => line.file));
    const barrel =
      via !== 'forward'
        ? undefined
        : located?.forward !== undefined && (!loadsTokens || framework.length === 0)
          ? located.forward
          : framework.length === 0
            ? clashingBarrelForward(lines, definers, member)
            : undefined;
    if (barrel !== undefined) {
      const both =
        own === true
          ? `${barrel.file} defines it beside the module it forwards (${barrel.at})`
          : `${barrel.file} forwards both (${barrel.at})`;
      causes.push(
        `the ${kind} \`${name}\` is defined by the app's own modules (${where(app)}), and ${both}, ${refused}`,
      );
      fixes.push(forwardFix(barrel, member, rename));
      continue;
    }
    const how =
      via === 'forward' ? 'one module forwards both' : 'two `@use … as *` load both into one sheet';
    const at = located === undefined ? '' : ` (Sass located it at ${located.at})`;
    causes.push(
      `the ${kind} \`${name}\` is defined by the app (${where(app)}) and by ${TOKENS} (${where(framework)}), and ${how}${at}, ${refused}`,
    );
    // Of the tokens forwards, one in the partial Sass named is the one it refused.
    const inPartial = forwards.filter((line) => line.file === located?.file);
    const forward = clashingForward(inPartial.length > 0 ? inPartial : forwards, app, lines);
    const [sheet] = failed;
    const user = located?.at ?? (sheet === undefined ? undefined : posixRelative(root, sheet));
    fixes.push(
      via === 'use' && user !== undefined
        ? `edit ${user} — load one of the two with a namespace, e.g. @use '${TOKENS}' as t;   # or ${rename}; \`@use\` takes no hide`
        : forward === undefined
          ? `grep -rnE '${pattern.source.replace(/'/g, "'\\''")}' apps packages   # then ${rename}`
          : forwardFix(forward, member, rename),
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
