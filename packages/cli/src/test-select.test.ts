// Selection, tested away from the command that calls it: which positional is a type, what
// `--sample` refuses, and which files each type claims. One file for the decisions `x test` makes
// before anything runs, so a red line here names a selection bug and never a wiring one.

import { describe, expect, test } from 'bun:test';
import { chmodSync } from 'node:fs'; // why: Bun has no chmod.
import { rm } from 'node:fs/promises'; // why: Bun has no recursive remove, only a per-file delete.
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { join } from 'node:path';
import { NoTestFilesError } from './errors-suite';
import type { CommandSpec, ParsedArgs } from './parse';
import { parseArgs } from './parse';
import type { TestFile } from './test-select';
import {
  belongsToType,
  bySizeThenPath,
  discoverTests,
  missingSelection,
  readSample,
  readType,
  sampleFiles,
} from './test-select';
import { thrownBy } from './thrown-by-fixture';

const SPEC: CommandSpec = {
  name: 'test',
  summary: 'fixture',
  usage: 'x test',
  flags: [{ name: 'sample', type: 'string', summary: 'fixture' }],
};

const argsFor = (argv: readonly string[]): ParsedArgs => parseArgs(argv, [SPEC]);

describe('unit · belongsToType', () => {
  test('a typed suffix belongs to its own type and no other', () => {
    expect(belongsToType('a/thing.contract.test.ts', 'contract')).toBe(true);
    expect(belongsToType('a/thing.contract.test.ts', 'live')).toBe(false);
    expect(belongsToType('a/thing.contract.test.ts', 'unit')).toBe(false);
  });

  test('e2e matches both the suffix and the directory form', () => {
    expect(belongsToType('a/thing.e2e.test.ts', 'e2e')).toBe(true);
    expect(belongsToType('e2e/nested/thing.test.ts', 'e2e')).toBe(true);
    expect(belongsToType('e2e/nested/thing.test.ts', 'unit')).toBe(false);
  });

  test('unit is a plain *.test.ts file — none of the five typed suffixes', () => {
    expect(belongsToType('a/thing.test.ts', 'unit')).toBe(true);
    for (const type of ['contract', 'live', 'job', 'e2e', 'eval'] as const) {
      expect(belongsToType('a/thing.test.ts', type)).toBe(false);
    }
  });
});

describe('unit · readType', () => {
  const ROOT = '/work/app';

  test('no positional means every type', () => {
    expect(readType(undefined, ROOT)).toBeUndefined();
  });

  test('a real type passes through unchanged', () => {
    expect(readType('contract', ROOT)).toBe('contract');
  });

  test('an unknown type throws X_CLI_BAD_FLAG and suggests the nearest real type', () => {
    const failure = thrownBy(() => readType('contrat', ROOT));
    expect(failure.code).toBe('X_CLI_BAD_FLAG');
    expect(failure.fix).toBe('x test contract');
  });

  test('a path is the filter it was meant as, never the whole unit suite', () => {
    const failure = thrownBy(() => readType('./apps/web/app/post/service.test.ts', ROOT));
    expect(failure.code).toBe('X_CLI_BAD_FLAG');
    expect(failure.fix).toBe('x test --filter apps/web/app/post/service.test.ts');
    expect(thrownBy(() => readType('apps/web/app/(shop)', ROOT)).fix).toBe(
      "x test --filter 'apps/web/app/(shop)'",
    );
  });

  // An editor hands out both, and as a substring of a root-relative path neither matches a file.
  test('an absolute path and a line number are cut to what --filter can match', () => {
    const fixOf = (raw: string) => thrownBy(() => readType(raw, ROOT)).fix;
    const file = 'apps/web/app/post/service.test.ts';
    expect(fixOf(`/work/app/${file}`)).toBe(`x test --filter ${file}`);
    expect(fixOf(`${file}:12`)).toBe(`x test --filter ${file}`);
    expect(fixOf(`/work/app/${file}:12:5`)).toBe(`x test --filter ${file}`);
    // A file by its name alone, as a runner prints it and as somebody types it.
    expect(fixOf('service.test.ts')).toBe('x test --filter service.test.ts');
    expect(fixOf('card.test.tsx:12:5')).toBe('x test --filter card.test.tsx');
    // Another checkout's file: told as it was typed, never as a path that climbs out of this one.
    expect(fixOf('/work/app-two/a.test.ts')).toBe('x test --filter /work/app-two/a.test.ts');
  });

  test('a type with no close match still gets a runnable fix', () => {
    const failure = thrownBy(() => readType('totallybogus', ROOT));
    expect(failure.code).toBe('X_CLI_BAD_FLAG');
    expect(failure.fix).toBe('x test unit');
  });
});

