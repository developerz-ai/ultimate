// The lift body every major-32 guard codemod shares: an edited copy's report-only severity goes in
// any spelling, and a copy whose severity it cannot read is reported with the edit to make by hand.

import { describe, expect, test } from 'bun:test';
import { SHIPPED_GUARD_CONFIG } from '../guards-built-in';
import { shippedGuardSource, shippedGuardTest } from '../templates/scaffold-guards';
import { memoryCodemodApp } from './codemod';
import { liftToError } from './guards-lift';

const PATH = 'guards/raw-frame-loop.ts';
const lift = liftToError(['raw-frame-loop']);
const edited = (severity: string): string =>
  (shippedGuardSource('raw-frame-loop') ?? '')
    .replace('frameLoop', 'frameLoop /* mine */')
    .replace('\nexport const guard: Guard = {', `\nexport const guard: Guard = {\n${severity}`);

describe('unit · liftToError', () => {
  test('an edited copy written with double quotes loses its warning severity', async () => {
    const app = memoryCodemodApp({ [PATH]: edited('  severity: "warning",') });
    const result = await lift(app);
    expect(app.files[PATH]).toBe(edited('').replace('= {\n\n', '= {\n'));
    expect(result).toEqual({ changed: [PATH], skipped: [] });
  });

  test('a root script keeps its shipped guard and companion', async () => {
    const files = {
      [SHIPPED_GUARD_CONFIG]: '{}',
      [PATH]: shippedGuardSource('raw-frame-loop') ?? '',
      'guards/raw-frame-loop.test.ts': shippedGuardTest('raw-frame-loop') ?? '',
      'scripts/check-motion.ts': "import '../guards/raw-frame-loop';",
    };
    const app = memoryCodemodApp({ ...files });
    const result = await lift(app);
    expect(app.files).toEqual(files);
    expect(result.skipped[0]?.reason).toContain('scripts/check-motion.ts');
  });

  test.each([
    ["import '@guards/raw-frame-loop';", { '@guards/*': ['guards/*'] }],
    ["import '@alias';", { '@alias': ['./guards/raw-frame-loop.ts'] }],
  ])('keeps the guard referenced through tsconfig paths: %s', async (source, paths) => {
    const files = {
      [SHIPPED_GUARD_CONFIG]: '{}',
      [PATH]: shippedGuardSource('raw-frame-loop') ?? '',
      'guards/raw-frame-loop.test.ts': shippedGuardTest('raw-frame-loop') ?? '',
      'scripts/check-motion.ts': source,
      'tsconfig.json': '{"extends": "./config/aliases.json"}',
      'config/aliases.json': JSON.stringify({ compilerOptions: { baseUrl: '..', paths } }),
    };
    const app = memoryCodemodApp({ ...files });
    const result = await lift(app);
    expect(app.files).toEqual(files);
    expect(result.skipped[0]?.reason).toContain('scripts/check-motion.ts');
  });

  test.each([
    {
      'tsconfig.json': '{"compilerOptions":{"baseUrl":"."}}',
      'packages/ui/tsconfig.json':
        '{"extends":"../../tsconfig","compilerOptions":{"paths":{"@motion":["guards/raw-frame-loop.ts"]}}}',
      'packages/ui/src/check.ts': "import '@motion';",
    },
    {
      'tsconfig.json':
        '{"compilerOptions":{"baseUrl":"./elsewhere","paths":{"@motion":["guards/raw-frame-loop.ts"]}}}',
      'packages/ui/tsconfig.json':
        '{"extends":"../../tsconfig","compilerOptions":{"baseUrl":"../.."}}',
      'packages/ui/src/check.ts': "import '@motion';",
    },
    {
      'tsconfig.json': '{"extends":"./config/aliases.jsonc"}',
      'config/aliases.jsonc':
        '{ // public path aliases\n "compilerOptions":{"baseUrl":"..","paths":{"@motion":["guards/raw-frame-loop.ts"]}}}',
      'scripts/check.ts': "import '@motion';",
    },
    {
      'packages/ui/package.json': JSON.stringify({
        scripts: { typecheck: '"tsc" -p config/build.json' },
      }),
      'packages/ui/config/build.json':
        '{"compilerOptions":{"paths":{"@motion":["../../../guards/raw-frame-loop.ts"]}}}',
      'packages/ui/src/check.ts': "import '@motion';",
    },
    {
      'package.json': '{"scripts":{"build":"tsc -b"}}',
      'tsconfig.json': '{"references":[{"path":"./config/build.json"}]}',
      'config/build.json':
        '{"compilerOptions":{"paths":{"@motion":["../guards/raw-frame-loop.ts"]}}}',
      'scripts/check.ts': "import '@motion';",
    },
    {
      'package.json': '{"imports":{"#motion":"./guards/raw-frame-loop.ts"}}',
      'scripts/check.ts': "import '#motion';",
    },
  ])(
    'keeps the shipped pair when the alias is inherited or conditionally resolved',
    async (alias) => {
      const files = {
        [SHIPPED_GUARD_CONFIG]: '{}',
        [PATH]: shippedGuardSource('raw-frame-loop') ?? '',
        'guards/raw-frame-loop.test.ts': shippedGuardTest('raw-frame-loop') ?? '',
        ...alias,
      };
      const present = Object.fromEntries(
        Object.entries(files).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
      );
      const app = memoryCodemodApp({ ...present });
      const result = await lift(app);
      expect(app.files).toEqual(present);
      expect(result.skipped).toHaveLength(1);
      const importer = Object.keys(alias).find((path) => path.endsWith('.ts'));
      expect(result.skipped[0]?.reason).toContain(`${importer} import it`);
    },
  );

  test.each([
    './guards/raw-frame-loop.test.ts',
    './guards/raw-*.test.ts',
    './guards/raw-*.test.ts&&echo ok',
    'raw-frame',
    'raw-"frame"',
    'raw-fr\\ame',
  ])('a package script targeting %s keeps the guard pair', async (selection) => {
    const files = {
      [SHIPPED_GUARD_CONFIG]: '{}',
      [PATH]: shippedGuardSource('raw-frame-loop') ?? '',
      'guards/raw-frame-loop.test.ts': shippedGuardTest('raw-frame-loop') ?? '',
      'package.json': JSON.stringify({ scripts: { motion: `bun test ${selection}` } }),
    };
    const app = memoryCodemodApp({ ...files });
    const result = await lift(app);
    expect(app.files).toEqual(files);
    expect(result.skipped[0]?.reason).toContain('package.json scripts.motion');
  });

  test('a compiler project under a changed script directory is kept for verification', async () => {
    const files = {
      [SHIPPED_GUARD_CONFIG]: '{}',
      [PATH]: shippedGuardSource('raw-frame-loop') ?? '',
      'guards/raw-frame-loop.test.ts': shippedGuardTest('raw-frame-loop') ?? '',
      'package.json': '{"scripts":{"types":"cd packages/ui && tsc -p config/build.json"}}',
      'config/build.json': '{"compilerOptions":{"paths":{"@motion":["./other.ts"]}}}',
      'packages/ui/config/build.json':
        '{"compilerOptions":{"paths":{"@motion":["../../../guards/raw-frame-loop.ts"]}}}',
      'packages/ui/src/check.ts': "import '@motion';",
    };
    const app = memoryCodemodApp({ ...files });
    const result = await lift(app);
    expect(app.files).toEqual(files);
    expect(result.skipped[0]?.reason).toContain(
      'alias settings could not be resolved for package.json scripts.types',
    );
  });

  test('an unreadable extended config keeps the shipped guard and explains the uncertainty', async () => {
    const files = {
      [SHIPPED_GUARD_CONFIG]: '{}',
      [PATH]: shippedGuardSource('raw-frame-loop') ?? '',
      'guards/raw-frame-loop.test.ts': shippedGuardTest('raw-frame-loop') ?? '',
      'tsconfig.json': '{"extends":"./config/aliases.jsonc"}',
      'scripts/check.ts': "import '@motion';",
    };
    const base = memoryCodemodApp({ ...files, 'config/aliases.jsonc': '{}' });
    const app = {
      ...base,
      read: (path: string) =>
        path === 'config/aliases.jsonc'
          ? Promise.reject(new TypeError('read refused'))
          : base.read(path),
    };
    const result = await lift(app);
    expect(app.files[PATH]).toBe(files[PATH]);
    expect(app.files['guards/raw-frame-loop.test.ts']).toBe(files['guards/raw-frame-loop.test.ts']);
    expect(result.skipped[0]?.reason).toContain(
      'alias settings could not be resolved for tsconfig.json',
    );
  });

  test('a legacy app retains the guard until built-ins can gate', async () => {
    const before = shippedGuardSource('raw-frame-loop') ?? '';
    const app = memoryCodemodApp({ [PATH]: before });
    const result = await lift(app);
    expect(app.files[PATH]).toBe(before);
    expect(result.skipped[0]?.reason).toContain(SHIPPED_GUARD_CONFIG);
  });

  test('a severity it cannot read is left as written and reported', async () => {
    const before = edited('  severity: LEVEL,');
    const app = memoryCodemodApp({ [PATH]: before });
    const result = await lift(app);
    expect(app.files[PATH]).toBe(before);
    expect(result.changed).toEqual([]);
    expect(result.skipped).toEqual([
      {
        path: PATH,
        reason:
          "raw-frame-loop gates as an error from 32.0.0, but its exported `guard`'s severity is `LEVEL`, not a warning literal: remove the severity property in guards/raw-frame-loop.ts",
      },
    ]);
  });
});
