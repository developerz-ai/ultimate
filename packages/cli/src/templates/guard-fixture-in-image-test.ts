// The test `x new` writes beside the `fixture-in-image` guard: the rule's own cases, run in the app.
// Split from `guard-fixture-in-image.ts` at the file target; the code is handed in.

export const fixtureInImageTest = (
  code: string,
): string => `// The rule, driven directly. Failure case first: a guard whose rule silently stopped matching is
// a green gate over the convention it was written to enforce.

import { expect, unitTest } from '@ultimat3/testing';
import { ignoredBy, testImportsInImage } from './fixture-in-image';

const IGNORE = ignoredBy(
  '# tests\\n**/*.test.ts\\ndocs\\n**/.env*\\n!**/.env.example\\npackages/db/src/testing.ts\\n',
);
const DEV = new Set(['@ultimat3/testing', '@electric-sql/pglite']);
const check = (files: readonly { path: string; source: string }[]) =>
  testImportsInImage(files, IGNORE, DEV);

unitTest('a shipped file value-importing a test-only module is refused, at its line', () => {
  const findings = check([
    {
      path: 'packages/db/src/seed.ts',
      source: "import { a } from './a';\\nimport { expect } from '@ultimat3/testing';\\n",
    },
    { path: 'apps/web/app/x.ts', source: "export { seed } from './y.test';" },
    { path: 'apps/web/app/z.ts', source: "const pg = await import('@electric-sql/pglite/live');" },
    { path: 'app.config.ts', source: "import '@ultimat3/testing/preload';" },
  ]);
  expect(findings.map((finding) => finding.at)).toEqual([
    'packages/db/src/seed.ts:2',
    'apps/web/app/x.ts:1',
    'apps/web/app/z.ts:1',
    'app.config.ts:1',
  ]);
  expect(findings[0]?.code).toBe('${code}');
  expect(findings[0]?.fix).toContain('docker/Dockerfile.dockerignore');
});

unitTest('the dockerignore predicate reads globs, directories and exact paths', () => {
  expect(IGNORE('apps/web/app/a.test.ts')).toBe(true);
  expect(IGNORE('docs/x.md')).toBe(true);
  expect(IGNORE('packages/db/src/testing.ts')).toBe(true);
  expect(IGNORE('packages/db/src/seed.ts')).toBe(false);
  // The \`!\` rule after \`**/.env*\` keeps the one file, and its sibling stays dropped.
  expect(IGNORE('apps/web/.env.example')).toBe(false);
  expect(IGNORE('apps/web/.env.local')).toBe(true);
});

unitTest('custom ignore provenance names the file and marks fallback uncertainty', () => {
  for (const selection of ['workflow', 'fallback'] as const) {
    const findings = testImportsInImage(
      [{ path: 'apps/web/app/a.ts', source: "import '@ultimat3/testing';" }],
      IGNORE,
      DEV,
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

unitTest(
  'type-only imports, dropped files, tool inputs, dependencies and comments never count',
  () => {
    expect(
      check([
        {
          path: 'a/s.island.states.ts',
          source: "import type { States } from '@ultimat3/testing';",
        },
        {
          path: 'apps/web/app/p.island.states.ts',
          source: "import { defineIslandStates } from '@ultimat3/testing';",
        },
        {
          path: 'apps/web/exercise.ts',
          source: "import { defineExercise } from '@ultimat3/testing';",
        },
        { path: 'a/t.ts', source: "export type { X } from '@ultimat3/testing';" },
        { path: 'a/u.test.ts', source: "import { expect } from '@ultimat3/testing';" },
        { path: 'packages/db/src/testing.ts', source: "import { x } from '@ultimat3/testing';" },
        { path: 'a/v.ts', source: "import { action } from '@ultimat3/action';" },
        { path: 'a/w.ts', source: "// import { x } from '@ultimat3/testing'\\nexport const w = 1;" },
        { path: 'a/y.ts', source: "import { seed } from './seed.fixture';" },
      ]),
    ).toEqual([]);
  },
);
`;
