// The `image-excluded-import` guard `x new` ships, REPORT ONLY: a file the production image ships
// never imports a path `docker/Dockerfile.dockerignore` drops — the in-image module scan fails on it
// after the merge. The excluded set is read from the ignore file. Promoted from two apps' copies.

import { guardCode } from './guard';
import { IMAGE_SCAN_SOURCE } from './guard-fixture-in-image-scan';
import { imageExcludedImportTest } from './guard-image-excluded-import-test';
import type { GeneratedFile } from './naming';

/** Derived from the guard's name, never a literal: an `X_*` literal here is a FRAMEWORK code. */
const NAME = 'image-excluded-import';
const CODE = guardCode(NAME);

const source =
  (): string => `// image-excluded-import: nothing the production image ships imports a path the image does not hold.
// \`x verify\` discovers every file in \`guards/\` and runs its \`guard\` inside the \`boundaries\`
// step — nothing registers this file, so nothing can forget to. Delete it to drop the rule.
//
// Why: \`docker/Dockerfile.dockerignore\` keeps \`docs/\`, the tests and whatever else the app lists
// out of the build context, and the in-image \`x build --target prebuilt\` imports every module under
// apps/ and packages/ — so one shipped file reaching into an excluded path fails the publish AFTER
// the merge, where the local gate (which has every directory) cannot see it. The excluded set is
// READ from the dockerignore, never copied here, so the two cannot drift. A specifier resolves
// relatively, through a workspace package's \`exports\`, then through tsconfig \`paths\`. A test-only
// specifier is \`fixture-in-image\`'s finding, never a second one here. \`import type\` never counts.
// Not read: a \`!\` line, a path a file READS (\`Bun.file\`), a specifier built at runtime.
// REPORT ONLY (\`severity: 'warning'\`): listed, never red.

import type { Finding, Guard, GuardSources } from '@ultimat3/cli';

/** The app owns the codes its own conventions raise — this one is named for the guard. */
const CODE = '${CODE}';

${IMAGE_SCAN_SOURCE}
/** A specifier seen from a file, as the app-root-relative path it names; \`undefined\` = external. */
export type Resolve = (from: string, spec: string) => string | undefined;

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

/** Relative specifiers, workspace package \`exports\`, then tsconfig \`paths\`. Pure. */
export function resolverOf(image: Pick<Image, 'packages' | 'paths'>): Resolve {
  return (from, spec) => {
    if (spec.startsWith('.')) return normal(\`\${dirOf(from)}/\${spec}\`);
    for (const pkg of image.packages) {
      if (spec !== pkg.name && !spec.startsWith(\`\${pkg.name}/\`)) continue;
      const subpath = \`.\${spec.slice(pkg.name.length)}\`;
      for (const [key, target] of Object.entries(pkg.exports)) {
        const star = starMatch(key, subpath);
        if (star === undefined || typeof target !== 'string') continue;
        return normal(\`\${pkg.dir}/\${target.replace('*', star)}\`);
      }
      return undefined;
    }
    for (const [key, targets] of Object.entries(image.paths)) {
      const star = starMatch(key, spec);
      const target = targets[0];
      if (star !== undefined && target !== undefined) return normal(target.replace('*', star));
    }
    return undefined;
  };
}

/** What \`path\` can be on disk: itself, a source file, or a directory's index. */
const candidates = (path: string): readonly string[] => [
  path,
  \`\${path}.ts\`,
  \`\${path}.tsx\`,
  \`\${path}/index.ts\`,
  \`\${path}/index.tsx\`,
];

/** Shipped files (not ignored) that value-import a path the image does not contain. Pure. */
export function excludedImports(
  files: readonly ScriptFile[],
  ignored: (path: string) => boolean,
  resolve: Resolve,
  devOnly: ReadonlySet<string> = new Set(),
): readonly Finding[] {
  const known = new Set(files.map((file) => file.path));
  const findings: Finding[] = [];
  for (const file of files) {
    if (!loadedInImage(file.path, ignored)) continue;
    const text = blank(file.source);
    for (const { spec, index } of valueImports(text)) {
      // \`fixture-in-image\` reports these; one mistake, one finding.
      if (devOnly.has(packageOf(spec)) || /\\.(?:test|spec)(?:\\.tsx?)?$/.test(spec)) continue;
      const base = resolve(file.path, spec);
      if (base === undefined) continue;
      // A file that exists decides; otherwise (a path outside the scan, like docs/) every shape
      // the specifier can take is asked.
      const options = candidates(base);
      const existing = options.find((path) => known.has(path));
      const excluded = existing === undefined ? options.find(ignored) : [existing].find(ignored);
      if (excluded === undefined) continue;
      const at = \`\${file.path}:\${lineOf(text, index)}\`;
      findings.push({
        code: CODE,
        cause: \`\${at} imports '\${spec}' (\${excluded}), which \${DOCKERIGNORE} keeps out of the production image, and the image ships this file: its \\\`x build --target prebuilt\\\` fails on the import and nothing is published\`,
        fix: \`if \${file.path} is test support, rename it to *.test.ts or add it to \${DOCKERIGNORE}; if the image needs it, move what it uses out of \${excluded} into apps/ or packages/ — then: x verify --only boundaries\`,
        at,
      });
    }
  }
  return findings;
}

export const guard: Guard = {
  summary: 'nothing the production image ships imports a path the image does not contain',
  // REPORT ONLY: findings are warnings on the \`boundaries\` step. Delete this line to enforce it.
  severity: 'warning',
  async check(_root, sources) {
    const image = await imageOf(sources);
    if (image === undefined) return [];
    return excludedImports(image.files, image.ignored, resolverOf(image), image.devOnly);
  },
};
`;

/** `guards/image-excluded-import.ts` and its test. No index, no registry — the directory registers it. */
export const imageExcludedImportGuardFiles = (): readonly GeneratedFile[] => [
  { path: `guards/${NAME}.ts`, contents: source() },
  { path: `guards/${NAME}.test.ts`, contents: imageExcludedImportTest(CODE) },
];
