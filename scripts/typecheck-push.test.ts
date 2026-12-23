// The pre-push typecheck's scope: the pushed files' projects and their dependents, the whole build
// for a root file, nothing for a push no project reads (#1486).

import { describe, expect, test } from 'bun:test';
import { readWorkspaceGraph } from '../packages/cli/src/workspace-graph';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './lib/run';
import {
  afterBuild,
  pushedFiles,
  pushRefusal,
  pushTypecheck,
  readTsconfig,
  referencedProjects,
} from './typecheck-push';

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
        'docs/changelog/unreleased.md',
        'lefthook.yml',
      ]),
    ).toEqual({ mode: 'none' });
  });

  test('a README or doc inside a workspace, or in scripts/, builds nothing', () => {
    expect(pushTypecheck(GRAPH, REFERENCED, ['packages/db/README.md'])).toEqual({ mode: 'none' });
    expect(pushTypecheck(GRAPH, REFERENCED, ['scripts/README.md'])).toEqual({ mode: 'none' });
  });

  test('a root script builds the scripts project alone', () => {
    expect(pushTypecheck(GRAPH, REFERENCED, ['scripts/x.ts', 'wiki/B.md'])).toEqual({
      mode: 'scoped',
      projects: ['scripts'],
    });
  });
});

describe("the pushed files, from git's pre-push lines", () => {
  const ZERO = '0'.repeat(40);
  const A = 'a'.repeat(40);
  const B = 'b'.repeat(40);
  const answering =
    (answers: Readonly<Record<string, string | undefined>>, asked: string[] = []) =>
    async (argv: readonly string[]) => {
      const line = argv.join(' ');
      asked.push(line);
      const output = answers[line];
      return { ok: output !== undefined, output: output ?? 'fatal' };
    };

  // A branch rebased onto main and pushed again: against the remote's old tip it would carry every
  // file main changed since; against its merge base, only its own.
  test('an update is the branch’s own change, from its merge base with origin/main', async () => {
    const C = 'c'.repeat(40);
    const git = answering({
      [`git merge-base ${A} origin/main`]: `${C}\n`,
      [`git diff --name-only --no-renames ${C} ${A}`]: 'packages/db/a.ts\n',
    });
    expect(await pushedFiles(`refs/heads/x ${A} refs/heads/x ${B}\n`, git)).toEqual([
      'packages/db/a.ts',
    ]);
  });

  test('with no merge base, an update falls back to the remote tip', async () => {
    const git = answering({
      [`git diff --name-only --no-renames ${B} ${A}`]: 'packages/db/a.ts\n',
    });
    expect(await pushedFiles(`refs/heads/x ${A} refs/heads/x ${B}\n`, git)).toEqual([
      'packages/db/a.ts',
    ]);
  });

  test('a new branch is diffed against its merge base with origin/main', async () => {
    const git = answering({
      [`git merge-base ${A} origin/main`]: `${B}\n`,
      [`git diff --name-only --no-renames ${B} ${A}`]: 'scripts/x.ts\n',
    });
    expect(await pushedFiles(`refs/heads/x ${A} refs/heads/x ${ZERO}\n`, git)).toEqual([
      'scripts/x.ts',
    ]);
  });

  test('a deletion carries nothing; no line names no file, which is the whole build', async () => {
    const asked: string[] = [];
    expect(await pushedFiles(`(delete) ${ZERO} refs/heads/x ${B}\n`, answering({}, asked))).toEqual(
      [],
    );
    expect(asked).toEqual([]);
    expect(pushTypecheck(GRAPH, REFERENCED, [])).toMatchObject({ mode: 'full' });
  });

  test('a diff git cannot read is undefined, and the caller builds everything', async () => {
    expect(await pushedFiles(`refs/heads/x ${A} refs/heads/x ${B}\n`, answering({}))).toBe(
      undefined,
    );
  });
});

