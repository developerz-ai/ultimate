// `guards/shipped.json`'s `allow`: the exceptions an app states to a shipped guard instead of
// forking it. A row is a path glob, a reason and an optional `match`; a finding inside the glob is
// dropped and counted. A row with no reason is refused, and one matching no file is stale.

// why: Bun ships no directory walk that prunes a tree before descending into it.
import type { Dirent } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
// why: Bun ships no path joiner; a finding's file sits under the app root.
import { join } from 'node:path';
import { errorDocsUrl, isJsonObject } from '@ultimat3/core';
import type { Finding } from './output';

/** The key inside `guards/shipped.json`, and the file, named once (the leaf imports nothing of it). */
export const SHIPPED_ALLOW_FIELD = 'allow';
const CONFIG = 'guards/shipped.json';

export interface AllowRow {
  /** App-root-relative, POSIX: the files the exception covers. */
  readonly glob: string;
  /** Why the rule does not apply there. Required: an exception with no reason is a hole. */
  readonly why: string;
  /** Narrows the row to findings whose named source line holds this text as a whole token. */
  readonly match?: string;
}
export type ShippedAllow = Readonly<Record<string, readonly AllowRow[]>>;

const ROW_KEYS: readonly string[] = ['glob', 'why', 'match'];
const filled = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '';

/** A segment that names one directory or file: no wildcard, class or alternation left unescaped. */
const literalSegment = (segment: string): boolean =>
  segment !== '' && !/[*?[\]{}!]/.test(segment.replaceAll(/\\./g, ''));

function rowProblem(row: unknown): string | undefined {
  if (!isJsonObject(row)) return 'is not an object { "glob", "why" }';
  const extra = Object.keys(row).find((key) => !ROW_KEYS.includes(key));
  if (extra !== undefined) return `carries ${JSON.stringify(extra)}, not "glob", "why" or "match"`;
  if (!filled(row['glob'])) return 'names no "glob", so it covers no file';
  if (row['glob'].startsWith('/') || row['glob'].split('/').includes('..')) {
    return `has a "glob" outside the app root (${JSON.stringify(row['glob'])})`;
  }
  if (!row['glob'].split('/').some(literalSegment)) {
    return `has a "glob" naming no directory or file (${JSON.stringify(row['glob'])}): it would excuse the guard everywhere`;
  }
  if (!filled(row['why'])) return 'states no "why" — an exception with no reason is a hole';
  if (row['match'] !== undefined && !filled(row['match'])) return 'has an empty "match"';
  return undefined;
}

/** The `allow` value of a parsed config: the rows that read, and each one that does not. */
export function parseAllow(
  raw: unknown,
  names: readonly string[],
): { readonly allow: ShippedAllow; readonly problems: readonly string[] } {
  if (raw === undefined) return { allow: {}, problems: [] };
  if (!isJsonObject(raw)) {
    return { allow: {}, problems: [`"${SHIPPED_ALLOW_FIELD}" is not an object of guard → rows`] };
  }
  const allow: Record<string, AllowRow[]> = {};
  const problems: string[] = [];
  for (const [name, rows] of Object.entries(raw)) {
    if (!names.includes(name)) {
      problems.push(`"${SHIPPED_ALLOW_FIELD}" names ${JSON.stringify(name)}, not a shipped guard`);
      continue;
    }
    if (!Array.isArray(rows)) {
      problems.push(`"${SHIPPED_ALLOW_FIELD}" gives ${name} no list of rows`);
      continue;
    }
    const read: AllowRow[] = [];
    (rows as readonly unknown[]).forEach((row, index) => {
      const problem = rowProblem(row);
      if (problem !== undefined || !isJsonObject(row)) {
        problems.push(`${name} row ${String(index + 1)} ${problem ?? ''}`.trim());
        return;
      }
      const match = row['match'];
      read.push({
        glob: String(row['glob']),
        why: String(row['why']),
        ...(typeof match === 'string' ? { match } : {}),
      });
    });
    if (read.length > 0) allow[name] = read;
  }
  return { allow, problems };
}