describe('unit · readSample', () => {
  test('no --sample flag means no sampling', () => {
    expect(readSample(argsFor(['test']))).toBeUndefined();
  });

  test('a positive integer parses through', () => {
    expect(readSample(argsFor(['test', '--sample', '3']))).toBe(3);
  });

  test('0 is refused — sampling nothing is not a valid signal', () => {
    expect(thrownBy(() => readSample(argsFor(['test', '--sample', '0']))).code).toBe(
      'X_CLI_BAD_FLAG',
    );
  });

  test('a non-integer is refused, not silently truncated', () => {
    expect(thrownBy(() => readSample(argsFor(['test', '--sample', 'abc']))).code).toBe(
      'X_CLI_BAD_FLAG',
    );
    expect(thrownBy(() => readSample(argsFor(['test', '--sample', '2.5']))).code).toBe(
      'X_CLI_BAD_FLAG',
    );
    expect(thrownBy(() => readSample(argsFor(['test', '--sample', '-1']))).code).toBe(
      'X_CLI_BAD_FLAG',
    );
  });
});

describe('unit · missingSelection', () => {
  test('neither type nor filter carries nothing extra — todays exact behaviour', () => {
    expect(missingSelection(undefined, undefined)).toEqual({});
  });

  test('type alone is named', () => {
    expect(missingSelection('contract', undefined)).toEqual({ type: 'contract' });
  });

  test('filter alone is named', () => {
    expect(missingSelection(undefined, 'cache')).toEqual({ filter: 'cache' });
  });

  test('both are named together', () => {
    expect(missingSelection('contract', 'cache')).toEqual({ type: 'contract', filter: 'cache' });
  });

  test('the error it feeds names both, so a caller knows which half emptied the set', () => {
    const failure = new NoTestFilesError({
      root: '/repo',
      ...missingSelection('contract', 'cache'),
    });
    expect(failure.cause).toBe('no *.test.ts files of type contract matching "cache" under /repo');
  });
});

describe('unit · sampleFiles', () => {
  const files: readonly TestFile[] = [
    { path: 'b.test.ts', bytes: 200 },
    { path: 'a.test.ts', bytes: 200 },
    { path: 'c.test.ts', bytes: 900 },
    { path: 'd.test.ts', bytes: 50 },
  ];

  test('keeps at most N, largest first — the same order planShards relies on', () => {
    expect(sampleFiles(files, 2).map((file) => file.path)).toEqual(
      [...files]
        .sort(bySizeThenPath)
        .slice(0, 2)
        .map((file) => file.path),
    );
    expect(sampleFiles(files, 2).length).toBe(2);
  });

  test('never fails when N exceeds the file count — "at most", not "exactly"', () => {
    expect(sampleFiles(files, 99).length).toBe(files.length);
  });

  test('deterministic: two calls over the same input pick the same files', () => {
    expect(sampleFiles(files, 2).map((file) => file.path)).toEqual(
      sampleFiles(files, 2).map((file) => file.path),
    );
  });
});

