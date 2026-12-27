// The `internal-href` guard `x new` ships, REPORT ONLY: a literal internal link goes to a route
// `x.manifest.json` registers — a renamed page otherwise leaves every link to it a 404 the gate never
// sees. Promoted from two apps' guards of the name; the one that was a locale convention is not this.

import { guardCode } from './guard';
import { internalHrefTest } from './guard-internal-href-test';
import { TS_BLANK_SOURCE } from './guard-raw-motion-ts-scan';
import type { GeneratedFile } from './naming';

/** Derived from the guard's name, never a literal: an `X_*` literal here is a FRAMEWORK code. */
const NAME = 'internal-href';
const CODE = guardCode(NAME);

const source =
  (): string => `// internal-href: every literal internal link a page renders goes to a route the app registers.
// \`x verify\` discovers every file in \`guards/\` and runs its \`guard\` inside the \`boundaries\`
// step — nothing registers this file, so nothing can forget to. A shipped.json "off" row drops it.
//
// Why: a literal \`href="/projects/new"\` no route answers is a 404 nothing else in the gate notices
// — the link renders, the page test passes, the reader clicks into nothing. The registry is
// \`x.manifest.json\`, generated from the route files themselves, so a renamed page reports every
// link to its old path. Read: JSX \`href="…"\`, \`href={'…'}\`, \`href={\`…\`}\` and an object's
// \`href: '…'\`, in the rendered surfaces and every package's src; a locale prefix the manifest
// lists is stripped. A \`\${…}\` is a value nobody can read here, and it may hold a slash: a link is
// reported only when no value would make it a route's. Not a page, never read: the framework's
// \`/_x\`, \`/api\`, \`/mcp\`, the probes, \`/.well-known\`, an API mount's prefix, and a path naming a
// file (\`/robots.txt\`). No \`x.manifest.json\`: nothing to judge against, so nothing is reported.
// REPORT ONLY (\`severity: 'warning'\`): listed, never red.

import type { Finding, Guard, GuardSources } from '@ultimat3/cli';

/** The app owns the codes its own conventions raise — this one is named for the guard. */
const CODE = '${CODE}';

export interface ScriptFile {
  /** App-root-relative POSIX path, so the finding names the file an author opens. */
  readonly path: string;
  readonly source: string;
}

/** What the manifest says is reachable: page patterns, locale prefixes, API mount prefixes. */
export interface Registry {
  readonly routes: readonly string[];
  readonly locales: readonly string[];
  readonly mounts: readonly string[];
}

${TS_BLANK_SOURCE}
/** Paths the framework serves that are not pages: its tools, the API and MCP surfaces, the probes. */
const SERVED = /^\\/(?:_x|api|mcp|\\.well-known)(?:\\/|$)|^\\/(?:healthz|readyz)$/;

/** The balanced \`{…}\` whose opener sits at \`open\`, without its braces; \`undefined\` if unclosed. */
function groupAt(text: string, open: number): string | undefined {
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    if (text[index] === '{') depth += 1;
    else if (text[index] === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(open + 1, index);
    }
  }
  return undefined;
}

/** What \`opaque\` leaves of an interpolation: text no reader of the source knows. */
// biome-ignore lint/suspicious/noTemplateCurlyInString: the text itself, never evaluated here
const VALUE = '\${…}';

/**
 * Each \`\${…}\` as one opaque \`\${…}\`: the \`?.\`, \`/\` or \`}\` inside it is code, never the path's
 * own. The cursor only moves forward, and an unclosed one ends the walk.
 */
function opaque(value: string): string {
  let out = '';
  let from = 0;
  for (;;) {
    const open = value.indexOf('\${', from);
    const code = open === -1 ? undefined : groupAt(value, open + 1);
    if (code === undefined) return out + value.slice(from);
    out += value.slice(from, open) + VALUE;
    from = open + code.length + 3;
  }
}

/**
 * A literal internal path, minus query, fragment and locale prefix, each interpolation as \`\${…}\`;
 * \`undefined\` when it is none.
 */
export function internalPath(value: string, locales: readonly string[]): string | undefined {
  if (!value.startsWith('/') || value.startsWith('//')) return undefined;
  const path = opaque(value).split(/[?#]/, 1)[0] ?? value;
  const [, first, ...rest] = path.split('/');
  if (first !== undefined && locales.includes(first)) return \`/\${rest.join('/')}\`;
  return path;
}

/** Whether a pattern's segment may be a text this test accepts: a \`:param\` is any text. */
const may = (segment: string | undefined, accepts: (text: string) => boolean): boolean =>
  segment !== undefined && (segment.startsWith(':') || accepts(segment));

/** Whether one text holds every part in order, none over another: the first opens it, the last ends it. */
function holds(text: string, parts: readonly string[]): boolean {
  const last = parts.at(-1) ?? '';
  let from = 0;
  for (const [index, part] of parts.slice(0, -1).entries()) {
    const found = index === 0 ? (text.startsWith(part) ? 0 : -1) : text.indexOf(part, from);
    if (found === -1) return false;
    from = found + part.length;
  }
  return text.length >= from + last.length && text.endsWith(last);
}

/**
 * Whether a route pattern (\`/posts/:id\`) may answer a path. A last \`*rest\` segment answers zero or
 * more segments, as \`compilePattern\` in \`@ultimat3/render\` does. A value fills one segment or
 * several, the literal around it kept: \`/banks/\${key}\` is \`/banks/:country/:slug\` when the key
 * holds a slash, and \`/projetcs-\${slug}\` is never \`/home\`.
 */
export function answers(pattern: string, path: string): boolean {
  const all = pattern.split('/').filter(Boolean);
  const catchAll = all.at(-1)?.startsWith('*') === true;
  const want = catchAll ? all.slice(0, -1) : all;
  const have = path.split('/').filter(Boolean);
  // Every place in the pattern the link may have reached, one link segment at a time.
  let reached: ReadonlySet<number> = new Set([0]);
  for (const [index, own] of have.entries()) {
    const next = new Set<number>();
    const parts = own.split(VALUE);
    const head = parts[0] ?? '';
    const tail = parts.length === 1 ? undefined : parts.at(-1);
    for (const at of reached) {
      if (at === want.length) {
        // Past the pattern: a catch-all takes the rest, and a value that ends a link may be empty.
        if (catchAll || (own === VALUE && index === have.length - 1)) next.add(at);
      } else if (tail === undefined) {
        if (may(want[at], (text) => text === own)) next.add(at + 1);
      } else if (may(want[at], (text) => text.startsWith(head))) {
        for (let end = at; end < want.length; end += 1) {
          // Within one segment every literal stands beside the others: \`/aa\${x}aa\` is never \`/aaa\`.
          const ends = (text: string): boolean =>
            end === at ? holds(text, parts) : text.endsWith(tail);
          if (may(want[end], ends)) next.add(end + 1);
        }
      }
    }
    reached = next;
  }
  return reached.has(want.length);
}

/** Whether a path is something the server answers that is not a page in the registry. */
const notAPage = (path: string, mounts: readonly string[]): boolean =>
  SERVED.test(path) ||
  /\\.[a-z0-9]+$/i.test(path.split('/').at(-1) ?? '') ||
  mounts.some((prefix) => path === prefix || path.startsWith(\`\${prefix}/\`));

/**
 * JSX \`href="/x"\`, \`href={'/x'}\`, a template in braces, and an object a component renders
 * as a link, \`{ href: '/x', label }\`. The string must BE the value: \`'/posts/' + id\` renders \`/posts/7\`, never
 * \`/posts/\`. One pattern with no run past the next quote, so an unclosed one costs its own line.
 */
const LINK =
  /(?<![\\w-])href\\s*=\\s*(?:"([^"\\n]*)"(?!\\s*\\+)|'([^'\\n]*)'(?!\\s*\\+)|\\{\\s*(['"\`])([^'"\`]*)\\3\\s*\\})|(?<![\\w$.-])href\\s*:\\s*(['"\`])([^'"\`\\n]*)\\5(?=\\s*(?:[,})\\];]|$))/g;

/** Every literal internal-looking link in one file, with its index, in file order. */
export function linksIn(
  source: string,
  memo?: GuardSources['memoBlank'],
): readonly { index: number; value: string }[] {
  return [...blankScriptComments(source, memo).matchAll(LINK)].map((match) => ({
    index: match.index,
    value: match[1] ?? match[2] ?? match[4] ?? match[6] ?? '',
  }));
}

/** Whether some route answers \`path\`, once per path: a list of links repeats few of them. */
function answeredIn({ routes, locales }: Registry): (path: string) => boolean {
  const judged = new Map<string, boolean>();
  return (path) => {
    let verdict = judged.get(path);
    if (verdict === undefined) {
      // \`/\${locale}/home\`: where the app has locales, a value may be the prefix \`internalPath\` strips.
      const bare = path.slice(VALUE.length + 1);
      const prefixed = locales.length > 0 && path.startsWith(\`/\${VALUE}/\`);
      verdict = routes.some((route) => answers(route, path) || (prefixed && answers(route, bare)));
      judged.set(path, verdict);
    }
    return verdict;
  };
}

/** Pure — the caller does the I/O — so the rule is testable without a filesystem. */
export function deadLinks(
  files: readonly ScriptFile[],
  registry: Registry,
  memo?: GuardSources['memoBlank'],
): readonly Finding[] {
  const findings: Finding[] = [];
  const answered = answeredIn(registry);
  for (const file of files) {
    let line = 1;
    let counted = 0;
    for (const { index, value } of linksIn(file.source, memo)) {
      const path = internalPath(value, registry.locales);
      if (path === undefined || notAPage(path, registry.mounts) || answered(path)) continue;
      // The links come in file order, so the lines are counted once, forwards.
      for (; counted < index; counted += 1) if (file.source[counted] === '\\n') line += 1;
      const at = \`\${file.path}:\${line}\`;
      findings.push({
        code: CODE,
        cause: \`\${at} links "\${value}", and no route in x.manifest.json answers \${path} — the reader clicks into a 404\`,
        fix: \`point the link at a route x routes lists, or add its page with x g route; after a rename run x manifest — then: x verify --only boundaries\`,
        at,
      });
    }
  }
  return findings;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** \`x.manifest.json\`'s answer, or \`undefined\` when the app has none that parses. */
export function registryOf(text: string): Registry | undefined {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    // A manifest that does not parse is the \`manifest\` step's red (\`X_MANIFEST_DRIFT\`), not ours.
    return undefined;
  }
  if (!isRecord(json) || !Array.isArray(json['routes'])) return undefined;
  const strings = (list: unknown, key?: string): readonly string[] =>
    (Array.isArray(list) ? list : [])
      .map((item: unknown) => (key === undefined ? item : isRecord(item) ? item[key] : undefined))
      .filter((item): item is string => typeof item === 'string');
  return {
    routes: strings(json['routes'], 'url'),
    locales: strings(json['locales']),
    mounts: strings(json['mounts'], 'prefix'),
  };
}

export const guard: Guard = {
  summary: 'every literal internal link goes to a route x.manifest.json registers',
  // REPORT ONLY: warnings on the \`boundaries\` step; a shipped.json "error" row gates it.
  severity: 'warning',
  async check(_root, sources) {
    const [manifest] = await sources.files('x.manifest.json');
    const registry = manifest === undefined ? undefined : registryOf(manifest.text);
    if (registry === undefined) return [];
    const files: ScriptFile[] = [];
    // ONE glob per root: a brace alternative holding a \`/\` matches nothing on Bun 1.4.
    for (const pattern of [
      'apps/*/{site,app,shared}/**/*.{ts,tsx}',
      'packages/*/src/**/*.{ts,tsx}',
    ]) {
      for (const file of await sources.files(pattern)) {
        if (/\\.(?:test|spec|d)\\.tsx?$/.test(file.path)) continue;
        files.push({ path: file.path, source: file.text });
      }
    }
    return deadLinks(files, registry, sources.memoBlank);
  },
};
`;

/** `guards/internal-href.ts` and its test. No index, no registry — the directory registers it. */
export const internalHrefGuardFiles = (): readonly GeneratedFile[] => [
  { path: `guards/${NAME}.ts`, contents: source() },
  { path: `guards/${NAME}.test.ts`, contents: internalHrefTest(CODE) },
];
