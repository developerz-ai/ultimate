// The boundaries guards share reads, compiled sheets and text masks within a run without changing
// the findings or warnings that gate reports.

import { describe, expect, spyOn, test } from 'bun:test';
// why: Bun ships no temp-directory API; `mkdtemp`/`rm` own a throwaway app root's lifetime.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { APP_CONFIG_FILE } from '@ultimat3/core';
import { asset, setAssetResolver } from '@ultimat3/render';
import { CLI_COMMAND_ENV } from './cli-runner';
import { type GuardSources, guardSources } from './guard-sources';
import { GUARD_DIR, type Guard, guardFindings, guardReport } from './guards';
import { SHIPPED_GUARD_CONFIG } from './guards-built-in';
import { SHIPPED_GUARD_NAMES } from './guards-shipped-names';
import { shippedGuardSource } from './templates/scaffold-guards';

const withApp = async (
  files: Readonly<Record<string, string>>,
  body: (root: string) => Promise<void>,
): Promise<void> => {
  const root = await mkdtemp(join(tmpdir(), 'x-guard-sources-'));
  try {
    for (const [path, contents] of Object.entries(files))
      await Bun.write(join(root, path), contents);
    await body(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

test.each(['warning', 'error'] as const)(
  'boundaries preserves ordered finding and warning bytes with raw-fetch at %s',
  async (mode) => {
    const severity = Object.fromEntries(SHIPPED_GUARD_NAMES.map((name) => [name, 'off']));
    severity['raw-fetch'] = mode;
    severity['raw-z-index'] = 'warning';
    const ts =
      "// fetch(url);\nconst example = 'fetch(url)';\nexport const ping = () => fetch(url);\n";
    const scss = '/* z-index: 5; */\n.menu { z-index: 200; }\n';
    const fetches = ['a', 'b'].map((name) => {
      const at = `apps/web/api/${name}.ts:3`;
      return {
        code: 'X_RAW_FETCH',
        cause: `${at} calls fetch with no signal in its own options, so the call outlives the request that made it: a stalled vendor holds the handler, the drain and a socket`,
        fix: `call outbound({ url, vendor, dial: 'public', deadlineMs: 10_000 }) from @ultimat3/core/outbound in place of the fetch at ${at}, or pass { signal: ctx.signal } in its options — then: x verify --only boundaries`,
        at,
      };
    });
    const warnings = [
      ...(mode === 'warning'
        ? fetches.map(({ at, code, cause, fix }) => `${at}: ${code} ${cause} — fix: ${fix}`)
        : []),
      ...['a', 'b'].map((name) => {
        const at = `apps/web/${name}.module.scss:2`;
        return `${at}: X_RAW_Z_INDEX ${at} writes \`z-index: 200\` — a number only this file knows, on no ladder another layer can be placed against — fix: z-index: tokens.z(dropdown) — at ${at} (layers: base raised sticky dropdown drawer dialog popover tooltip toast skip-nav), then: x verify --only boundaries`;
      }),
    ];
    await withApp(
      {
        [APP_CONFIG_FILE]: "export const config = { name: 'fixture' };\n",
        'package.json': JSON.stringify({ engines: { bun: '1.4.4' } }),
        [SHIPPED_GUARD_CONFIG]: JSON.stringify({ severity }),
        'apps/web/api/b.ts': ts,
        'apps/web/api/a.ts': ts,
        'apps/web/b.module.scss': scss,
        'apps/web/a.module.scss': scss,
      },
      async (root) => {
        const bin = join(import.meta.dir, 'bin.ts');
        const proc = Bun.spawn(
          [process.execPath, bin, 'verify', '--only', 'boundaries', '--json'],
          {
            cwd: root,
            // Keep the fixture's fix commands independent of the checkout's absolute path.
            env: { ...Bun.env, [CLI_COMMAND_ENV]: 'x' },
            stdout: 'pipe',
            stderr: 'pipe',
          },
        );
        const [stdout, stderr, code] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        const result = JSON.parse(stdout) as {
          steps?: readonly { name: string; findings: unknown; warnings: unknown }[];
        };
        expect(
          result.steps?.map((step) => step.name),
          stderr,
        ).toEqual(['boundaries']);
        expect(JSON.stringify(result.steps?.[0]?.findings)).toBe(
          JSON.stringify(mode === 'error' ? fetches : []),
        );
        expect(JSON.stringify(result.steps?.[0]?.warnings)).toBe(JSON.stringify(warnings));
        expect(code).toBe(mode === 'error' ? 1 : 0);
      },
    );
  },
  30_000,
);

test('two installed guards that share a key blank a sheet once between them', async () => {
  const severity = Object.fromEntries(SHIPPED_GUARD_NAMES.map((name) => [name, 'off']));
  severity['raw-shadow'] = 'warning';
  severity['raw-z-index'] = 'warning';
  const scss = '/* z-index: 5; */\n.menu { z-index: 200; box-shadow: 0 1px 2px black; }\n';
  await withApp(
    {
      [SHIPPED_GUARD_CONFIG]: JSON.stringify({ severity }),
      'apps/web/a.module.scss': scss,
    },
    async (root) => {
      // The scanner itself and not the memo: each run of it begins with this call on the sheet.
      const scans = spyOn(String.prototype, 'replaceAll');
      try {
        const { warnings } = await guardReport(root);
        expect(warnings.map((one) => one.code)).toEqual(['X_RAW_SHADOW', 'X_RAW_Z_INDEX']);
        expect(scans.mock.contexts.filter((text) => String(text) === scss)).toHaveLength(1);
      } finally {
        scans.mockRestore();
      }
    },
  );
});

test('emitted TS guards share a mask per text and mode, only within a run', async () => {
  const emitted = (name: string): string => {
    const source = shippedGuardSource(name) ?? expect.unreachable(`missing guard ${name}`);
    // Count entries into the actual scanner, not calls to the memo adapter.
    const start = 'export const blankScript = (text: string, strings = false): string => {';
    expect(source).toContain(start);
    return source.replace(
      start,
      `export const maskRuns: boolean[] = [];\n${start}\n  maskRuns.push(strings);`,
    );
  };
  const one = `${GUARD_DIR}/one.ts`;
  const two = `${GUARD_DIR}/two.ts`;
  const three = `${GUARD_DIR}/three.ts`;
  const text = "// requestAnimationFrame(tick);\nconst sample = 'requestAnimationFrame(tick)';\n";
  await withApp(
    {
      [one]: emitted('animated-layout-script'),
      [two]: emitted('raw-motion-script'),
      [three]: emitted('raw-frame-loop'),
      [SHIPPED_GUARD_CONFIG]: JSON.stringify({
        severity: Object.fromEntries(SHIPPED_GUARD_NAMES.map((name) => [name, 'off'])),
      }),
      'apps/web/api/a.ts': text,
      'apps/web/api/b.ts': text,
    },
    async (root) => {
      type Emitted = { blankScript: unknown; maskRuns: boolean[]; guard: Guard };
      const first: Emitted = await import(join(root, one));
      const second: Emitted = await import(join(root, two));
      const third: Emitted = await import(join(root, three));
      expect(first.blankScript).toBeFunction();
      expect(second.blankScript).toBeFunction();
      expect(first.blankScript).not.toBe(second.blankScript);
      expect(await guardFindings(root)).toEqual([]);
      expect([first.maskRuns, second.maskRuns, third.maskRuns]).toEqual([[false], [], [true]]);
      expect(await guardFindings(root)).toEqual([]);
      expect([first.maskRuns, second.maskRuns, third.maskRuns]).toEqual([
        [false, false],
        [],
        [true, true],
      ]);

      const oldSources: GuardSources = {
        files: async () => [
          { path: 'apps/web/api/old.ts', text: `${text}requestAnimationFrame(tick);` },
        ],
        compiled: async () => undefined,
      };
      expect(await third.guard.check(root, oldSources)).toMatchObject([
        { code: 'X_RAW_FRAME_LOOP', at: 'apps/web/api/old.ts:3' },
      ]);
      expect(third.maskRuns).toEqual([true, true, true]);
    },
  );
});

test('every emitted transform under a shared key produces identical bytes', async () => {
  const corpus = [
    '',
    'plain code; // comment\nnext();',
    '/* block\ncomment */ code(); /* unterminated',
    `const a = 'single \\' quote'; const b = "double \\" quote";`,
    `const t = \`template\n\${value} // text\`; // tail\n`,
    'const url = "https://example.test/a"; url: https://example.test; x//tail\n',
    '// line\r\n/* block\r\n */ "quoted";\r\nnext();',
    '"/* quoted */"; \'// quoted\'; `escaped \\` quote`; 🎉',
  ];
  const files: Record<string, string> = {};
  for (const name of SHIPPED_GUARD_NAMES) {
    const source = shippedGuardSource(name) ?? expect.unreachable(`missing guard ${name}`);
    // Export the actual callbacks passed at every keyed call site, including private blankers.
    const calls = [...source.matchAll(/memo\?\.\((\w+), [^,\n]+, '(x:[^']+)'\)/g)];
    expect(calls.length, name).toBe([...source.matchAll(/'x:[^']+'/g)].length);
    if (calls.length > 0)
      files[`${name}.ts`] = `${source}\nexport const masks = [${calls
        .map((call) => `{ key: '${call[2]}', blank: ${call[1]} }`)
        .join(',')}];\n`;
  }
  await withApp(files, async (root) => {
    const answers = new Map<string, string[]>();
    const copies = new Map<string, number>();
    for (const path of Object.keys(files)) {
      const emitted: { masks: { key: string; blank: (text: string) => string }[] } = await import(
        join(root, path)
      );
      for (const { key, blank } of emitted.masks) {
        const actual = corpus.map((text) => blank(text));
        expect(actual, `${path}: ${key}`).toEqual(answers.get(key) ?? actual);
        answers.set(key, actual);
        copies.set(key, (copies.get(key) ?? 0) + 1);
      }
    }
    for (const key of [
      'two-pass-comments',
      'two-pass-code',
      'repo-indexed-code',
      'ts-comments',
      'ts-code',
    ])
      expect(copies.get(`x:${key}:v1`), key).toBeGreaterThan(1);
  });
});

test.each([false, true])('one budget for the run, whatever the keys, shared: %s', (keyed) => {
  // Three texts of ten characters with their answers fit, and what each answer costs beside them.
  const memo = guardSources('.', [], 3 * (10 + 10 + 64)).memoBlank;
  if (memo === undefined) return expect.unreachable('the runner has no text memo');
  const calls: number[] = [];
  const blanks = [0, 1, 2, 3].map((index) => (text: string) => {
    calls.push(index);
    return text.toUpperCase();
  });
  const ask = (index: number): void => {
    const blank = blanks[index] ?? expect.unreachable('no such blanker');
    const text = String(index).padStart(10, 'x');
    expect(memo(blank, text, keyed ? `app:${index}` : undefined)).toBe(text.toUpperCase());
  };
  for (const index of [0, 1, 2, 0, 1, 2]) ask(index);
  expect(calls).toEqual([0, 1, 2]);
  // A fourth, under a key of its own too, takes the place of the oldest and of no other.
  for (const index of [3, 1, 2, 3, 0]) ask(index);
  expect(calls).toEqual([0, 1, 2, 3, 0]);
});

test('a second answer about a text counts too, and goes with it', () => {
  const memo = guardSources('.', [], 10 + 2 * (10 + 64)).memoBlank;
  if (memo === undefined) return expect.unreachable('the runner has no text memo');
  const calls: string[] = [];
  const as = (name: string) => (text: string) => {
    calls.push(`${name}:${text.charAt(0)}`);
    return text;
  };
  const [one, two] = [as('one'), as('two')];
  const [a, b] = ['a'.repeat(10), 'b'.repeat(10)];
  for (const blank of [one, two, one, two]) memo(blank, a);
  expect(calls).toEqual(['one:a', 'two:a']);
  memo(one, b);
  memo(one, a);
  expect(calls).toEqual(['one:a', 'two:a', 'one:b', 'one:a']);
});

test('unkeyed masks never alias a different function over identical text', () => {
  const memo = guardSources('.').memoBlank;
  if (memo === undefined) return expect.unreachable('the runner has no text memo');
  const calls: string[] = [];
  const upper = (text: string): string => {
    calls.push('upper');
    return text.toUpperCase();
  };
  const lower = (text: string): string => {
    calls.push('lower');
    return text.toLowerCase();
  };
  expect(memo(upper, 'Text')).toBe('TEXT');
  expect(memo(lower, 'Text')).toBe('text');
  expect(memo(upper, 'Text')).toBe('TEXT');
  expect(calls).toEqual(['upper', 'lower']);
});

test('an answer larger than the whole budget is given and not kept', () => {
  const memo = guardSources('.', [], 100).memoBlank;
  if (memo === undefined) return expect.unreachable('the runner has no text memo');
  let calls = 0;
  const blank = (text: string): string => {
    calls += 1;
    return text;
  };
  const text = 'a'.repeat(200);
  expect([memo(blank, text), memo(blank, text)]).toEqual([text, text]);
  expect(calls).toBe(2);
  expect([memo(blank, 'a'), memo(blank, 'a')]).toEqual(['a', 'a']);
  expect(calls).toBe(3);
});

test('emitted raw-length masks uses once across duplicate stylesheets', async () => {
  const source = shippedGuardSource('raw-length') ?? expect.unreachable('missing raw-length');
  const start = 'const usesOf = (commentless: string): string =>\n  ';
  expect(source).toContain(start);
  const path = `${GUARD_DIR}/length.ts`;
  const a = 'apps/web/a.module.scss';
  const b = 'apps/web/b.module.scss';
  const scss = ".menu { content: '999px'; padding: 12px; }\n";
  await withApp(
    {
      [path]: source
        .replace(
          start,
          `export let useMasks = 0;\n${start.trimEnd()} {\n  useMasks += 1;\n  return `,
        )
        .replace(').replaceAll(MEDIA, blank);', ').replaceAll(MEDIA, blank);\n};'),
      [a]: scss,
      [b]: scss,
    },
    async (root) => {
      const emitted: { guard: Guard; useMasks: number } = await import(join(root, path));
      const findings = await emitted.guard.check(root, guardSources(root));
      expect(findings.map((finding) => finding.at)).toEqual([`${a}:1`, `${b}:1`]);
      expect(emitted.useMasks).toBe(1);
    },
  );
});

describe('unit · guard sources · one read of the app per gate run', () => {
  test('files() answers app-root-relative paths, sorted, with their text', async () => {
    await withApp(
      { 'apps/web/b.module.scss': '.b{}', 'apps/web/a.module.scss': '.a{}', 'apps/web/a.tsx': 'x' },
      async (root) => {
        expect(await guardSources(root).files('apps/**/*.scss')).toEqual([
          { path: 'apps/web/a.module.scss', text: '.a{}' },
          { path: 'apps/web/b.module.scss', text: '.b{}' },
        ]);
      },
    );
  });

  test('a seeded path is the text the step already read — never a second read of the disk', async () => {
    await withApp(
      { 'apps/web/app/a.ts': 'on disk', 'apps/web/app/b.ts': 'also on disk' },
      async (root) => {
        const sources = guardSources(root, [{ path: 'apps/web/app/a.ts', source: 'already read' }]);
        expect(await sources.files('apps/**/*.ts')).toEqual([
          { path: 'apps/web/app/a.ts', text: 'already read' },
          { path: 'apps/web/app/b.ts', text: 'also on disk' },
        ]);
      },
    );
  });

  test('a dependency, a build output and a cache are never the app', async () => {
    await withApp(
      {
        'apps/web/node_modules/pkg/x.scss': '.x{}',
        'apps/web/.x/static/x.scss': '.x{}',
        'packages/ui/dist/x.scss': '.x{}',
        'apps/web/kept.scss': '.kept{}',
      },
      async (root) => {
        const found = await guardSources(root).files('{apps,packages}/**/*.scss');
        expect(found.map((file) => file.path)).toEqual(['apps/web/kept.scss']);
      },
    );
  });

  // The property the seam exists for. A second ask is the SAME list — not an equal one — so a
  // second guard asking for the stylesheets costs no walk and no read.
  test('the same glob asked twice is one walk, and two globs share each file they both match', async () => {
    await withApp({ 'apps/web/a.module.scss': '.a{}' }, async (root) => {
      const sources = guardSources(root);
      const first = await sources.files('apps/**/*.scss');
      expect(await sources.files('apps/**/*.scss')).toBe(first);
      await Bun.write(join(root, 'apps/web/a.module.scss'), '.changed{}');
      // A different glob over the same file: the text is the one already read this run.
      expect((await sources.files('apps/web/*.scss'))[0]?.text).toBe('.a{}');
    });
  });

  test('compiled() answers the CSS and the class map the build would, once', async () => {
    await withApp(
      { 'apps/web/card.module.scss': '.card { &-title { color: inherit; } }\n' },
      async (root) => {
        const sources = guardSources(root);
        const sheet = await sources.compiled('apps/web/card.module.scss');
        expect(Object.keys(sheet?.classes ?? {})).toEqual(['card-title']);
        expect(sheet?.css).toContain('color:inherit');
        expect(await sources.compiled('apps/web/card.module.scss')).toBe(sheet);
      },
    );
  });

  // Never a throw: `compiled()` answers `undefined` for a sheet it cannot read, and a guard that
  // reports the sheet asks `compileError()` for the compiler's own first line to say why.
  test('a stylesheet that does not compile, or does not exist, is undefined', async () => {
    await withApp({ 'apps/web/bad.module.scss': '.a { color: ; ' }, async (root) => {
      const sources = guardSources(root);
      expect(await sources.compiled('apps/web/bad.module.scss')).toBeUndefined();
      expect(await sources.compiled('apps/web/absent.module.scss')).toBeUndefined();
    });
  });

  test("compileError() is the compiler's first line, and undefined for a sheet that compiles", async () => {
    await withApp(
      { 'apps/web/bad.module.scss': '.a { color: ; ', 'apps/web/ok.module.scss': '.a{color:red}' },
      async (root) => {
        const sources = guardSources(root);
        const error = await sources.compileError?.('apps/web/bad.module.scss');
        expect(error).toBeString();
        expect(error).not.toContain('\n');
        expect(error?.toLowerCase()).toContain('expected');
        // The compiler's words, never the temp root or render's wrapper around them.
        expect(error).not.toContain(root);
        expect(error).not.toContain('did not compile');
        expect(await sources.compileError?.('apps/web/ok.module.scss')).toBeUndefined();
        const absent = await sources.compileError?.('apps/web/absent.module.scss');
        expect(absent).toContain('apps/web/absent.module.scss');
        expect(absent).not.toContain(root);
      },
    );
  });

  test('every guard in one run is handed the SAME sources', async () => {
    const guard = (name: string): string =>
      [
        'export const guard = {',
        `  summary: '${name}',`,
        '  async check(root, sources) {',
        "    const files = await sources.files('apps/**/*.scss');",
        '    globalThis.__seen = [...(globalThis.__seen ?? []), files];',
        '    return [];',
        '  },',
        '};',
        '',
      ].join('\n');
    await withApp(
      {
        [`${GUARD_DIR}/one.ts`]: guard('one'),
        [`${GUARD_DIR}/two.ts`]: guard('two'),
        'apps/web/a.module.scss': '.a{}',
      },
      async (root) => {
        const holder = globalThis as { __seen?: unknown[] };
        holder.__seen = [];
        expect(await guardFindings(root)).toEqual([]);
        expect(holder.__seen).toHaveLength(2);
        expect(holder.__seen[0]).toBe(holder.__seen[1]);
        holder.__seen = undefined as never;
      },
    );
  });
});

// A sheet's `asset()` resolves through the site asset table `loadApp` installs for the build. A
// guard compiles before any app is loaded, and with no table every sheet naming a font read as
// broken — or, before 31.4.1, made the custom-property guard pass the whole app on nothing.
describe('unit · guard sources · asset() in a sheet resolves as the build resolves it', () => {
  const FONT = '@font-face { font-family: x; src: url(asset("assets/fonts/a.woff2")); }\n';
  const SHEET = 'apps/web/shared/global.scss';

  test("a sheet naming an asset the app holds compiles, to the asset's hashed URL", async () => {
    await withApp(
      { [SHEET]: FONT, 'apps/web/site/assets/fonts/a.woff2': 'font bytes' },
      async (root) => {
        const sources = guardSources(root);
        expect(await sources.compileError?.(SHEET)).toBeUndefined();
        expect((await sources.compiled(SHEET))?.css).toMatch(
          /\/assets\/fonts\/a\.[0-9a-f]{8}\.woff2/,
        );
      },
    );
  });

  test('an asset() naming a file the app does not hold is still a compile error', async () => {
    await withApp({ [SHEET]: FONT }, async (root) => {
      const error = await guardSources(root).compileError?.(SHEET);
      expect(error).toContain('no file at apps/web/site/assets/fonts/a.woff2');
      expect(error).not.toContain(root);
    });
  });

  test('a table installed before the compile is the one installed after it', async () => {
    await withApp(
      { [SHEET]: FONT, 'apps/web/site/assets/fonts/a.woff2': 'font bytes' },
      async (root) => {
        setAssetResolver((path) => `/installed/${path}`);
        try {
          expect(await guardSources(root).compileError?.(SHEET)).toBeUndefined();
          expect(asset('assets/fonts/a.woff2')).toBe('/installed/assets/fonts/a.woff2');
        } finally {
          setAssetResolver(undefined);
        }
        // And none left behind where none was installed.
        await guardSources(root).compiled(SHEET);
        expect(() => asset('assets/fonts/a.woff2')).toThrow(/no site asset table installed/);
      },
    );
  });
});