describe('unit · discoverTests sees every test file the root runner sees', () => {
  test('scripts guard suites remain in unit discovery', async () => {
    const root = join(tmpdir(), `ultimate-test-select-${Bun.randomUUIDv7()}`);
    try {
      await Bun.write(join(root, 'scripts/guard.test.ts'), 'export {};\n');
      const paths = (await discoverTests(root, undefined, 'unit')).map((file) => file.path);
      expect(paths).toContain('scripts/guard.test.ts');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // Zero `.test.tsx` exist today, which is exactly why the gap was invisible: `TEST_GLOB` was
  // `**/*.test.ts`, so a JSX test would be dropped from the gate's parallel unit/contract/job
  // steps — green over a file that never executed — while `bun run test` ran it and failed.
  test('a .test.tsx file is discovered and typed like its .ts twin', async () => {
    const root = join(tmpdir(), `ultimate-test-select-${Bun.randomUUIDv7()}`);
    await Bun.write(join(root, 'button.test.tsx'), 'export {};\n');
    await Bun.write(join(root, 'api.contract.test.tsx'), 'export {};\n');
    await Bun.write(join(root, 'plain.test.ts'), 'export {};\n');
    try {
      const paths = (await discoverTests(root)).map((file) => file.path).sort();
      expect(paths).toEqual(['api.contract.test.tsx', 'button.test.tsx', 'plain.test.ts']);
      expect(
        (await discoverTests(root, undefined, 'unit')).map((file) => file.path).sort(),
      ).toEqual(['button.test.tsx', 'plain.test.ts']);
      expect((await discoverTests(root, undefined, 'contract')).map((file) => file.path)).toEqual([
        'api.contract.test.tsx',
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('unit · discoverTests anchors the repo-only ignores at the root (s2-cli #4)', () => {
  // `x g resource build` writes `apps/web/app/build/…` and `x g resource example` the page
  // `apps/web/app/examples/…`: an ignore list matched at any depth dropped both slices' tests from
  // `x test` and from the gate's parallel steps, which select through this same function.
  // `x test` beside a running `x dev`: a data directory another user owns, or one that is gone a
  // moment later, took the whole selection down (`ENOENT … .x/pgdata/pg_replslot`, a CI run of
  // 2026-12-24). It is ignored, so it is not opened.
  test('an ignored directory is not even opened', async () => {
    const root = join(tmpdir(), `ultimate-test-select-${Bun.randomUUIDv7()}`);
    const closed = join(root, '.x/pgdata');
    await Bun.write(join(root, 'a.test.ts'), 'export {};\n');
    await Bun.write(join(closed, 'PG_VERSION'), '17\n');
    chmodSync(closed, 0o000);
    try {
      expect((await discoverTests(root)).map((file) => file.path)).toEqual(['a.test.ts']);
    } finally {
      chmodSync(closed, 0o700);
      await rm(root, { recursive: true, force: true });
    }
  });

  test('a slice named build, example or dummy is discovered; the root directories are not', async () => {
    const root = join(tmpdir(), `ultimate-test-select-${Bun.randomUUIDv7()}`);
    const kept = [
      'apps/web/app/build/service.test.ts',
      'apps/web/app/builds/page.test.tsx',
      'apps/web/app/examples/page.test.tsx',
      'apps/web/app/example/actions/create-example.contract.test.ts',
      'apps/web/app/dummy/service.test.ts',
    ];
    const dropped = [
      'build/out.test.ts',
      'examples/dummy/apps/web/a.test.ts',
      'dummy/social-media-clone/b.test.ts',
      'dist/c.test.ts',
      'packages/ui/dist/d.test.ts',
      'node_modules/pkg/e.test.ts',
      'packages/ui/node_modules/pkg/f.test.ts',
    ];
    for (const path of [...kept, ...dropped]) await Bun.write(join(root, path), 'export {};\n');
    try {
      const paths = (await discoverTests(root)).map((file) => file.path).sort();
      expect(paths).toEqual([...kept].sort());
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
