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
 * \`import 'x'\`, \`import('x')\` and \`require('x')\`.
 */
const VALUE_IMPORT =
  /\\b(?:import|export)\\s+(?!type\\b)[^'";]*?\\bfrom\\s*['"]([^'"\\n]+)['"]|\\bimport\\s*['"]([^'"\\n]+)['"]|\\b(?:import|require)\\s*\\(\\s*['"]([^'"\\n]+)['"]\\s*\\)/g;

/** Every runtime import in comment-blanked text, with where it sits. */
export const valueImports = (text: string): readonly { spec: string; index: number }[] =>
  [...text.matchAll(VALUE_IMPORT)].map((match) => ({
    spec: match[1] ?? match[2] ?? match[3] ?? '',
    index: match.index ?? 0,
  }));

/** The dockerignore's patterns, as a predicate over app-root-relative POSIX paths. */
export function ignoredBy(dockerignore: string): (path: string) => boolean {
  const patterns = dockerignore
    .split('\\n')
    .map((line) => line.trim())
    // A \`!\` line re-includes; reading it as a drop would report the file it keeps.
    .filter((line) => line !== '' && !line.startsWith('#') && !line.startsWith('!'))
    .map((line) => line.replace(/^\\//, '').replace(/\\/$/, ''));
  return (path) =>
    patterns.some((pattern) =>
      // Docker drops a matched DIRECTORY whole, so a pattern also answers everything under it.
      /[*?[]/.test(pattern)
        ? new Bun.Glob(pattern).match(path) || new Bun.Glob(\`\${pattern}/**\`).match(path)
        : path === pattern || path.startsWith(\`\${pattern}/\`),
    );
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
  /** The \`exports\` map as written; only string targets are read. */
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
      exports: typeof exports === 'string' ? { '.': exports } : isRecord(exports) ? exports : {},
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