/**
 * The 1-based line of `configText` that holds every needle — where a fix sends the edit. The
 * first line when none does: the file is still the place, and a fix never names a line it lacks.
 */
export function configLine(configText: string, ...needles: readonly string[]): number {
  const index = configText.split('\n').findIndex((line) => needles.every((n) => line.includes(n)));
  return index === -1 ? 1 : index + 1;
}

/** A malformed row: red, because a row the gate cannot read hides nothing or hides too much. */
export function allowInvalidFindings(
  problems: readonly string[],
  configText: string,
): readonly Finding[] {
  const line = String(configLine(configText, `"${SHIPPED_ALLOW_FIELD}"`));
  return problems.map((problem) => ({
    code: 'X_GUARD_ALLOW_INVALID',
    cause: `${CONFIG} holds an allow row the gate cannot read, so the exception it means is not applied: ${problem}`,
    fix: `edit ${CONFIG}:${line} — write the row as "${SHIPPED_ALLOW_FIELD}": { "<guard>": [{ "glob": "<path glob>", "why": "<reason>" }] }; then x verify --only boundaries --json`,
    docs: errorDocsUrl('X_GUARD_ALLOW_INVALID'),
    at: CONFIG,
  }));
}

/** Trees that are never the app's source: pruned BEFORE descent, never walked and filtered. */
const NOT_SOURCE = new Set(['node_modules', '.git', '.x']);

/** A glob character no backslash escapes: a segment holding one is matched, not named. */
const GLOB_CHAR = /(?<!\\)[*?[\]{}!]/;
const unescapeGlob = (segment: string): string => segment.replaceAll(/\\(.)/g, '$1');

/**
 * Every file under `prefix` (app-root-relative, `''` for the root), as POSIX paths, walked ONCE
 * however many rows share it — a glob per row walked the tree per row, `node_modules` included.
 */
async function sourceInventory(root: string, prefix: string): Promise<readonly string[]> {
  const files: string[] = [];
  const walk = async (dir: string, under: string): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      // An unreadable directory holds nothing a row can name; the walk goes on.
      return;
    }
    for (const entry of entries) {
      const path = `${under}${entry.name}`;
      if (!entry.isDirectory()) files.push(path);
      else if (!NOT_SOURCE.has(entry.name)) await walk(join(dir, entry.name), `${path}/`);
    }
  };
  await walk(join(root, prefix), prefix === '' ? '' : `${prefix}/`);
  return files;
}

/**
 * Whether a row's glob matches a source file. A glob naming one path is one `stat`; any other is
 * matched against a walk of its literal directory prefix only — `apps/web/**` never reads `dist/`.
 */
async function rowMatches(
  root: string,
  glob: string,
  walks: Map<string, Promise<readonly string[]>>,
): Promise<boolean> {
  const segments = glob.split('/');
  const wild = segments.findIndex((segment) => GLOB_CHAR.test(segment));
  const literal = (wild === -1 ? segments : segments.slice(0, wild)).map(unescapeGlob);
  // Installed and generated trees are never the app's source, however a row names them.
  if (literal.some((segment) => NOT_SOURCE.has(segment))) return false;
  if (wild === -1) {
    try {
      return (await stat(join(root, ...literal))).isFile();
    } catch {
      return false;
    }
  }
  const prefix = literal.join('/');
  let walk = walks.get(prefix);
  if (walk === undefined) {
    walk = sourceInventory(root, prefix);
    walks.set(prefix, walk);
  }
  const matcher = new Bun.Glob(glob);
  return (await walk).some((path) => matcher.match(path));
}

