// What the two image guards (`fixture-in-image`, `image-excluded-import`) both read, as source text
// each guard file carries — a guard imports nothing but types, so a helper is embedded: the
// dockerignore as a predicate, the runtime imports of a file, and the image's packages and paths.

import { TS_BLANK_SOURCE } from './guard-raw-motion-ts-scan';

export const IMAGE_SCAN_SOURCE = `${TS_BLANK_SOURCE}
/** The ignore file BuildKit reads for \`docker/Dockerfile\`: what it drops, the image never has. */
export const DOCKERIGNORE = 'docker/Dockerfile.dockerignore';

export interface ScriptFile {
  /** App-root-relative POSIX path, so the finding names the file an author opens. */
  readonly path: string;
  readonly source: string;
}

const blank = (text: string): string => blankScript(text);

const lineOf = (text: string, index: number): number => text.slice(0, index).split('\\n').length;

/** \`@scope/pkg/sub\` → \`@scope/pkg\`; \`pkg/sub\` → \`pkg\`; a relative path stays itself. */
const packageOf = (spec: string): string =>
  spec.startsWith('.')
    ? spec
    : spec
        .split('/')
        .slice(0, spec.startsWith('@') ? 2 : 1)
        .join('/');

/**
 * \`import … from 'x'\` and \`export … from 'x'\` (never the \`type\` forms), the side-effect
 * \`import 'x'\`, \`import('x')\` and \`require('x')\`. A clause never crosses into the next
 * statement: \`export const n = 1\` then \`import type … from\` is no value import of the second.
 * A keyword inside an identifier (\`$import\`) is no keyword: \`$\` is a name character too.
 */
const VALUE_IMPORT =
  /(?<![\\w$])(?:import|export)\\s+(?!type\\b)(?:(?!(?<![\\w$])(?:import|export)(?![\\w$]))[^'";=])*?(?<![\\w$])from\\s*['"]([^'"\\n]+)['"]|(?<![\\w$])import\\s*['"]([^'"\\n]+)['"]|(?<![\\w$])(?:import|require)\\s*\\(\\s*['"]([^'"\\n]+)['"]\\s*\\)/g;

/** Every runtime import in comment-blanked text, with where it sits. */
export const valueImports = (text: string): readonly { spec: string; index: number }[] =>
  [...text.matchAll(VALUE_IMPORT)].map((match) => ({
    spec: match[1] ?? match[2] ?? match[3] ?? '',
    index: match.index ?? 0,
  }));

/**
 * The dockerignore's rules, as a predicate over app-root-relative POSIX paths. As Docker reads
 * them: in order, the LAST rule matching a path decides, and a \`!\` rule re-includes — so
 * \`fixtures\` then \`!fixtures/keep.ts\` ships that one file. Each pattern compiles once.
 */
export function ignoredBy(dockerignore: string): (path: string) => boolean {
  const rules = dockerignore
    .split('\\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))
    .map((line) => {
      const keep = line.startsWith('!');
      // Docker cleans each pattern first: \`./scripts\`, \`/scripts\` and \`scripts/\` are \`scripts\`.
      const raw = keep ? line.slice(1).trim() : line;
      const pattern = normal(raw) ?? raw;
      // Docker drops a matched DIRECTORY whole, so a pattern also answers everything under it.
      const globs = /[*?[]/.test(pattern)
        ? [new Bun.Glob(pattern), new Bun.Glob(\`\${pattern}/**\`)]
        : undefined;
      const matches = (path: string): boolean =>
        globs === undefined
          ? path === pattern || path.startsWith(\`\${pattern}/\`)
          : globs.some((glob) => glob.match(path));
      return { keep, matches };
    });
  return (path) => {
    let ignored = false;
    for (const rule of rules) if (rule.matches(path)) ignored = !rule.keep;
    return ignored;
  };
}

/** A specifier seen from a file, as the app-root-relative paths Bun tries in order; \`[]\` = external. */
export type Resolve = (from: string, spec: string) => readonly string[];

/** \`a/b/../c/./d\` → \`a/c/d\`; \`undefined\` when it climbs out of the app root. */
const normal = (path: string): string | undefined => {
  const out: string[] = [];
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue;
    if (part !== '..') out.push(part);
    else if (out.pop() === undefined) return undefined;
  }
  return out.join('/');
};

const dirOf = (path: string): string => path.split('/').slice(0, -1).join('/');

/** \`pattern\` (one optional \`*\`) against \`value\`: the text the star took, or \`undefined\`. */
function starMatch(pattern: string, value: string): string | undefined {
  const star = pattern.indexOf('*');
  if (star === -1) return pattern === value ? '' : undefined;
  const [head, tail] = [pattern.slice(0, star), pattern.slice(star + 1)];
  return value.length >= head.length + tail.length && value.startsWith(head) && value.endsWith(tail)
    ? value.slice(head.length, value.length - tail.length)
    : undefined;
}

/**
 * The key Bun takes for \`value\`, as Node's \`exports\` and TypeScript's \`paths\` both rank them:
 * an exact key first, else the wildcard with the longest text before its \`*\` — never key order.
 */
function bestKey(
  keys: readonly string[],
  value: string,
): { key: string; star: string } | undefined {
  let best: { key: string; star: string } | undefined;
  for (const key of keys) {
    const star = starMatch(key, value);
    if (star === undefined) continue;
    if (!key.includes('*')) return { key, star };
    if (best === undefined || key.indexOf('*') > best.key.indexOf('*')) best = { key, star };
  }
  return best;
}

const defined = (paths: readonly (string | undefined)[]): readonly string[] =>
  paths.filter((path): path is string => path !== undefined);

/** The conditions a runtime import resolves under on Bun: an \`exports\` object's FIRST such key wins. */
const CONDITIONS = new Set(['bun', 'node', 'import', 'default']);

/** An \`exports\` target as Bun takes it: a path, or the first active condition's, nested or not. */
function exportTarget(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (!isRecord(value)) return undefined;
  for (const [condition, target] of Object.entries(value)) {
    if (!CONDITIONS.has(condition)) continue;
    const found = exportTarget(target);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** Relative specifiers, workspace package \`exports\`, then tsconfig \`paths\` (every target, in order). Pure. */
export function resolverOf(image: Pick<Image, 'packages' | 'paths'>): Resolve {
  return (from, spec) => {
    if (spec.startsWith('.')) return defined([normal(\`\${dirOf(from)}/\${spec}\`)]);
    for (const pkg of image.packages) {
      if (spec !== pkg.name && !spec.startsWith(\`\${pkg.name}/\`)) continue;
      const subpath = \`.\${spec.slice(pkg.name.length)}\`;
      const strings = Object.keys(pkg.exports).filter(
        (key) => exportTarget(pkg.exports[key]) !== undefined,
      );
      const found = bestKey(strings, subpath);
      const target = found === undefined ? undefined : exportTarget(pkg.exports[found.key]);
      if (found === undefined || typeof target !== 'string') return [];
      return defined([normal(\`\${pkg.dir}/\${target.replace('*', found.star)}\`)]);
    }
    const found = bestKey(Object.keys(image.paths), spec);
    if (found === undefined) return [];
    return defined(
      (image.paths[found.key] ?? []).map((target) => normal(target.replace('*', found.star))),
    );
  };
}

/** A specifier naming a test file: \`./x.test\`, \`./x.spec.ts\`. */
export const TEST_FILE = /\\.(?:test|spec)(?:\\.tsx?)?$/;

/** What \`path\` can be on disk: itself, a source file, or a directory's index. */
const candidates = (path: string): readonly string[] => [
  path,
  \`\${path}.ts\`,
  \`\${path}.tsx\`,
  \`\${path}/index.ts\`,
  \`\${path}/index.tsx\`,
];

/**
 * The path an import needs that the image lacks, or \`undefined\` when it resolves there. The image
 * resolves among what SURVIVES the dockerignore, so a shipped \`testing/index.ts\` answers \`./testing\`
 * beside a dropped \`testing.ts\`. A path outside the scan (\`docs/\`, \`scripts/\`) has no known
 * file, so every shape of every target is asked.
 */
export function excludedTarget(
  bases: readonly string[],
  known: ReadonlySet<string>,
  ignored: (path: string) => boolean,
): string | undefined {
  const shapes = bases.flatMap(candidates);
  const existing = shapes.filter((path) => known.has(path));
  if (existing.some((path) => !ignored(path))) return undefined;
  return existing.length > 0 ? existing[0] : shapes.find(ignored);
}

/**
 * What the server never imports, so the image's module scan never loads it: \`x exercise\`'s input
 * (\`apps/<app>/exercise.ts\`) and \`x shot\`'s (\`*.island.states.ts\`) — both may use test support.
 */
const TOOL_INPUT = /^apps\\/[^/]+\\/exercise\\.ts$|\\.island\\.states\\.ts$/;

/** Whether the image both ships \`path\` and loads it. */
export const loadedInImage = (path: string, ignored: (path: string) => boolean): boolean =>
  !ignored(path) && !TOOL_INPUT.test(path);

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A JSON file's object, or an empty one: a manifest that does not parse is another step's red. */
const objectOf = (text: string): Readonly<Record<string, unknown>> => {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : {};
  } catch {
    return {};
  }
};

const keysOf = (value: unknown): readonly string[] => (isRecord(value) ? Object.keys(value) : []);

export interface WorkspacePackage {
  /** App-root-relative directory of the package.json. */
  readonly dir: string;
  readonly name: string;
  /** The \`exports\` map as written; a target is a path or a conditions object (\`exportTarget\`). */
  readonly exports: Readonly<Record<string, unknown>>;
}

/** What the image is: the files it ships, what it drops, and the packages it does not install. */
export interface Image {
  readonly files: readonly ScriptFile[];
  readonly ignored: (path: string) => boolean;
  /** Packages a devDependency somewhere and a dependency nowhere: \`--production\` skips them. */
  readonly devOnly: ReadonlySet<string>;
  readonly packages: readonly WorkspacePackage[];
  /** The root tsconfig's \`compilerOptions.paths\`, which Bun honours at runtime. */
  readonly paths: Readonly<Record<string, readonly string[]>>;
}

/** The image, read through the run's one walk; \`undefined\` when the app builds none. */
export async function imageOf(sources: GuardSources): Promise<Image | undefined> {
  const [ignore] = await sources.files(DOCKERIGNORE);
  if (ignore === undefined) return undefined;
  const files: ScriptFile[] = [];
  // ONE glob per root: a brace alternative holding a \`/\` matches nothing on Bun 1.4.
  for (const pattern of ['{apps,packages}/**/*.{ts,tsx}', '*.ts']) {
    for (const file of await sources.files(pattern)) {
      if (!file.path.endsWith('.d.ts')) files.push({ path: file.path, source: file.text });
    }
  }
  const manifests = [
    ...(await sources.files('package.json')),
    ...(await sources.files('{apps,packages}/*/package.json')),
  ];
  const dev = new Set<string>();
  const prod = new Set<string>();
  const packages: WorkspacePackage[] = [];
  for (const manifest of manifests) {
    const json = objectOf(manifest.text);
    for (const name of keysOf(json['devDependencies'])) dev.add(name);
    for (const name of [...keysOf(json['dependencies']), ...keysOf(json['peerDependencies'])]) {
      prod.add(name);
    }
    const name = json['name'];
    if (manifest.path === 'package.json' || typeof name !== 'string') continue;
    const exports = json['exports'];
    packages.push({
      dir: manifest.path.slice(0, -'/package.json'.length),
      name,
      // A conditions object with no \`.\` subpath key is the package root's.
      exports:
        typeof exports === 'string' ||
        (isRecord(exports) && !Object.keys(exports).some((key) => key.startsWith('.')))
          ? { '.': exports }
          : isRecord(exports)
            ? exports
            : {},
    });
  }
  const [tsconfig] = await sources.files('tsconfig.json');
  const options = objectOf(tsconfig?.text ?? '{}')['compilerOptions'];
  const rawPaths = isRecord(options) && isRecord(options['paths']) ? options['paths'] : {};
  const paths: Record<string, readonly string[]> = {};
  for (const [key, targets] of Object.entries(rawPaths)) {
    if (Array.isArray(targets)) paths[key] = targets.filter((t) => typeof t === 'string');
  }
  return {
    files,
    ignored: ignoredBy(ignore.text),
    devOnly: new Set([...dev].filter((name) => !prod.has(name))),
    packages,
    paths,
  };
}
`;
