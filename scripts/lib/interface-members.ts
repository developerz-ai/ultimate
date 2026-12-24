// The member names of one TypeScript interface, read from its source, `extends` followed through
// relative imports. Text, never an import of the package: a guard still loads while a package is
// mid-edit. What it cannot follow it NAMES (`unresolved`), so a caller never judges against a list
// that is quietly short.

// why: Bun exposes no path primitive, and a relative import resolves against its importing file.
import { posix } from 'node:path';
import { maskLiterals, stripComments } from '../../packages/core/src/source-mask';

export interface InterfaceMembers {
  readonly members: ReadonlySet<string>;
  /** `<file>#<name>` of every interface in the chain that could not be read. */
  readonly unresolved: readonly string[];
}

/** The text of a repo-relative file, `undefined` when there is none. */
export type ReadSource = (file: string) => Promise<string | undefined>;

interface Declared {
  readonly own: readonly string[];
  readonly parents: readonly string[];
}

/** TypeScript's own parents whose members are symbols alone: nothing a call can name. */
const SYMBOLS_ONLY: ReadonlySet<string> = new Set(['Disposable', 'AsyncDisposable']);

const MEMBER = /^\s*(?:readonly\s+|[gs]et\s+(?=[\w$]))?([A-Za-z_$][\w$]*)\s*\??\s*[:(<]/;

/**
 * What follows the interface's name, up to its body: the header with every `<…>` left out, and
 * where the body's `{` is. A `=>` inside a type argument closes no angle bracket.
 */
function headerOf(masked: string, from: number): { readonly text: string; readonly open: number } {
  let angles = 0;
  let text = '';
  for (let at = from; at < masked.length; at += 1) {
    const ch = masked[at] ?? '';
    if (ch === '<') angles += 1;
    else if (ch === '>' && masked[at - 1] !== '=') angles -= 1;
    else if (angles === 0) {
      if (ch === '{') return { text, open: at };
      text += ch;
    }
  }
  return { text, open: -1 };
}

/** The body's own statements, `;` at depth one; `undefined` when the body never closes. */
function statementsOf(masked: string, open: number): readonly string[] | undefined {
  const parts: string[] = [];
  let depth = 0;
  let start = open + 1;
  for (let at = open; at < masked.length; at += 1) {
    const ch = masked[at] ?? '';
    if ('([{'.includes(ch)) depth += 1;
    else if (')]}'.includes(ch)) {
      depth -= 1;
      if (depth === 0) return [...parts, masked.slice(start, at)];
    } else if (ch === ';' && depth === 1) {
      parts.push(masked.slice(start, at));
      start = at + 1;
    }
  }
  return undefined;
}

/** One interface as this source declares it; `undefined` when it does not, or never closes. */
export function declaredInterface(source: string, name: string): Declared | undefined {
  const masked = maskLiterals(source);
  const head = new RegExp(`(?<![.\\w$])interface\\s+${RegExp.escape(name)}(?![\\w$])`).exec(masked);
  if (head === null) return undefined;
  const header = headerOf(masked, head.index + head[0].length);
  const statements = header.open < 0 ? undefined : statementsOf(masked, header.open);
  if (statements === undefined) return undefined;
  return {
    own: statements
      .map((statement) => MEMBER.exec(statement)?.[1])
      .filter((member) => member !== undefined),
    parents: header.text
      .replace(/^\s*extends\b/, '')
      .split(',')
      .map((parent) => parent.trim())
      .filter((parent) => parent !== ''),
  };
}

/** The repo-relative module `name` is imported from, and its name there. Relative imports only. */
function importedFrom(
  source: string,
  file: string,
  name: string,
): readonly [string, string] | undefined {
  const masked = maskLiterals(source);
  for (const match of stripComments(source).matchAll(
    /\bimport\s+(?:type\s+)?\{([^}]*)\}\s*from\s*'(\.[^']*)'/g,
  )) {
    if (masked[match.index] === ' ') continue; // Source this file emits, inside a string.
    for (const raw of (match[1] ?? '').split(',')) {
      const [original, local] = raw
        .trim()
        .replace(/^type\s+/, '')
        .split(/\s+as\s+/);
      if (original === undefined || (local ?? original) !== name) continue;
      return [`${posix.join(posix.dirname(file), match[2] ?? '')}.ts`, original];
    }
  }
  return undefined;
}

/** Every member `name` has, its own and each parent's. */
export async function interfaceMembers(
  read: ReadSource,
  file: string,
  name: string,
): Promise<InterfaceMembers> {
  const members = new Set<string>();
  const unresolved: string[] = [];
  const seen = new Set<string>();
  const visit = async (at: string, wanted: string): Promise<void> => {
    const key = `${at}#${wanted}`;
    if (seen.has(key)) return;
    seen.add(key);
    const source = await read(at);
    const declared = source === undefined ? undefined : declaredInterface(source, wanted);
    if (source === undefined || declared === undefined) {
      const moved = source === undefined ? undefined : importedFrom(source, at, wanted);
      if (moved === undefined) unresolved.push(key);
      else await visit(...moved);
      return;
    }
    for (const member of declared.own) members.add(member);
    for (const parent of declared.parents) {
      if (!SYMBOLS_ONLY.has(parent)) await visit(at, parent);
    }
  };
  await visit(file, name);
  return { members, unresolved };
}