/** A row whose glob matches no file: the code it excused moved or is gone, and it excuses nothing. */
export async function allowStaleFindings(
  root: string,
  allow: ShippedAllow,
  configText: string,
): Promise<readonly Finding[]> {
  const findings: Finding[] = [];
  const walks = new Map<string, Promise<readonly string[]>>();
  for (const [name, rows] of Object.entries(allow)) {
    for (const row of rows) {
      if (await rowMatches(root, row.glob, walks)) continue;
      findings.push({
        code: 'X_GUARD_ALLOW_STALE',
        cause: `${CONFIG} allows ${name} in ${JSON.stringify(row.glob)}, which matches no file in this app: the exception covers nothing, and the file it was written for may have moved to where ${name} gates it again`,
        fix: `edit ${CONFIG}:${String(configLine(configText, '"glob"', JSON.stringify(row.glob)))} — delete the ${name} allow row with "glob": ${JSON.stringify(row.glob)}, or point its glob at the file's new path; then x verify --only boundaries --json`,
        docs: errorDocsUrl('X_GUARD_ALLOW_STALE'),
        at: CONFIG,
      });
    }
  }
  return findings;
}

/** `apps/web/a.ts:12:3` → the path and the 1-based line, when the finding names one. */
export function locationOf(at: string | undefined): { path: string; line?: number } | undefined {
  if (at === undefined || at === '') return undefined;
  const found = /^(.*?)(?::(\d+))?(?::\d+)?$/.exec(at);
  const path = found?.[1] ?? at;
  const line = found?.[2] === undefined ? undefined : Number(found[2]);
  return line === undefined ? { path } : { path, line };
}

/** The text of a file's 1-based line, or `undefined` when there is no such line. */
export type LineReader = (path: string, line: number) => Promise<string | undefined>;

/** Reads each file once per run, from the app root. */
export function lineReader(root: string): LineReader {
  const files = new Map<string, Promise<readonly string[] | undefined>>();
  return async (path, line) => {
    let lines = files.get(path);
    if (lines === undefined) {
      const file = Bun.file(join(root, path));
      lines = file
        .exists()
        .then(async (there) => (there ? (await file.text()).split('\n') : undefined));
      files.set(path, lines);
    }
    return (await lines)?.[line - 1];
  };
}

/** A character an import specifier, a path or an identifier is spelled with. */
const TOKEN_CHAR = /[\w$@/.-]/;

/**
 * Whether `line` holds `word` WHOLE — not as part of a longer specifier or name, so `react` is
 * found in `from 'react'` and never in `'react-dom'`, `'react/jsx-runtime'` or `reactive`.
 */
export function holdsToken(line: string, word: string): boolean {
  // `indexOf('')` answers past every start, up to the line's end, so the scan below would never end.
  if (word === '') return false;
  for (let at = line.indexOf(word); at !== -1; at = line.indexOf(word, at + 1)) {
    const before = line[at - 1];
    const after = line[at + word.length];
    if (
      (before === undefined || !TOKEN_CHAR.test(before)) &&
      (after === undefined || !TOKEN_CHAR.test(after))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * The one filter every shipped guard's findings pass: a finding at a file inside a row's glob —
 * and, when the row has a `match`, whose source line holds it whole — is dropped and counted.
 * A finding that names no file is never dropped: nothing says it is inside the exception.
 */
export async function dropAllowed(
  findings: readonly Finding[],
  rows: readonly AllowRow[] | undefined,
  read: LineReader,
): Promise<{ readonly kept: readonly Finding[]; readonly allowed: number }> {
  if (rows === undefined || rows.length === 0) return { kept: findings, allowed: 0 };
  const globs = rows.map((row) => ({ row, glob: new Bun.Glob(row.glob) }));
  const kept: Finding[] = [];
  for (const finding of findings) {
    const where = locationOf(finding.at);
    let excused = false;
    for (const { row, glob } of where === undefined ? [] : globs) {
      if (where === undefined || !glob.match(where.path)) continue;
      if (row.match === undefined) excused = true;
      else {
        const line = where.line === undefined ? undefined : await read(where.path, where.line);
        excused = line !== undefined && holdsToken(line, row.match);
      }
      if (excused) break;
    }
    if (!excused) kept.push(finding);
  }
  return { kept, allowed: findings.length - kept.length };
}
