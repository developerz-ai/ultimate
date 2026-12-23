// `guards/shipped.json`'s allow rows: a row needs a glob, a reason and a shipped guard; a finding
// inside the glob (and holding `match`, when given) is dropped and counted; a glob that matches no
// file is stale. Every finding this raises is held to the error contract.

import { describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory API; `mkdtemp`/`rm` own a throwaway app root's lifetime.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive; Bun.write takes one already joined.
import { join } from 'node:path';
import { fixSequenceProblem } from './fix-sequence';
import { findingProblem } from './guards';
import { parseShippedConfig, shippedAllowFindings } from './guards-built-in';
import {
  allowInvalidFindings,
  allowStaleFindings,
  dropAllowed,
  holdsToken,
  lineReader,
  locationOf,
} from './guards-built-in-allow';
import type { Finding } from './output';

const NAMES = ['motion-adapter', 'raw-colour'];
const parse = (allow: unknown, severity: unknown = {}) =>
  parseShippedConfig(JSON.stringify({ severity, allow }), NAMES);

const withRoot = async (
  files: Readonly<Record<string, string>>,
  body: (root: string) => Promise<void>,
): Promise<void> => {
  const root = await mkdtemp(join(tmpdir(), 'x-guards-allow-'));
  try {
    for (const [path, text] of Object.entries(files)) await Bun.write(join(root, path), text);
    await body(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const finding = (at: string, cause = `${at} imports three`): Finding => ({
  code: 'X_MOTION_ADAPTER',
  cause,
  fix: 'x verify --only boundaries --json',
  at,
});

describe('unit · guards/shipped.json allow — parse', () => {
  test('a row with a glob and a why reads, beside the severities', () => {
    const row = {
      glob: 'packages/renderer/src/*.ts',
      why: 'the game renderer',
      match: 'three/webgpu',
    };
    const parsed = parse({ 'motion-adapter': [row] }, { 'raw-colour': 'warning' });
    expect(parsed.problems).toEqual([]);
    expect(parsed.allowProblems).toEqual([]);
    expect(parsed.allow).toEqual({ 'motion-adapter': [row] });
    expect(parsed.severity).toEqual({ 'raw-colour': 'warning' });
  });

  test('no allow key is no exception, and no problem', () => {
    const parsed = parseShippedConfig('{"severity":{}}', NAMES);
    expect([parsed.allow, parsed.allowProblems, parsed.problems]).toEqual([{}, [], []]);
  });

  test('each malformed row is its own problem, and a good row beside it still reads', () => {
    const good = { glob: 'apps/web/a.ts', why: 'generated' };
    const parsed = parse({
      'motion-adapter': [{ glob: 'a.ts' }, { why: 'x' }, { glob: 'a.ts', why: ' ' }, good],
      'raw-colour': [{ glob: '../a.ts', why: 'x' }, { glob: 'a', why: 'x', files: [] }, 'a.ts'],
      'raw-color': [good],
      'raw-fetch': good,
    });
    expect(parsed.allow).toEqual({ 'motion-adapter': [good] });
    expect(parsed.allowProblems).toEqual([
      'motion-adapter row 1 states no "why" — an exception with no reason is a hole',
      'motion-adapter row 2 names no "glob", so it covers no file',
      'motion-adapter row 3 states no "why" — an exception with no reason is a hole',
      'raw-colour row 1 has a "glob" outside the app root ("../a.ts")',
      'raw-colour row 2 carries "files", not "glob", "why" or "match"',
      'raw-colour row 3 is not an object { "glob", "why" }',
      '"allow" names "raw-color", not a shipped guard',
      '"allow" names "raw-fetch", not a shipped guard',
    ]);
    // A bad allow row never unreads the file: the codemods that gate on `problems` still run.
    expect(parsed.problems).toEqual([]);
  });

  test('an allow that is not an object, and a guard given no list', () => {
    expect(parse([]).allowProblems).toEqual(['"allow" is not an object of guard → rows']);
    expect(parse({ 'raw-colour': {} }).allowProblems).toEqual([
      '"allow" gives raw-colour no list of rows',
    ]);
  });

  test('a third key is still not one the file reads', () => {
    expect(parseShippedConfig('{"allows":{}}', NAMES).problems).toEqual([
      '"allows" is not a key it reads — "severity" and "allow" are',
    ]);
  });

  test('X_GUARD_ALLOW_INVALID is an instruction', () => {
    const text = '{\n  "severity": {},\n  "allow": {\n    "raw-colour": [{ "why": "w" }]\n  }\n}\n';
    const [invalid] = allowInvalidFindings(['raw-colour row 1 names no "glob"'], text);
    expect(invalid?.code).toBe('X_GUARD_ALLOW_INVALID');
    expect(invalid?.at).toBe('guards/shipped.json');
    expect(findingProblem(invalid)).toBeUndefined();
    // The edit leads: a pasted line that re-runs first re-runs the failure unchanged.
    expect(fixSequenceProblem(invalid?.fix ?? '')).toBeUndefined();
    // At the line the rows are written under, so the fix is a place, not a sentence (fix-prose).
    expect(invalid?.fix).toStartWith('edit guards/shipped.json:3 — ');
  });
});

describe('unit · guards/shipped.json allow — a stale glob', () => {
  test('a glob matching no file is X_GUARD_ALLOW_STALE; one matching a file is not', async () => {
    await withRoot({ 'apps/web/a.ts': 'a\n', 'node_modules/three/a.ts': 'a\n' }, async (root) => {
      const allow = {
        'raw-colour': [
          { glob: 'apps/web/*.ts', why: 'w' },
          { glob: 'apps/web/moved/**', why: 'w' },
          // Installed code is never the app's file: a row only it satisfies covers nothing.
          { glob: '**/three/a.ts', why: 'w' },
        ],
      };
      const stale = await allowStaleFindings(root, allow, JSON.stringify({ allow }, null, 2));
      expect(stale.map((one) => one.code)).toEqual(['X_GUARD_ALLOW_STALE', 'X_GUARD_ALLOW_STALE']);
      expect(stale[0]?.cause).toContain('"apps/web/moved/**"');
      expect(stale[1]?.cause).toContain('"**/three/a.ts"');
      for (const one of stale) {
        expect(findingProblem(one)).toBeUndefined();
        expect(fixSequenceProblem(one.fix)).toBeUndefined();
      }
      // Each at its own row's "glob" line in the file as written.
      expect(stale.map((one) => one.fix.split(' — ')[0])).toEqual([
        'edit guards/shipped.json:9',
        'edit guards/shipped.json:13',
      ]);
    });
  });

  test('one inventory answers every row, the trees that are never source pruned', async () => {
    const files = {
      'apps/web/.hidden/kept.ts': 'a\n',
      '.x/cache/legacy.ts': 'a\n',
      '.git/legacy.ts': 'a\n',
      'packages/a/node_modules/legacy.ts': 'a\n',
    };
    await withRoot(files, async (root) => {
      const allow = {
        'raw-colour': [
          { glob: '**/legacy.ts', why: 'w' },
          { glob: '**/kept.ts', why: 'w' },
        ],
      };
      const stale = await allowStaleFindings(root, allow, JSON.stringify({ allow }, null, 2));
      expect(stale.map((one) => one.cause.includes('"**/legacy.ts"'))).toEqual([true]);
    });
  });

  test('a row naming one path is that file; a glob reads only under its literal prefix', async () => {
    const files = {
      'apps/web/posts/[id]/page.tsx': 'a\n',
      'apps/web/dir/x.ts': 'a\n',
      'node_modules/three/a.ts': 'a\n',
    };
    await withRoot(files, async (root) => {
      const allow = {
        'raw-colour': [
          { glob: String.raw`apps/web/posts/\[id\]/page.tsx`, why: 'w' },
          { glob: 'apps/web/posts/[id]/page.tsx', why: 'w' },
          { glob: 'apps/web/dir', why: 'w' },
          { glob: 'node_modules/three/a.ts', why: 'w' },
          { glob: 'apps/web/posts/**/*.tsx', why: 'w' },
        ],
      };
      const stale = await allowStaleFindings(root, allow, JSON.stringify({ allow }, null, 2));
      // Unescaped, `[id]` is a class matching `posts/i/`; a directory and installed code are no file.
      expect(stale.map((one) => / in (".*?"), which /.exec(one.cause)?.[1])).toEqual([
        '"apps/web/posts/[id]/page.tsx"',
        '"apps/web/dir"',
        '"node_modules/three/a.ts"',
      ]);
    });
  });

  test('shippedAllowFindings reports the unreadable rows and the stale ones together', async () => {
    await withRoot({ 'apps/web/a.ts': 'a\n' }, async (root) => {
      const config = parse({ 'raw-colour': [{ glob: 'gone.ts', why: 'w' }, { glob: 'x' }] });
      expect((await shippedAllowFindings(root, config)).map((one) => one.code)).toEqual([
        'X_GUARD_ALLOW_INVALID',
        'X_GUARD_ALLOW_STALE',
      ]);
    });
  });
});

describe('unit · guards/shipped.json allow — dropping findings', () => {
  const never = async (): Promise<string | undefined> => expect.unreachable('no line is read');

  test('locationOf reads path, path:line and path:line:col', () => {
    expect(locationOf('a/b.ts')).toEqual({ path: 'a/b.ts' });
    expect(locationOf('a/b.ts:12')).toEqual({ path: 'a/b.ts', line: 12 });
    expect(locationOf('a/b.ts:12:3')).toEqual({ path: 'a/b.ts', line: 12 });
    expect(locationOf(undefined)).toBeUndefined();
  });

  test('a finding inside the glob is dropped and counted; one outside is kept', async () => {
    const inside = finding('packages/renderer/src/scene.ts:4');
    const outside = finding('apps/web/app/page.tsx:9');
    const whole = finding('packages/renderer/src/world.ts');
    const rows = [{ glob: 'packages/renderer/**', why: 'the renderer' }];
    expect(await dropAllowed([inside, outside, whole], rows, never)).toEqual({
      kept: [outside],
      allowed: 2,
    });
  });

  test('no rows drops nothing', async () => {
    const all = [finding('a.ts:1')];
    expect(await dropAllowed(all, undefined, never)).toEqual({ kept: all, allowed: 0 });
    expect(await dropAllowed(all, [], never)).toEqual({ kept: all, allowed: 0 });
  });

  test('a finding naming no file is never inside an exception', async () => {
    const nowhere: Finding = { code: 'X_A', cause: 'c', fix: 'x verify' };
    expect(await dropAllowed([nowhere], [{ glob: '**', why: 'w' }], never)).toEqual({
      kept: [nowhere],
      allowed: 0,
    });
  });

  test('match narrows a row to the import it names: the line the finding points at', async () => {
    await withRoot(
      {
        'packages/renderer/src/scene.ts':
          "import { animate } from 'motion';\nconst THREE = await import('three/webgpu');\n",
      },
      async (root) => {
        const gpu = finding('packages/renderer/src/scene.ts:2');
        const motion = finding('packages/renderer/src/scene.ts:1', 'scene.ts:1 imports motion');
        const rows = [{ glob: 'packages/renderer/src/scene.ts', why: 'w', match: 'three/webgpu' }];
        expect(await dropAllowed([gpu, motion], rows, lineReader(root))).toEqual({
          kept: [motion],
          allowed: 1,
        });
      },
    );
  });

  test('match is scoped to the source LINE, as documented: an import sharing it is excused too', async () => {
    // Pinned so a change to it is deliberate: `guard-fork-converge` refuses to write a match row
    // for a line holding a second import, and a hand-written row reads the line it names.
    const both = "import 'three/webgpu'; import { animate } from 'motion';";
    const rows = [{ glob: 'a/x.ts', why: 'w', match: 'three/webgpu' }];
    const findings = [finding('a/x.ts:1'), finding('a/x.ts:1', 'a/x.ts:1 imports motion')];
    expect(await dropAllowed(findings, rows, async () => both)).toEqual({ kept: [], allowed: 2 });
  });

  test('a second row excuses what the first does not', async () => {
    const one = finding('a/x.ts:1');
    const rows = [
      { glob: 'a/x.ts', why: 'w', match: 'not there' },
      { glob: 'a/*.ts', why: 'w' },
    ];
    expect(await dropAllowed([one], rows, async () => undefined)).toEqual({ kept: [], allowed: 1 });
  });
});

describe('unit · guards/shipped.json allow — what a row may not say', () => {
  test('a glob with no literal path segment is refused: it would switch the guard off', () => {
    const parsed = parse({
      'raw-colour': [
        { glob: '**', why: 'w' },
        { glob: '*/**', why: 'w' },
        { glob: '**/*.ts', why: 'w' },
        { glob: '{apps,packages}/**', why: 'w' },
        { glob: 'apps/**', why: 'w' },
        { glob: String.raw`apps/web/\[id\]/**`, why: 'w' },
      ],
    });
    expect(parsed.allow['raw-colour']?.map((row) => row.glob)).toEqual([
      'apps/**',
      String.raw`apps/web/\[id\]/**`,
    ]);
    expect(parsed.allowProblems).toHaveLength(4);
    expect(parsed.allowProblems[0]).toBe(
      'raw-colour row 1 has a "glob" naming no directory or file ("**"): it would excuse the guard everywhere',
    );
  });

  test('match is a whole token on the source line: react never excuses react-dom', async () => {
    const source = [
      "import 'react';",
      "import 'react-dom';",
      "import 'react/jsx-runtime';",
      'import "react";',
      'const reactive = 1;',
      '',
    ].join('\n');
    await withRoot({ 'a.ts': source }, async (root) => {
      const all = [1, 2, 3, 4, 5].map((line) =>
        finding(`a.ts:${line}`, `a.ts:${line} imports react`),
      );
      const rows = [{ glob: 'a.ts', why: 'w', match: 'react' }];
      const { kept, allowed } = await dropAllowed(all, rows, lineReader(root));
      expect(kept.map((one) => one.at)).toEqual(['a.ts:2', 'a.ts:3', 'a.ts:5']);
      expect(allowed).toBe(2);
    });
  });

  // `indexOf('')` never answers -1: a line of token characters alone was scanned for ever.
  test('an empty word is no token of any line', () => {
    for (const line of ['', '//', 'import', "from ''"]) expect(holdsToken(line, '')).toBe(false);
    expect(holdsToken("from 'react'", 'react')).toBe(true);
  });

  test('match never reads the cause: a finding with no line to read is kept', async () => {
    const whole = finding('a.ts', 'a.ts imports three/webgpu');
    const gone = finding('gone.ts:3', 'gone.ts:3 imports three/webgpu');
    const rows = [{ glob: '*.ts', why: 'w', match: 'three/webgpu' }];
    expect(await dropAllowed([whole, gone], rows, async () => undefined)).toEqual({
      kept: [whole, gone],
      allowed: 0,
    });
  });
});
