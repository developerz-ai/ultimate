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
// lists is stripped, \`\${…}\` in a path answers a \`:param\`. Not a page, never read: the framework's
// \`/_x\`, \`/api\`, \`/mcp\`, the probes, \`/.well-known\`, an API mount's prefix, and a path naming a
// file (\`/robots.txt\`). No \`x.manifest.json\`: nothing to judge against, so nothing is reported.
// REPORT ONLY (\`severity: 'warning'\`): listed, never red.

import type { Finding, Guard } from '@ultimat3/cli';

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
const lineOf = (text: string, index: number): number => text.slice(0, index).split('\\n').length;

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
    out += \`\${value.slice(from, open)}\\\${…}\`;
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

/**
 * Whether a route pattern (\`/posts/:id\`) answers a path. \`\${…}\` in a path is a param. A last
 * \`*rest\` segment answers zero or more segments, as \`compilePattern\` in \`@ultimat3/render\` does.
 */
export function answers(pattern: string, path: string): boolean {
  const all = pattern.split('/').filter(Boolean);
  const catchAll = all.at(-1)?.startsWith('*') === true;
  const want = catchAll ? all.slice(0, -1) : all;
  const have = path.split('/').filter(Boolean);
  if (catchAll ? have.length < want.length : want.length !== have.length) return false;
  return want.every((segment, index) => segmentAnswers(segment, have[index] ?? ''));
}

const escapeRegex = (text: string): string => text.replaceAll(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&');

/**
 * One pattern segment against one link segment. \`\${…}\` stands for any text, but only there: the
 * literal around it stays, so \`projetcs-\${slug}\` never answers \`home\`.
 */
function segmentAnswers(segment: string, own: string): boolean {
  if (segment.startsWith(':') || segment === own) return true;
  if (!own.includes('\${')) return false;
  const shape = own
    .split(/\\$\\{[^}]*\\}/)
    .map(escapeRegex)
    .join('.*');
  return new RegExp(\`^\${shape}$\`).test(segment);
}

/** Whether a path is something the server answers that is not a page in the registry. */
const notAPage = (path: string, mounts: readonly string[]): boolean =>
  SERVED.test(path) ||
  /\\.[a-z0-9]+$/i.test(path.split('/').at(-1) ?? '') ||
  mounts.some((prefix) => path === prefix || path.startsWith(\`\${prefix}/\`));

/** Every literal internal-looking link in one file, with its index. */
export function linksIn(source: string): readonly { index: number; value: string }[] {
  const text = blankScript(source);
  const out: { index: number; value: string }[] = [];
  // JSX: \`href="/x"\`, \`href={'/x'}\`, \`href={\`/x/\${id}\`}\`.
  for (const match of text.matchAll(/(?<![\\w-])href\\s*=\\s*/g)) {
    const start = match.index + match[0].length;
    const opener = text[start];
    const value =
      opener === '"' || opener === "'"
        ? text.slice(start + 1, text.indexOf(opener, start + 1))
        : opener === '{'
          ? /^\\s*(['"\`])([^'"\`]*)\\1\\s*$/.exec(groupAt(text, start) ?? '')?.[2]
          : undefined;
    if (value !== undefined) out.push({ index: match.index, value });
  }
  // An object a component renders as a link: \`{ href: '/x', label }\`. The string must BE the value:
  // \`{ href: '/posts/' + id }\` renders \`/posts/7\`, never \`/posts/\`.
  for (const match of text.matchAll(
    /(?<![\\w$.-])href\\s*:\\s*(['"\`])([^'"\`\\n]*)\\1(?=\\s*(?:[,})\\];]|$))/g,
  )) {
    out.push({ index: match.index, value: match[2] ?? '' });
  }
  return out;
}

/** Pure — the caller does the I/O — so the rule is testable without a filesystem. */
export function deadLinks(files: readonly ScriptFile[], registry: Registry): readonly Finding[] {
  const findings: Finding[] = [];
  for (const file of files) {
    for (const { index, value } of linksIn(file.source)) {
      const path = internalPath(value, registry.locales);
      if (path === undefined || notAPage(path, registry.mounts)) continue;
      if (registry.routes.some((route) => answers(route, path))) continue;
      const at = \`\${file.path}:\${lineOf(file.source, index)}\`;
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
    return deadLinks(files, registry);
  },
};
`;

/** `guards/internal-href.ts` and its test. No index, no registry — the directory registers it. */
export const internalHrefGuardFiles = (): readonly GeneratedFile[] => [
  { path: `guards/${NAME}.ts`, contents: source() },
  { path: `guards/${NAME}.test.ts`, contents: internalHrefTest(CODE) },
];
