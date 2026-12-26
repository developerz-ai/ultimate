// The test `x new` writes beside the `image-excluded-import` guard: the rule's own cases, run in the app.
// Split from `guard-image-excluded-import.ts` at the file target; the code is handed in.

export const imageExcludedImportTest = (
  code: string,
): string => `// The rule, driven directly. Failure case first: a guard whose rule silently stopped matching is
// a green gate over the convention it was written to enforce.

import { expect, unitTest } from '@ultimat3/testing';
import { excludedImports, ignoredBy, resolverOf } from './image-excluded-import';

const IGNORE = ignoredBy('**/*.test.ts\\ndocs\\nguards\\nscripts\\npackages/db/src/testing.ts\\n');
const RESOLVE = resolverOf({
  packages: [
    {
      dir: 'packages/db',
      name: '@app/db',
      exports: { '.': './src/index.ts', './testing': './src/testing.ts' },
    },
  ],
  paths: { '@app/scripts/*': ['./scripts/lib/*'] },
});
const check = (files: readonly { path: string; source: string }[]) =>
  excludedImports(files, IGNORE, RESOLVE);

unitTest('a shipped file importing an excluded path is refused, at its line', () => {
  const findings = check([
    {
      path: 'apps/web/site/a.ts',
      source: "// helper\\nimport { rule } from '../../../guards/x';\\n",
    },
    { path: 'apps/web/app/b.ts', source: "export { x } from '../../../scripts/lib/x';" },
    { path: 'apps/web/app/c.ts', source: "const m = await import('../../../docs/x.md');" },
    { path: 'packages/db/src/d.ts', source: "import { db } from './testing';" },
    { path: 'apps/web/app/e.ts', source: "import { db } from '@app/db/testing';" },
    { path: 'apps/web/app/f.ts', source: "import { a } from '@app/scripts/a';" },
    { path: 'app.config.ts', source: "import './scripts/lib/a';" },
  ]);
  expect(findings.map((finding) => finding.at)).toEqual([
    'apps/web/site/a.ts:2',
    'apps/web/app/b.ts:1',
    'apps/web/app/c.ts:1',
    'packages/db/src/d.ts:1',
    'apps/web/app/e.ts:1',
    'apps/web/app/f.ts:1',
    'app.config.ts:1',
  ]);
  expect(findings[0]?.code).toBe('${code}');
  expect(findings[0]?.cause).toContain('guards/x');
});

unitTest('shipped paths, packages, type imports, tests and comments never count', () => {
  expect(
    check([
      { path: 'apps/web/app/a.ts', source: "import { seed } from './seed';" },
      { path: 'apps/web/app/b.ts', source: "import { db } from '@app/db';" },
      { path: 'apps/web/app/c.ts', source: "import { money } from '@ultimat3/money';" },
      { path: 'apps/web/app/d.ts', source: "import type { G } from '../../../guards/x';" },
      { path: 'apps/web/app/e.ts', source: "// import { g } from '../../../guards/x'\\n" },
      { path: 'apps/web/app/f.test.ts', source: "import { g } from '../../../guards/x';" },
      { path: 'apps/web/app/g.ts', source: "import { h } from '../../../../outside';" },
    ]),
  ).toEqual([]);
});

unitTest('custom ignore provenance names the file and marks fallback uncertainty', () => {
  for (const selection of ['workflow', 'fallback'] as const) {
    const findings = excludedImports(
      [{ path: 'apps/web/app/a.ts', source: "import '../../../scripts/a';" }],
      IGNORE,
      RESOLVE,
      undefined,
      { path: 'deploy/web.Dockerfile.dockerignore', selection },
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]?.cause).toContain('deploy/web.Dockerfile.dockerignore');
    expect(findings[0]?.fix).toContain('deploy/web.Dockerfile.dockerignore');
    expect(findings[0]?.cause.includes('uncertain')).toBe(selection === 'fallback');
    expect(findings[0]?.fix.includes('uncertain')).toBe(selection === 'fallback');
  }
});

unitTest('a file that exists wins over a sibling the image drops', () => {
  const files = [
    { path: 'packages/db/src/a.ts', source: "import { x } from './testing';" },
    { path: 'packages/db/src/testing/index.ts', source: 'export const x = 1;' },
  ];
  expect(check(files)).toEqual([]);
});
`;
