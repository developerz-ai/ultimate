// Reads an app's fork of a shipped guard (`guards/app-<name>.ts`) against the shipped text and
// says whether it differs ONLY by exclusions: added `if (<path/specifier test>) continue|return;`
// lines and the string tables they read. Anything else — a changed line, other logic — is kept.

/** One exclusion as an allow row; `why` is the comment above it in the fork, when it has one. */
export interface ForkExclusion {
  readonly glob: string;
  readonly match?: string;
  readonly why?: string;
}

export type ForkVerdict =
  | { readonly kind: 'exclusions'; readonly rows: readonly ForkExclusion[] }
  | { readonly kind: 'keep'; readonly reason: string };

const COMMENT = /^(?:\/\/|\/\*|\*)/;
/** The guard's one-line description: an app that excludes a path usually says so there too. */
const SUMMARY = /^summary:/;

interface Line {
  readonly text: string;
  /** Index in the fork's raw lines, so the comment above it can be read back. */
  readonly raw: number;
}

function significant(source: string): Line[] {
  const lines = source.replaceAll('\r\n', '\n').split('\n');
  const kept: Line[] = [];
  for (let raw = 0; raw < lines.length; raw += 1) {
    const text = (lines[raw] ?? '').trim();
    if (text === '' || COMMENT.test(text)) continue;
    if (SUMMARY.test(text)) {
      // Biome wraps a long summary onto the line below its key.
      if (text === 'summary:') raw += 1;
      continue;
    }
    kept.push({ text, raw });
  }
  return kept;
}

const STRING = String.raw`'([^'\\]*)'|"([^"\\]*)"`;
const ID = String.raw`[A-Za-z_$][\w$]*`;
const TABLE = new RegExp(
  String.raw`^(?:export )?const (${ID})(?:\s*:\s*[^=]+?)? = (?:new Set(?:<[^>]*>)?\()?\[((?:\s*(?:${STRING})\s*,?)*)\s*\]\)?(?: as const)?;\s*`,
);
const SINGLE = new RegExp(String.raw`^(?:export )?const (${ID}) = (?:${STRING});\s*`);
const SKIP = /^if \((.+?)\) (?:continue|return);\s*/;
const PATH = String.raw`(?:${ID}\.)?path`;
const PATH_EQ = new RegExp(`^${PATH} === (?:${STRING})$`);
const PATH_IN = new RegExp(String.raw`^(${ID})\.(?:has|includes)\(${PATH}\)$`);
const PATH_UNDER = new RegExp(String.raw`^${PATH}\.startsWith\((?:${STRING})\)$`);
/** A compared value as written — `specifier`, `match[2]`, `file.source` — judged by `spelledAsWritten`. */
const REF = String.raw`${ID}(?:\[\d+\]|\.${ID})*`;
const VALUE_EQ = new RegExp(`^(${REF}) === (?:${STRING})$`);
const VALUE_IN = new RegExp(String.raw`^(${ID})\.(?:has|includes)\((${REF})\)$`);
/** A capture read off a regex match — `match[2]` — never a file-level field like `file.source`. */
const CAPTURE = new RegExp(String.raw`^(${ID})\[\d+\]$`);
const escapeRegex = (text: string): string =>
  text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);

/** Whether the rule binds `root` to a regex match over the text: `for (const match of text.matchAll(…))`. */
function boundToMatch(root: string, sources: readonly string[]): boolean {
  const name = escapeRegex(root);
  const loop = new RegExp(String.raw`\bfor \((?:const|let) ${name} of [^;\n]*\.matchAll\(`);
  const exec = new RegExp(String.raw`\b(?:const|let) ${name}\s*=\s*[^;\n]*\.(?:exec|match)\(`);
  return sources.some((source) => loop.test(source) || exec.test(source));
}

/**
 * Whether `ref` is a token the source line spells: a capture of a regex match the rule runs over
 * the text, or a name bound to one (`const specifier = match[2] ?? '';`). An allow row's `match` is
 * a whole token on the line, so a derived value — `packageOf(match[2])` is `three` for
 * `three/webgpu` — or a file-level read — `file.source` — is no row: the fork's skip and the row
 * would excuse different findings.
 */
function spelledAsWritten(ref: string, sources: readonly string[]): boolean {
  const capture = (read: string): boolean => {
    const root = CAPTURE.exec(read)?.[1];
    return root !== undefined && boundToMatch(root, sources);
  };
  if (capture(ref)) return true;
  const binding = new RegExp(
    String.raw`\bconst ${escapeRegex(ref)}\s*=\s*(${ID}\[\d+\])(?:\s*\?\?\s*(?:''|""))?\s*;`,
  );
  return sources.some((source) => {
    const bound = binding.exec(source)?.[1];
    return bound !== undefined && capture(bound);
  });
}

/**
 * A path as a glob that matches exactly it: `posts/[id]/` is a route directory, and unescaped its
 * `[id]` is a character class matching `posts/i/` — a row that covers no file and is dropped as stale.
 */
const escapeGlob = (path: string): string => path.replaceAll(/[*?[\]{}!\\]/g, String.raw`\$&`);

