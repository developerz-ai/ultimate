// The `image-excluded-import` guard `x new` ships, REPORT ONLY: a file the production image ships
// never imports a path its Dockerfile's ignore file drops — the in-image module scan fails on it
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
// step — nothing registers this file, so nothing can forget to. A shipped.json "off" row drops it.
//
// Why: the image's ignore file keeps \`docs/\`, the tests and whatever else the app lists
// out of the build context, and the in-image \`x build --target prebuilt\` imports every module under
// apps/ and packages/ — so one shipped file reaching into an excluded path fails the publish AFTER
// the merge, where the local gate (which has every directory) cannot see it. The excluded set is
// READ from the ignore file, never copied here, so the two cannot drift: the one Docker reads for the
// Dockerfile a workflow, a compose file, package.json or a script builds, else the only one there is.
// Where neither settles it, the finding says which file was read. A specifier resolves
// relatively, through a workspace package's \`exports\`, then through tsconfig \`paths\`. A test-only
// specifier is \`fixture-in-image\`'s finding, never a second one here. \`import type\` never counts.
// Not read: a path a file READS (\`Bun.file\`), a specifier built at runtime.
// REPORT ONLY (\`severity: 'warning'\`): listed, never red.

import type { Finding, Guard, GuardSources } from '@ultimat3/cli';

/** The app owns the codes its own conventions raise — this one is named for the guard. */
const CODE = '${CODE}';

${IMAGE_SCAN_SOURCE}
/** Shipped files (not ignored) that value-import a path the image does not contain. Pure. */
export function excludedImports(
  files: readonly ScriptFile[],
  ignored: (path: string) => boolean,
  resolve: Resolve,
  devOnly: ReadonlySet<string> = new Set(),
  ignore: IgnoreName = SCAFFOLDED_IGNORE,
  memo?: GuardSources['memoBlank'],
): readonly Finding[] {
  const known = new Set(files.map((file) => file.path));
  const findings: Finding[] = [];
  for (const file of files) {
    if (!loadedInImage(file.path, ignored)) continue;
    const text = blank(file.source, memo);
    for (const { spec, index } of valueImports(text)) {
      // \`fixture-in-image\` reports these, by this same resolution; one mistake, one finding.
      if (devOnly.has(packageOf(spec)) || TEST_FILE.test(spec)) continue;
      const excluded = excludedTarget(resolve(file.path, spec), known, ignored);
      if (excluded === undefined) continue;
      const at = \`\${file.path}:\${lineOf(text, index)}\`;
      findings.push({
        code: CODE,
        cause: \`\${at} imports '\${spec}' (\${excluded}), which \${ignore.path} keeps out of the production image, and the image ships this file: its \\\`x build --target prebuilt\\\` fails on the import and nothing is published\${ignore.doubt}\`,
        fix: \`if \${file.path} is test support, rename it to *.test.ts or add it to \${ignore.path}; if the image needs it, move what it uses out of \${excluded} into apps/ or packages/ — then: x verify --only boundaries\`,
        at,
      });
    }
  }
  return findings;
}

export const guard: Guard = {
  summary: 'nothing the production image ships imports a path the image does not contain',
  // REPORT ONLY: warnings on the \`boundaries\` step; a shipped.json "error" row gates it.
  severity: 'warning',
  async check(_root, sources) {
    const image = await imageOf(sources);
    if (image === undefined) return [];
    const { files, ignored, devOnly, ignore } = image;
    return excludedImports(files, ignored, resolverOf(image), devOnly, ignore, sources.memoBlank);
  },
};
`;

/** `guards/image-excluded-import.ts` and its test. No index, no registry — the directory registers it. */
export const imageExcludedImportGuardFiles = (): readonly GeneratedFile[] => [
  { path: `guards/${NAME}.ts`, contents: source() },
  { path: `guards/${NAME}.test.ts`, contents: imageExcludedImportTest(CODE) },
];
