// The pre-push typecheck's scope: the pushed files' projects and their dependents, the whole build
// for a root file, nothing for a push no project reads (#1486).

import { describe, expect, test } from 'bun:test';
import { readWorkspaceGraph } from '../packages/cli/src/workspace-graph';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './lib/run';
import { pushTypecheck, referencedProjects } from './typecheck-push';

const node = (name: string, dir: string, dependencies: readonly string[] = []) => ({
  name,
  dir,
  dependencies,
});

const GRAPH = [
  node('@u/core', 'packages/core'),
  node('@u/db', 'packages/db', ['@u/core']),
  node('@u/entity', 'packages/entity', ['@u/db']),
  node('@u/ui', 'packages/ui', ['@u/core']),
  node('postly', 'examples/dummy', ['@u/entity']),
  node('@u/unbuilt', 'packages/unbuilt', ['@u/core']),
];
const REFERENCED = [
  'packages/core',
  'packages/db',
  'packages/entity',
  'packages/ui',
  'examples/dummy',
  'scripts',
];

describe('pushTypecheck', () => {
  test('a push touching one package builds it and its dependents only', () => {
    expect(pushTypecheck(GRAPH, REFERENCED, ['packages/db/src/a.ts'])).toEqual({
      mode: 'scoped',
      projects: ['examples/dummy', 'packages/db', 'packages/entity'],
    });
    expect(pushTypecheck(GRAPH, REFERENCED, ['packages/ui/src/b.tsx'])).toEqual({
      mode: 'scoped',
      projects: ['packages/ui'],
    });
  });

  test('a leaf at the bottom reaches everything above it, never a project the build lacks', () => {
    const plan = pushTypecheck(GRAPH, REFERENCED, ['packages/core/src/c.ts']);
    expect(plan).toEqual({
      mode: 'scoped',
      projects: REFERENCED.filter((dir) => dir !== 'scripts').sort(),
    });
  });

  test.each([['tsconfig.base.json'], ['package.json'], ['bun.lock'], ['biome.json']])(
    'a root file (%s) runs the whole check',
    (file) => {
      expect(pushTypecheck(GRAPH, REFERENCED, ['packages/db/src/a.ts', file])).toMatchObject({
        mode: 'full',
      });
    },
  );

  test('a push lefthook named no files for runs the whole check', () => {
    expect(pushTypecheck(GRAPH, REFERENCED, [])).toMatchObject({ mode: 'full' });
  });

  test('a nested workspace is built by the referenced app it sits in', () => {
    const graph = [...GRAPH, node('postly-web', 'examples/dummy/apps/web', ['@u/ui'])];
    expect(pushTypecheck(graph, REFERENCED, ['examples/dummy/apps/web/page.tsx'])).toEqual({
      mode: 'scoped',
      projects: ['examples/dummy'],
    });
    expect(pushTypecheck(graph, REFERENCED, ['packages/ui/src/b.tsx'])).toEqual({
      mode: 'scoped',
      projects: ['examples/dummy', 'packages/ui'],
    });
  });

  test('prose, CI config and changelog notes build nothing', () => {
    expect(
      pushTypecheck(GRAPH, REFERENCED, [
        'README.md',
        'docs/a.md',
        'wiki/B.md',
        '.github/workflows/ci.yml',
        '.changes/1-a.md',
        'lefthook.yml',
      ]),
    ).toEqual({ mode: 'none' });
  });

  test('a root script builds the scripts project alone', () => {
    expect(pushTypecheck(GRAPH, REFERENCED, ['scripts/x.ts', 'wiki/B.md'])).toEqual({
      mode: 'scoped',
      projects: ['scripts'],
    });
  });
});

describe('on this repository', () => {
  test(
    'every referenced project but scripts/ is a workspace, and a change to core is not the whole build',
    async () => {
      const root = repoRoot();
      const referenced = referencedProjects(await Bun.file(`${root}/tsconfig.json`).json());
      const graph = await readWorkspaceGraph(root);
      expect(referenced.length).toBeGreaterThan(20);
      const loose = referenced.filter((dir) => !graph.some((one) => one.dir === dir));
      expect(loose).toEqual(['scripts']);
      const plan = pushTypecheck(graph, referenced, ['packages/money/src/index.ts']);
      if (plan.mode !== 'scoped') return expect.unreachable('a package change is scoped');
      expect(plan.projects).toContain('packages/money');
      expect(plan.projects.length).toBeLessThan(referenced.length);
    },
    REPO_SCAN_TIMEOUT_MS,
  );
});