const strings = (list: string): string[] =>
  [...list.matchAll(new RegExp(STRING, 'g'))].map((found) => found[1] ?? found[2] ?? '');
const literal = (found: RegExpExecArray, from: number): string =>
  found[from] ?? found[from + 1] ?? '';
const shown = (text: string): string => (text.length > 80 ? `${text.slice(0, 77)}…` : text);

/** The `//` comment block directly above raw line `at`, as one sentence. */
function commentAbove(raw: readonly string[], at: number): string | undefined {
  const said: string[] = [];
  for (let index = at - 1; index >= 0; index -= 1) {
    const line = (raw[index] ?? '').trim();
    if (!line.startsWith('//')) break;
    said.unshift(line.replace(/^\/\/\s*/, ''));
  }
  const why = said.join(' ').trim();
  return why === '' ? undefined : why;
}

/** One `if (…)`'s condition as globs × matches, or why it is not an exclusion. */
function condition(
  cond: string,
  tables: ReadonlyMap<string, readonly string[]>,
  sources: readonly string[],
): { readonly globs: string[]; readonly matches: (string | undefined)[] } | string {
  let globs: string[] | undefined;
  let matches: string[] | undefined;
  for (const term of cond.split('&&').map((part) => part.trim())) {
    const eq = PATH_EQ.exec(term);
    const within = PATH_IN.exec(term);
    const under = PATH_UNDER.exec(term);
    const value = VALUE_EQ.exec(term);
    const valueIn = VALUE_IN.exec(term);
    const paths =
      eq !== null
        ? [escapeGlob(literal(eq, 1))]
        : within !== null
          ? tables.get(within[1] ?? '')?.map(escapeGlob)
          : under?.[0] !== undefined && literal(under, 1).endsWith('/')
            ? [`${escapeGlob(literal(under, 1))}**`]
            : undefined;
    if (paths !== undefined) {
      if (globs !== undefined) return `tests the path twice (\`${shown(cond)}\`)`;
      globs = [...paths];
      continue;
    }
    const values =
      value !== null
        ? [literal(value, 2)]
        : valueIn !== null
          ? tables.get(valueIn[1] ?? '')
          : undefined;
    if (values === undefined || matches !== undefined) {
      return `has a condition that is not a path or specifier test (\`${shown(term)}\`)`;
    }
    const ref = value?.[1] ?? valueIn?.[2] ?? '';
    if (!spelledAsWritten(ref, sources)) {
      return `compares \`${shown(ref)}\`, not a capture read off the source line, where an allow row's "match" reads the source line as written (\`${shown(term)}\`)`;
    }
    if (values.some((one) => one.trim() === '')) {
      return `excludes an empty capture, which no allow row's "match" can name (\`${shown(term)}\`)`;
    }
    matches = [...values];
  }
  if (globs === undefined) return `excludes by something other than a path (\`${shown(cond)}\`)`;
  return { globs, matches: matches ?? [undefined] };
}

/** The fork against one shipped form. */
export function classifyFork(shipped: string, fork: string): ForkVerdict {
  const raw = fork.replaceAll('\r\n', '\n').split('\n');
  const base = significant(shipped);
  const added: Line[] = [];
  let next = 0;
  for (const line of significant(fork)) {
    if (line.text === base[next]?.text) next += 1;
    else added.push(line);
  }
  const lost = base[next];
  if (lost !== undefined) {
    return {
      kind: 'keep',
      reason: `it changes or removes a line of the shipped rule (\`${shown(lost.text)}\`), which no allow row can restate`,
    };
  }
  const tables = new Map<string, readonly string[]>();
  const rows: ForkExclusion[] = [];
  // Runs of added lines, joined: a table or a condition may be wrapped over several.
  let index = 0;
  while (index < added.length) {
    const first = added[index] as Line;
    let text = '';
    let consumed = 0;
    let read: 'table' | 'skip' | undefined;
    for (let end = index; end < added.length && read === undefined; end += 1) {
      text = `${text} ${(added[end] as Line).text}`.trim();
      consumed = end - index + 1;
      const table = TABLE.exec(text);
      const single = SINGLE.exec(text);
      const skip = SKIP.exec(text);
      if (table !== null && table[0].length === text.length) {
        tables.set(table[1] ?? '', strings(table[2] ?? ''));
        read = 'table';
      } else if (single !== null && single[0].length === text.length) {
        tables.set(single[1] ?? '', [literal(single, 2)]);
        read = 'table';
      } else if (skip !== null && skip[0].length === text.length) {
        const parsed = condition(skip[1] ?? '', tables, [shipped, fork]);
        if (typeof parsed === 'string') return { kind: 'keep', reason: `an added line ${parsed}` };
        const why = commentAbove(raw, first.raw);
        for (const glob of parsed.globs) {
          for (const match of parsed.matches) {
            rows.push({
              glob,
              ...(match === undefined ? {} : { match }),
              ...(why === undefined ? {} : { why }),
            });
          }
        }
        read = 'skip';
      }
    }
    if (read === undefined) {
      return {
        kind: 'keep',
        reason: `it adds logic that is not a path or specifier exclusion (\`${shown(first.text)}\`)`,
      };
    }
    index += consumed;
  }
  return { kind: 'exclusions', rows };
}