describe('a push the working tree cannot speak for', () => {
  const ZERO = '0'.repeat(40);
  const HEAD = 'a'.repeat(40);
  const OTHER = 'b'.repeat(40);
  const TAG = 'c'.repeat(40);
  const git =
    (status = '') =>
    async (argv: readonly string[]) => {
      const line = argv.join(' ');
      if (line === 'git rev-parse HEAD') return { ok: true, output: `${HEAD}\n` };
      if (line === `git rev-parse --verify --quiet ${HEAD}^{commit}`)
        return { ok: true, output: HEAD };
      if (line === `git rev-parse --verify --quiet ${TAG}^{commit}`)
        return { ok: true, output: HEAD };
      if (line === `git rev-parse --verify --quiet ${OTHER}^{commit}`)
        return { ok: true, output: OTHER };
      if (line.startsWith('git status')) return { ok: true, output: status };
      return { ok: false, output: 'fatal' };
    };

  // With main checked out, `git push origin other` would typecheck main's tree and pass.
  test('another branch is refused, named', async () => {
    const stdin = `refs/heads/main ${HEAD} refs/heads/main ${ZERO}\nrefs/heads/other ${OTHER} refs/heads/other ${ZERO}\n`;
    expect(await pushRefusal(stdin, git())).toStartWith('refs/heads/other is not the checked-out');
  });

  test('an annotated tag on the checked-out commit is peeled and passes', async () => {
    expect(await pushRefusal(`refs/tags/v1 ${TAG} refs/tags/v1 ${ZERO}\n`, git())).toBeUndefined();
  });

  test('the checked-out tip, a deletion and no line at all pass', async () => {
    const stdin = `refs/heads/x ${HEAD} refs/heads/x ${OTHER}\n(delete) ${ZERO} refs/heads/y ${OTHER}\n`;
    expect(await pushRefusal(stdin, git())).toBeUndefined();
    expect(await pushRefusal('', git())).toBeUndefined();
  });

  // A broken commit fixed in the working tree but not committed: tsc would read the fix.
  test('an uncommitted source change is refused; any other file is not', async () => {
    const stdin = `refs/heads/x ${HEAD} refs/heads/x ${OTHER}\n`;
    const dirty = ' M packages/money/src/a.ts\0?? notes.txt\0';
    expect(await pushRefusal(stdin, git(dirty))).toStartWith('packages/money/src/a.ts differs');
    expect(await pushRefusal(stdin, git('?? notes.txt\0'))).toBeUndefined();
  });
});

describe('the verdict once tsc has run', () => {
  const HEAD = 'a'.repeat(40);
  const stdin = `refs/heads/x ${HEAD} refs/heads/x ${'b'.repeat(40)}\n`;
  const git = (status: string) => async (argv: readonly string[]) => {
    const line = argv.join(' ');
    if (line === 'git rev-parse HEAD' || line === `git rev-parse --verify --quiet ${HEAD}^{commit}`)
      return { ok: true, output: HEAD };
    if (line.startsWith('git status')) return { ok: true, output: status };
    return { ok: false, output: 'fatal' };
  };

  // A fix saved while tsc ran may be what it read: the green build no longer speaks for the commit.
  test('a green build over a source saved meanwhile is refused', async () => {
    expect(await afterBuild(0, stdin, git(' M packages/money/src/a.ts\0'))).toEqual({
      code: 1,
      refused: expect.stringContaining('after the typecheck, packages/money/src/a.ts differs'),
    });
  });

  test('a green build over an unchanged tree passes; a red one stays red unasked', async () => {
    expect(await afterBuild(0, stdin, git(''))).toEqual({ code: 0 });
    expect(await afterBuild(2, stdin, git(' M packages/money/src/a.ts\0'))).toEqual({ code: 2 });
  });
});

describe('the hook', () => {
  // lefthook drops a command whose `{push_files}` expands to nothing, so the planner's "no file
  // named is the whole build" would never run: the hook reads git's lines on stdin instead.
  test('runs the planner with no file placeholder, on stdin', async () => {
    const text = await Bun.file(`${repoRoot()}/lefthook.yml`).text();
    const block = text.slice(text.indexOf('    typecheck:'), text.indexOf('    test-typecheck:'));
    expect(block).toContain('run: bun run scripts/typecheck-push.ts\n');
    expect(block).toContain('use_stdin: true');
    expect(block).not.toContain('{push_files}');
  });
});

describe('the root tsconfig, read as tsc reads it', () => {
  test('a comment and a trailing comma are tsconfig, not an error', () => {
    const text = '{\n  // why\n  "references": [{ "path": "./packages/core" },],\n}\n';
    expect(referencedProjects(readTsconfig(text))).toEqual(['packages/core']);
    expect(readTsconfig('{ not json')).toBeUndefined();
  });
});

describe('on this repository', () => {
  test(
    'every referenced project but scripts/ is a workspace, and a change to core is not the whole build',
    async () => {
      const root = repoRoot();
      const referenced = referencedProjects(
        readTsconfig(await Bun.file(`${root}/tsconfig.json`).text()),
      );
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
