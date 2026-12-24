// The guard-fork-converge codemod: a fork of a shipped guard that only excludes paths or one
// import specifier (frozen, never re-rendered) becomes allow rows and the shipped guard runs again;
// a fork that changes the rule is reported and kept, byte for byte.

import { describe, expect, test } from 'bun:test';
import { parseShippedConfig, SHIPPED_GUARD_CONFIG } from '../guards-built-in';
import { shippedGuardSource } from '../templates/scaffold-guards';
import { memoryCodemodApp } from './codemod';
import { carriedWhy, codemod, convergeForks } from './guard-fork-converge';
import { classifyFork } from './guard-fork-converge-exclusions';
import {
  FROZEN_FORK_MOTION_ADAPTER,
  FROZEN_SHIPPED_MOTION_ADAPTER,
} from './guard-fork-converge-frozen-fixture';

const FORK = 'guards/app-motion-adapter.ts';
const frozen = () => [{ source: FROZEN_SHIPPED_MOTION_ADAPTER }];
/** The released test, frozen: the fork's companion is it with the import pointed at the fork. */
const FROZEN_TEST = "import { motionAdapter } from './motion-adapter';\n";
const shippedTestOf = (_name: string, text: string): boolean => text === FROZEN_TEST;
const converge = (app: Parameters<typeof convergeForks>[0]) =>
  convergeForks(app, frozen, shippedTestOf);
const config = (severity: Record<string, string>, allow?: unknown): string =>
  `${JSON.stringify(allow === undefined ? { severity } : { severity, allow }, null, 2)}\n`;

const castle = (fork = FROZEN_FORK_MOTION_ADAPTER, extra: Record<string, string> = {}) =>
  memoryCodemodApp({
    [SHIPPED_GUARD_CONFIG]: config({ 'runtime-pin': 'warning', 'motion-adapter': 'off' }),
    [FORK]: fork,
    'guards/app-motion-adapter.test.ts': "import { motionAdapter } from './app-motion-adapter';\n",
    'packages/renderer/src/scene.ts': "const THREE = await import('three/webgpu');\n",
    'packages/renderer/src/generated/nodes.ts': "import 'three';\n",
    ...extra,
  });

