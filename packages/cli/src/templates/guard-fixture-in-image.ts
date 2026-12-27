// The `fixture-in-image` guard `x new` ships, REPORT ONLY: a file the production image ships never
// value-imports a devDependency or a test file — `--production` left the one out and the dockerignore
// dropped the other, so the in-image module scan fails after the merge. Promoted from two apps' copies.

import { guardCode } from './guard';
import { IMAGE_SCAN_SOURCE } from './guard-fixture-in-image-scan';
import { fixtureInImageTest } from './guard-fixture-in-image-test';
import type { GeneratedFile } from './naming';

/** Derived from the guard's name, never a literal: an `X_*` literal here is a FRAMEWORK code. */
const NAME = 'fixture-in-image';
const CODE = guardCode(NAME);

const source =
  (): string => `// fixture-in-image: nothing the production image ships loads a module only a test install has.
// \`x verify\` discovers every file in \`guards/\` and runs its \`guard\` inside the \`boundaries\`
// step — nothing registers this file, so nothing can forget to. A shipped.json "off" row drops it.
//
// Why: the image installs with \`bun install --production\`, so a devDependency — \`@ultimat3/testing\`
// first among them — is not in it, and the image's ignore file drops every \`*.test.ts\`.
// A shipped file that VALUE-imports either breaks the in-image \`x build --target prebuilt\` module
// scan, AFTER the merge, where the local gate (which has every package) cannot see it.
// Read: \`{apps,packages}/**/*.{ts,tsx}\` and the root \`*.ts\`, minus what the dockerignore drops and
// the tool inputs the server never loads (\`exercise.ts\`, \`*.island.states.ts\`); the devDependencies
// of the root and every workspace package.json, minus any also a dependency.
// The ignore file is the one Docker reads for the Dockerfile the app builds from: the one a workflow,
// a compose file, package.json or a script names, else the only one there is. Where neither settles
// it, the finding says which file was read. No ignore file: nothing to guard.
// \`import type\` is erased at runtime and never counts.
// REPORT ONLY (\`severity: 'warning'\`): listed, never red.

import type { Finding, Guard, GuardSources } from '@ultimat3/cli';

/** The app owns the codes its own conventions raise — this one is named for the guard. */
const CODE = '${CODE}';

${IMAGE_SCAN_SOURCE}
/** What the rule needs of the image beyond its files. */
interface TestImage {
  readonly devOnly: ReadonlySet<string>;
  readonly ignored: (path: string) => boolean;
  readonly resolve: Resolve;
  readonly known: ReadonlySet<string>;
}

/**
 * Whether \`spec\`, imported from \`from\`, is a module only a test install has: a dev-only package,
 * or a test file the dockerignore drops. A test file that ships (\`helper.spec.ts\` under a
 * \`*.test.ts\` rule) loads in the image; one Bun cannot place is judged by its name.
 */
export function isTestOnly(spec: string, from: string, image: TestImage): boolean {
  if (image.devOnly.has(packageOf(spec))) return true;
  if (!TEST_FILE.test(spec)) return false;
  const bases = image.resolve(from, spec);
  return bases.length === 0 || excludedTarget(bases, image.known, image.ignored) !== undefined;
}

/** Shipped files (not ignored) that value-import a test-only module. Pure. */
export function testImportsInImage(
  files: readonly ScriptFile[],
  ignored: (path: string) => boolean,
  devOnly: ReadonlySet<string>,
  resolve: Resolve = resolverOf({ packages: [], paths: {} }),
  ignore: IgnoreName = SCAFFOLDED_IGNORE,
  memo?: GuardSources['memoBlank'],
): readonly Finding[] {
  const image = { devOnly, ignored, resolve, known: new Set(files.map((file) => file.path)) };
  const findings: Finding[] = [];
  for (const file of files) {
    if (!loadedInImage(file.path, ignored)) continue;
    const text = blank(file.source, memo);
    for (const { spec, index } of valueImports(text)) {
      if (!isTestOnly(spec, file.path, image)) continue;
      const at = \`\${file.path}:\${lineOf(text, index)}\`;
      findings.push({
        code: CODE,
        cause: \`\${at} imports \${spec}, which the production image does not contain (a devDependency or a dropped test file), and \${ignore.path} ships this file — the image's module scan fails on it and nothing is published\${ignore.doubt}\`,
        // A file already named as a test is dropped only by a dockerignore rule: renaming it is no fix.
        fix: TEST_FILE.test(file.path)
          ? \`add \${file.path} (or **/*.test.ts) to \${ignore.path}, so the image never ships it — then: x verify --only boundaries\`
          : \`if \${file.path} is test support, rename it to *.test.ts or add it to \${ignore.path}; if the image needs it, move what it uses out of \${spec} into apps/ or packages/ — then: x verify --only boundaries\`,
        at,
      });
    }
  }
  return findings;
}

export const guard: Guard = {
  summary: 'nothing the production image ships imports a devDependency or a test file',
  // REPORT ONLY: warnings on the \`boundaries\` step; a shipped.json "error" row gates it.
  severity: 'warning',
  async check(_root, sources) {
    const image = await imageOf(sources);
    if (image === undefined) return [];
    const { files, ignored, devOnly, ignore } = image;
    return testImportsInImage(files, ignored, devOnly, resolverOf(image), ignore, sources.memoBlank);
  },
};
`;

/** `guards/fixture-in-image.ts` and its test. No index, no registry — the directory registers it. */
export const fixtureInImageGuardFiles = (): readonly GeneratedFile[] => [
  { path: `guards/${NAME}.ts`, contents: source() },
  { path: `guards/${NAME}.test.ts`, contents: fixtureInImageTest(CODE) },
];
