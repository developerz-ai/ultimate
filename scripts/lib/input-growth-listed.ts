// Which modules read a stranger's text, asked of the source: so a reader nobody put in the table is
// found the day it is written. Two shapes, both mechanical —
//
//   an exported function that takes text and is NAMED for reading it (`parseRange(header: string)`),
//   a module that takes a header, a query parameter or a form off a request and runs a regex with
//   an unbounded repeat of its own.
//
// What it cannot see: a reader with another name and no request in sight (`looksLikeSpam(body)`).

import { regexSites } from './input-growth-regex';
import type { InputRow } from './input-growth-row';
import { isDeclaration, isTestPath, lineOf } from './source-scan';

export interface ReaderFile {
  readonly path: string;
  readonly source: string;
  /** Comments blanked, strings kept. */
  readonly stripped: string;
  /** Comments and strings blanked. */
  readonly masked: string;
}

export interface Reader {
  /** `packages/<pkg>/src/<file>.ts#<export>`, or the file alone for a request read in place. */
  readonly id: string;
  readonly at: string;
  readonly why: string;
}

/** Packages that read the author's own files, at a terminal or in a test: nobody else's text. */
const OWN_TEXT_PACKAGES = new Set(['create-ultimate', 'effects', 'manifest', 'testing']);
/** Reads the author's source nearly everywhere, and serves the app: only a request is a stranger's. */
const SERVES_TOO = 'cli';
/** Source it writes into an app, which that app's own checks read. */
const TEMPLATES = 'packages/cli/src/templates/';

const READS =
  'parse|decode|sniff|probe|negotiate|highlight|tokeni[sz]e|unescape|unquote|unfold|normali[sz]e';
/** `tryDecodeX`: the same words, each with a capital. */
const TRIES = READS.replace(/(?<=^|\|)[a-z]/g, (first) => first.toUpperCase());
/** Up to and with the `(` its parameters open at. */
const READER = new RegExp(
  `^export (?:async )?(?:function\\*? |const )((?:${READS}|try(?:${TRIES}))[A-Z]?\\w*)` +
    '(?: = (?:async )?)?(?:<[^>\\n]*>)?\\(',
  'gm',
);
const PARAMETER = /^\s*(\w+)\??:\s*([^=]+)/;
const TEXT = /^(?:string|Uint8Array)(?: \| (?:string|Uint8Array|null|undefined))*$/;
/** A parameter named for one of these is a name the program chose, not a text it was sent. */
const OWN_NAME =
  /^(?:path|file|root|name|entity|entityName|actionName|job|subject|prefix|provider)$/;

const REQUEST_READ =
  /\bheaders\s*\.get\(|\bgetSetCookie\(|\.searchParams\b|\.formData\(\)|\bctx\.url\b/;
/** `*`, `+` or `{n,}` with no class, escape or literal in the way of reading it as one. */
const UNBOUNDED = /[*+]|\{\d+,\}/;

const packageOf = (path: string): string | undefined => /^packages\/([^/]+)\/src\//.exec(path)?.[1];

const scannable = ({ path }: ReaderFile): boolean => {
  const pkg = packageOf(path);
  if (pkg === undefined || OWN_TEXT_PACKAGES.has(pkg) || path.startsWith(TEMPLATES)) return false;
  return !isTestPath(path) && !isDeclaration(path) && !/-fixture\.tsx?$/.test(path);
};

const repeats = (source: string): boolean =>
  UNBOUNDED.test(source.replace(/\\.|\[(?:\\.|[^\]\\])*\]/g, 'x'));

/** Each `name: type` of the parameter list opening at `open`; a destructured one is no text. */
function parametersAt(masked: string, open: number): readonly (readonly [string, string])[] {
  const found: [string, string][] = [];
  let depth = 0;
  let start = open + 1;
  for (let at = open; at < masked.length; at += 1) {
    const char = masked[at] ?? '';
    if ('([{<'.includes(char)) depth += 1;
    else if (')]}'.includes(char) || (char === '>' && masked[at - 1] !== '=')) depth -= 1;
    if (depth > 1 || (depth === 1 && char !== ',')) continue;
    const [, name, type] = PARAMETER.exec(masked.slice(start, at)) ?? [];
    if (name !== undefined && type !== undefined) found.push([name, type.trim()]);
    if (depth === 0) break;
    start = at + 1;
  }
  return found;
}

/** Every reader in `files`, in path order. */
export function readersIn(files: readonly ReaderFile[]): readonly Reader[] {
  const found: Reader[] = [];
  for (const file of files) {
    if (!scannable(file)) continue;
    const named = packageOf(file.path) === SERVES_TOO ? [] : file.masked.matchAll(READER);
    for (const match of named) {
      const [header, name = ''] = match;
      const text = parametersAt(file.masked, match.index + header.length - 1).find(
        ([parameter, type]) => TEXT.test(type) && !OWN_NAME.test(parameter),
      );
      if (text === undefined) continue;
      found.push({
        id: `${file.path}#${name}`,
        at: `${file.path}:${String(lineOf(file.source, match.index))}`,
        why: `${name}(${text.join(': ')}) is exported and named for reading text`,
      });
    }
    if (!REQUEST_READ.test(file.masked)) continue;
    const site = regexSites(file.stripped).find(({ source }) => repeats(source));
    if (site === undefined) continue;
    found.push({
      id: file.path,
      at: `${file.path}:${String(lineOf(file.source, site.index))}`,
      why: `it reads a request and runs /${site.source}/, whose repeat has no bound`,
    });
  }
  return found;
}

/** Whether some row, or the table of readers of our own text, holds this one. */
export function listed(
  reader: Reader,
  rows: readonly InputRow[],
  ownText: Readonly<Record<string, string>>,
): boolean {
  if (Object.hasOwn(ownText, reader.id)) return true;
  return rows.some(({ reads, also = [] }) =>
    [...reads, ...also].some((read) =>
      reader.id.includes('#') ? read === reader.id : read.split('#')[0] === reader.id,
    ),
  );
}