describe('unit · codemod guard-fork-converge', () => {
  test('an exclusion-only fork becomes allow rows, the shipped guard runs again, and it stays', async () => {
    const app = castle();
    expect(await converge(app)).toEqual({
      changed: [FORK, 'guards/app-motion-adapter.test.ts', SHIPPED_GUARD_CONFIG],
      skipped: [],
    });
    expect(app.files[FORK]).toBeUndefined();
    const written = app.files[SHIPPED_GUARD_CONFIG] ?? '';
    expect(JSON.parse(written)).toEqual({
      // "off" existed for the fork's sake: gone, so the guard reports as it ships.
      severity: { 'runtime-pin': 'warning' },
      allow: {
        'motion-adapter': [
          // No comment above the exclusion itself, and a file that is gone gets no row.
          { glob: 'packages/renderer/src/generated/nodes.ts', why: carriedWhy('motion-adapter') },
          {
            glob: 'packages/renderer/src/scene.ts',
            why: 'The WebGPU game renderer is the one place three is the product, not decoration.',
            match: 'three/webgpu',
          },
        ],
      },
    });
    const parsed = parseShippedConfig(written);
    expect([parsed.problems, parsed.allowProblems]).toEqual([[], []]);
    expect(await converge(app)).toEqual({ changed: [], skipped: [] });
  });

  test('a fork that changes the rule is reported and kept', async () => {
    const edited = FROZEN_FORK_MOTION_ADAPTER.replace('three: GPU_FIX,\n', '');
    expect(edited).not.toBe(FROZEN_FORK_MOTION_ADAPTER);
    const app = castle(edited);
    const before = { ...app.files };
    const result = await converge(app);
    expect(result.changed).toEqual([]);
    expect(result.skipped).toEqual([
      {
        path: FORK,
        reason:
          "kept as this app's own guard: it changes or removes a line of the shipped rule (`three: GPU_FIX,`), which no allow row can restate",
      },
    ]);
    expect(app.files).toEqual(before);
  });

  test('added logic that is not an exclusion keeps the fork, each for its own reason', () => {
    const cases: readonly [string, string, RegExp][] = [
      [
        'a new rule',
        "      if (match[2] === 'three' && file.source.length > 9) continue;\n",
        /not a path or specifier test \(`file\.source\.length > 9`\)/,
      ],
      ['no path', "      if (match[2] === 'three/webgpu') continue;\n", /other than a path/],
      [
        // `engine` is `three` for `three/webgpu` too, and a row's match is a token on the line.
        'a derived value',
        "      if (file.path === 'a.ts' && engine === 'three') continue;\n",
        /compares `engine`, not a capture read off the source line/,
      ],
      [
        // `file.source` is the whole file, never a token on a line: the skip never fired.
        'a file-level read',
        "      if (file.path === 'a.ts' && file.source === 'three/webgpu') continue;\n",
        /compares `file\.source`, not a capture read off the source line/,
      ],
      ['a statement', '      findings.length = 0;\n', /adds logic that is not .* exclusion/],
      [
        'a regex',
        '      if (/renderer/.test(file.path)) continue;\n',
        /not a path or specifier test/,
      ],
    ];
    for (const [label, line, reason] of cases) {
      const fork = FROZEN_SHIPPED_MOTION_ADAPTER.replace(
        '      const at = `',
        `${line}      const at = \``,
      );
      expect(fork, label).not.toBe(FROZEN_SHIPPED_MOTION_ADAPTER);
      const verdict = classifyFork(FROZEN_SHIPPED_MOTION_ADAPTER, fork);
      expect(verdict.kind, label).toBe('keep');
      expect(verdict.kind === 'keep' ? verdict.reason : '', label).toMatch(reason);
    }
  });

  // An empty "match" is refused by the gate (X_GUARD_ALLOW_INVALID), and searching a line for ''
  // never ended: the hop hung on the first line of token characters alone, a bare `//`.
  test('an exclusion on an empty capture keeps the fork, with a bare // in the file it names', async () => {
    const loop = /\n( *)for \(const match of [^;\n]*\.matchAll\([^\n]*\{\n/.exec(
      FROZEN_SHIPPED_MOTION_ADAPTER,
    );
    const at = (loop?.index ?? 0) + (loop?.[0].length ?? 0);
    expect(at).toBeGreaterThan(0);
    const skip =
      "if (file.path === 'packages/renderer/src/scene.ts' && match[2] === '') continue;\n";
    const fork = `${FROZEN_SHIPPED_MOTION_ADAPTER.slice(0, at)}${skip}${FROZEN_SHIPPED_MOTION_ADAPTER.slice(at)}`;
    const app = castle(fork, { 'packages/renderer/src/scene.ts': 'const a = 1\n//\n' });
    const before = { ...app.files };
    const result = await converge(app);
    expect(result.changed).toEqual([]);
    expect(result.skipped.map((skipped) => skipped.path)).toEqual([FORK]);
    expect(result.skipped[0]?.reason).toContain('excludes an empty capture');
    expect(app.files).toEqual(before);
  });

  test('a directory prefix becomes a ** glob; comments and the summary are not the rule', () => {
    const fork = FROZEN_SHIPPED_MOTION_ADAPTER.replace(
      '    const text = blankScript(file.source);\n',
      "    // vendored\n    if (file.path.startsWith('packages/vendor/')) continue;\n    const text = blankScript(file.source);\n",
    );
    expect(classifyFork(FROZEN_SHIPPED_MOTION_ADAPTER, fork)).toEqual({
      kind: 'exclusions',
      rows: [{ glob: 'packages/vendor/**', why: 'vendored' }],
    });
    expect(classifyFork(FROZEN_SHIPPED_MOTION_ADAPTER, FROZEN_SHIPPED_MOTION_ADAPTER)).toEqual({
      kind: 'exclusions',
      rows: [],
    });
  });

  test('a fork another guard imports is kept, and says who', async () => {
    const app = castle(FROZEN_FORK_MOTION_ADAPTER, {
      'guards/engine-list.ts': "import { blankScript } from './app-motion-adapter';\n",
    });
    const result = await converge(app);
    expect(result.changed).toEqual([]);
    expect(result.skipped[0]?.reason).toContain('guards/engine-list.ts imports it');
    expect(app.files[FORK]).toBe(FROZEN_FORK_MOTION_ADAPTER);
  });

  test('existing allow rows stay, a guardBaseline follows the rule home, a non-"off" row stays', async () => {
    const app = castle(FROZEN_FORK_MOTION_ADAPTER, {
      [SHIPPED_GUARD_CONFIG]: config(
        { 'motion-adapter': 'warning' },
        { 'raw-fetch': [{ glob: 'packages/renderer/src/scene.ts', why: 'held' }] },
      ),
      'x.verify.json': JSON.stringify({ guardBaseline: { 'app-motion-adapter': 2, other: 1 } }),
    });
    const result = await converge(app);
    expect(result.changed).toContain('x.verify.json');
    const written = JSON.parse(app.files[SHIPPED_GUARD_CONFIG] ?? '') as {
      severity: unknown;
      allow: Record<string, unknown[]>;
    };
    expect(written.severity).toEqual({ 'motion-adapter': 'warning' });
    expect(written.allow['raw-fetch']).toEqual([
      { glob: 'packages/renderer/src/scene.ts', why: 'held' },
    ]);
    expect(written.allow['motion-adapter']).toHaveLength(2);
    expect(JSON.parse(app.files['x.verify.json'] ?? '')).toEqual({
      guardBaseline: { 'motion-adapter': 2, other: 1 },
    });
  });

  test("today's shipped guard: an exclusion written into it converges through the codemod itself", async () => {
    const shipped = shippedGuardSource('raw-fetch') ?? '';
    const at = shipped.indexOf("const CODE = 'X_RAW_FETCH';");
    expect(at).toBeGreaterThan(0);
    const fork = `${shipped.slice(0, at)}const VENDOR = 'apps/web/api/vendor.ts';\n${shipped.slice(at)}`;
    expect(classifyFork(shipped, fork)).toEqual({ kind: 'exclusions', rows: [] });
    const app = memoryCodemodApp({
      [SHIPPED_GUARD_CONFIG]: config({ 'raw-fetch': 'off' }),
      'guards/app-raw-fetch.ts': fork,
    });
    expect(await codemod.run(app)).toEqual({
      changed: ['guards/app-raw-fetch.ts', SHIPPED_GUARD_CONFIG],
      skipped: [],
    });
    expect(JSON.parse(app.files[SHIPPED_GUARD_CONFIG] ?? '')).toEqual({ severity: {} });
  });

  test('no config, no fork, an unreadable config: nothing is touched', async () => {
    expect(await codemod.run(memoryCodemodApp({ [FORK]: 'x' }))).toEqual({
      changed: [],
      skipped: [],
    });
    const own = memoryCodemodApp({ [SHIPPED_GUARD_CONFIG]: '{', 'guards/app-rule.ts': 'x' });
    expect(await codemod.run(own)).toEqual({ changed: [], skipped: [] });
    const broken = memoryCodemodApp({ [SHIPPED_GUARD_CONFIG]: '{', [FORK]: 'x' });
    const result = await codemod.run(broken);
    expect(result.changed).toEqual([]);
    expect(result.skipped[0]?.reason).toContain('does not parse');
    expect(broken.files[FORK]).toBe('x');
  });

  test('a route directory in an exclusion is escaped, so the row still covers posts/[id]/', async () => {
    const fork = FROZEN_SHIPPED_MOTION_ADAPTER.replace(
      '    const text = blankScript(file.source);\n',
      "    // the editor is a canvas\n    if (file.path.startsWith('apps/web/app/posts/[id]/')) continue;\n    if (file.path === 'apps/web/app/tags/[slug]/page.tsx') continue;\n    const text = blankScript(file.source);\n",
    );
    const app = memoryCodemodApp({
      [SHIPPED_GUARD_CONFIG]: config({ 'motion-adapter': 'off' }),
      [FORK]: fork,
      'apps/web/app/posts/[id]/page.tsx': "import 'three';\n",
      'apps/web/app/tags/[slug]/page.tsx': "import 'three';\n",
    });
    expect((await converge(app)).changed).toContain(FORK);
    const written = parseShippedConfig(app.files[SHIPPED_GUARD_CONFIG] ?? '');
    expect(written.allowProblems).toEqual([]);
    const globs = (written.allow['motion-adapter'] ?? []).map((row) => row.glob);
    expect(globs).toEqual([
      String.raw`apps/web/app/posts/\[id\]/**`,
      String.raw`apps/web/app/tags/\[slug\]/page.tsx`,
    ]);
    expect(new Bun.Glob(globs[0] ?? '').match('apps/web/app/posts/[id]/page.tsx')).toBe(true);
    expect(new Bun.Glob(globs[0] ?? '').match('apps/web/app/posts/i/page.tsx')).toBe(false);
    expect(new Bun.Glob(globs[1] ?? '').match('apps/web/app/tags/[slug]/page.tsx')).toBe(true);
  });

  test('a guardBaseline held under both names is summed, never one count dropped', async () => {
    const app = castle(FROZEN_FORK_MOTION_ADAPTER, {
      'x.verify.json': JSON.stringify({
        guardBaseline: { 'motion-adapter': 3, 'app-motion-adapter': 2, other: 1 },
      }),
    });
    await converge(app);
    expect(JSON.parse(app.files['x.verify.json'] ?? '')).toEqual({
      guardBaseline: { 'motion-adapter': 5, other: 1 },
    });
  });
  test('a name the shipped rule binds straight to the specifier is the specifier as written', () => {
    const shipped = FROZEN_SHIPPED_MOTION_ADAPTER.replace(
      '      const at = `',
      "      const specifier = match[2] ?? '';\n      const at = `",
    );
    const fork = shipped.replace(
      '      const at = `',
      "      if (file.path === 'a.ts' && specifier === 'three') continue;\n      const at = `",
    );
    expect(classifyFork(shipped, fork)).toEqual({
      kind: 'exclusions',
      rows: [{ glob: 'a.ts', match: 'three' }],
    });
  });

  test('a specifier row on a line holding a second import keeps the fork', async () => {
    const app = castle(FROZEN_FORK_MOTION_ADAPTER, {
      'packages/renderer/src/scene.ts':
        "import 'three/webgpu'; import { animate } from 'motion';\n",
    });
    const result = await converge(app);
    expect(result.changed).toEqual([]);
    expect(result.skipped[0]?.reason).toContain(
      'packages/renderer/src/scene.ts:1 imports more than three/webgpu on one line',
    );
    expect(app.files[FORK]).toBe(FROZEN_FORK_MOTION_ADAPTER);
  });

  test('a guard importing the fork by any relative spelling keeps it', async () => {
    const app = castle(FROZEN_FORK_MOTION_ADAPTER, {
      'guards/engine-list.ts': "import { blankScript } from '../guards/app-motion-adapter';\n",
    });
    const result = await converge(app);
    expect(result.changed).toEqual([]);
    expect(result.skipped[0]?.reason).toContain('guards/engine-list.ts imports it');
  });

  test("a companion test holding the app's own cases keeps the fork and the test", async () => {
    const own = `${FROZEN_TEST.replace('./motion-adapter', './app-motion-adapter')}test('scene', () => {});\n`;
    const app = castle(FROZEN_FORK_MOTION_ADAPTER, { 'guards/app-motion-adapter.test.ts': own });
    const result = await converge(app);
    expect(result.changed).toEqual([]);
    expect(result.skipped[0]?.reason).toContain(
      'guards/app-motion-adapter.test.ts holds cases the shipped test does not',
    );
    expect(app.files['guards/app-motion-adapter.test.ts']).toBe(own);
    expect(app.files[FORK]).toBe(FROZEN_FORK_MOTION_ADAPTER);
  });

  test('a match token on a line whose one import is another specifier keeps the fork', async () => {
    const app = castle(FROZEN_FORK_MOTION_ADAPTER, {
      'packages/renderer/src/scene.ts': "import 'motion'; // three/webgpu\n",
    });
    const result = await converge(app);
    expect(result.changed).toEqual([]);
    expect(result.skipped[0]?.reason).toContain(
      "packages/renderer/src/scene.ts:1 holds three/webgpu but imports 'motion'",
    );
    expect(app.files[FORK]).toBe(FROZEN_FORK_MOTION_ADAPTER);
  });

  test('a package script selecting the companion test keeps the fork and the test', async () => {
    const app = castle(FROZEN_FORK_MOTION_ADAPTER, {
      'package.json': JSON.stringify({
        scripts: { 'test:guard': 'bun test ./guards/app-motion-adapter.test.ts' },
      }),
    });
    const result = await converge(app);
    expect(result.changed).toEqual([]);
    expect(result.skipped[0]?.reason).toContain('package.json scripts.test:guard selects it');
    expect(app.files['guards/app-motion-adapter.test.ts']).toBeDefined();
  });

  test('every fork is judged from one read of each app file', async () => {
    const app = castle(FROZEN_FORK_MOTION_ADAPTER, {
      'guards/app-raw-colour.ts': FROZEN_FORK_MOTION_ADAPTER,
      'apps/web/x.ts': 'export const x = 1;\n',
    });
    let reads = 0;
    const counted = {
      ...app,
      read: (path: string) => {
        if (path === 'apps/web/x.ts') reads += 1;
        return app.read(path);
      },
    };
    const result = await converge(counted);
    expect(result.changed).toContain('guards/app-raw-colour.ts');
    expect(result.changed).toContain(FORK);
    expect(reads).toBe(1);
  });
});
