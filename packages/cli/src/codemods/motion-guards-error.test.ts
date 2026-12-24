// The major 32 migration: the motion and effect guards gate in every app. A warning row, a released
// vendored copy and an edited vendored copy each end up gating; an error or off row, another
// guard's row and a second run are left alone.

import { describe, expect, test } from 'bun:test';
import { SHIPPED_GUARD_CONFIG } from '../guards-built-in';
import { shippedGuardSource, shippedGuardTest } from '../templates/scaffold-guards';
import { memoryCodemodApp } from './codemod';
import { codemod } from './motion-guards-error';

const rows = (files: Record<string, string>): unknown =>
  JSON.parse(files[SHIPPED_GUARD_CONFIG] ?? 'null')?.severity;
const config = (severity: Record<string, string>): string => JSON.stringify({ severity });
const reportOnly = (name: string): string =>
  (shippedGuardSource(name) ?? '').replace(
    '\nexport const guard: Guard = {',
    "\nexport const guard: Guard = {\n  severity: 'warning',",
  );

describe('unit · codemod motion-guards-error', () => {
  test('a warning row for the three guards goes; every other row stays', async () => {
    const app = memoryCodemodApp({
      [SHIPPED_GUARD_CONFIG]: config({
        'motion-adapter': 'warning',
        'raw-frame-loop': 'warning',
        'effect-without-fallback': 'warning',
        'raw-motion-script': 'warning',
        'runtime-pin': 'warning',
        'unzoned-date': 'off',
      }),
    });
    const result = await codemod.run(app);
    expect(rows(app.files)).toEqual({
      'raw-motion-script': 'warning',
      'runtime-pin': 'warning',
      'unzoned-date': 'off',
    });
    expect(result.changed).toEqual([SHIPPED_GUARD_CONFIG]);
  });

  test('an allow row the app wrote rides through as written', async () => {
    const allow = { 'raw-fetch': [{ glob: 'packages/x/src/a.ts', why: 'a vendor SDK' }] };
    const app = memoryCodemodApp({
      [SHIPPED_GUARD_CONFIG]: JSON.stringify({ severity: { 'motion-adapter': 'warning' }, allow }),
    });
    await codemod.run(app);
    expect(JSON.parse(app.files[SHIPPED_GUARD_CONFIG] ?? '')).toEqual({ severity: {}, allow });
  });

  test('an error or off row is the app’s choice and is kept', async () => {
    const before = config({ 'motion-adapter': 'error', 'raw-frame-loop': 'off' });
    const app = memoryCodemodApp({ [SHIPPED_GUARD_CONFIG]: before });
    const result = await codemod.run(app);
    expect(app.files[SHIPPED_GUARD_CONFIG]).toBe(before);
    expect(result.changed).toEqual([]);
  });

  test('an unedited vendored copy and the shipped test are deleted, with no notice', async () => {
    const copy = shippedGuardSource('motion-adapter') ?? '';
    const shippedTest = shippedGuardTest('motion-adapter') ?? '';
    expect(copy).not.toBe('');
    expect(shippedTest).not.toBe('');
    const app = memoryCodemodApp({
      [SHIPPED_GUARD_CONFIG]: config({}),
      'guards/motion-adapter.ts': copy,
      'guards/motion-adapter.test.ts': shippedTest,
    });
    const result = await codemod.run(app);
    expect(app.files['guards/motion-adapter.ts']).toBeUndefined();
    expect(app.files['guards/motion-adapter.test.ts']).toBeUndefined();
    expect(result).toEqual({
      changed: ['guards/motion-adapter.ts', 'guards/motion-adapter.test.ts'],
      skipped: [],
    });
  });

  test('an edited companion test keeps both files, its import working, and says so', async () => {
    const copy = shippedGuardSource('raw-frame-loop') ?? '';
    const edited = `${shippedGuardTest('raw-frame-loop') ?? ''}\ntest('my case', () => {});\n`;
    const app = memoryCodemodApp({
      [SHIPPED_GUARD_CONFIG]: config({}),
      'guards/raw-frame-loop.ts': copy,
      'guards/raw-frame-loop.test.ts': edited,
    });
    const result = await codemod.run(app);
    expect(app.files['guards/raw-frame-loop.test.ts']).toBe(edited);
    expect(edited).toContain("from './raw-frame-loop'");
    expect(app.files['guards/raw-frame-loop.ts']).toBe(copy);
    expect(result.changed).toEqual([]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]?.path).toBe('guards/raw-frame-loop.test.ts');
    expect(result.skipped[0]?.reason).toContain(
      'rm guards/raw-frame-loop.ts guards/raw-frame-loop.test.ts',
    );
    expect(result.skipped[0]?.diff).toContain("+test('my case'");
  });

  test('a .test.tsx companion with a case of its own is judged too: nothing is deleted', async () => {
    const copy = shippedGuardSource('raw-frame-loop') ?? '';
    const shippedTest = shippedGuardTest('raw-frame-loop') ?? '';
    const tsx = "import { rawFrameLoops } from './raw-frame-loop';\ntest('mine', () => {});\n";
    const app = memoryCodemodApp({
      [SHIPPED_GUARD_CONFIG]: config({}),
      'guards/raw-frame-loop.ts': copy,
      'guards/raw-frame-loop.test.ts': shippedTest,
      'guards/raw-frame-loop.test.tsx': tsx,
    });
    const result = await codemod.run(app);
    expect(app.files['guards/raw-frame-loop.ts']).toBe(copy);
    expect(app.files['guards/raw-frame-loop.test.ts']).toBe(shippedTest);
    expect(app.files['guards/raw-frame-loop.test.tsx']).toBe(tsx);
    expect(result.changed).toEqual([]);
    expect(result.skipped.map((skip) => skip.path)).toEqual(['guards/raw-frame-loop.test.tsx']);
    expect(result.skipped[0]?.reason).toContain(
      'rm guards/raw-frame-loop.ts guards/raw-frame-loop.test.ts guards/raw-frame-loop.test.tsx',
    );
  });

  test('a guard another file imports is kept, and every importer is named', async () => {
    const copy = shippedGuardSource('raw-frame-loop') ?? '';
    const files = {
      [SHIPPED_GUARD_CONFIG]: config({}),
      'guards/raw-frame-loop.ts': copy,
      'guards/raw-frame-loop.test.ts': shippedGuardTest('raw-frame-loop') ?? '',
      'guards/no-loops.ts': "import { rawFrameLoops } from './raw-frame-loop';\n",
      'apps/web/frames.test.ts':
        "import { rawFrameLoops } from '../../guards/raw-frame-loop.ts';\n",
      'apps/web/other.test.ts': "import { x } from './raw-frame-loop';\n",
    };
    const app = memoryCodemodApp({ ...files });
    const result = await codemod.run(app);
    expect(app.files).toEqual(files);
    expect(result).toEqual({
      changed: [],
      skipped: [
        {
          path: 'guards/raw-frame-loop.ts',
          reason:
            'kept: the rule is the shipped one, run built in once the copy goes, but apps/web/frames.test.ts, guards/no-loops.ts import it — repoint each importer off it, then rm guards/raw-frame-loop.ts guards/raw-frame-loop.test.ts',
        },
      ],
    });
  });

  test('a side-effect, re-export or dynamic import in app source is an importer too', async () => {
    const files = {
      [SHIPPED_GUARD_CONFIG]: config({}),
      'guards/raw-frame-loop.ts': shippedGuardSource('raw-frame-loop') ?? '',
      'guards/setup.ts': "import './raw-frame-loop';\n",
      'apps/web/lib/frames.ts': "export { rawFrameLoops } from '../../../guards/raw-frame-loop';\n",
      'packages/x/src/lazy.ts': "const m = await import('../../../guards/raw-frame-loop.ts');\n",
      'packages/x/node_modules/y/index.ts': "import '../../../../guards/raw-frame-loop';\n",
    };
    const app = memoryCodemodApp({ ...files });
    const result = await codemod.run(app);
    expect(app.files).toEqual(files);
    expect(result.skipped.map((skip) => skip.reason)).toEqual([
      'kept: the rule is the shipped one, run built in once the copy goes, but apps/web/lib/frames.ts, guards/setup.ts, packages/x/src/lazy.ts import it — repoint each importer off it, then rm guards/raw-frame-loop.ts',
    ]);
  });

  test('edited tests and importers together are one notice: move both, then one rm', async () => {
    const mine = "import { rawFrameLoops } from './raw-frame-loop';\ntest('mine', () => {});\n";
    const app = memoryCodemodApp({
      [SHIPPED_GUARD_CONFIG]: config({}),
      'guards/raw-frame-loop.ts': shippedGuardSource('raw-frame-loop') ?? '',
      'guards/raw-frame-loop.test.ts': mine,
      'guards/no-loops.ts': "import { rawFrameLoops } from './raw-frame-loop';\n",
    });
    const result = await codemod.run(app);
    expect(result.changed).toEqual([]);
    expect(result.skipped.map(({ path, reason }) => ({ path, reason }))).toEqual([
      {
        path: 'guards/raw-frame-loop.test.ts',
        reason:
          'kept: the rule is the shipped one, run built in once the copy goes, but guards/raw-frame-loop.test.ts holds cases no release shipped (in the diff), and guards/no-loops.ts import it — carry every case to a test of your own, and repoint each importer off it, then rm guards/raw-frame-loop.ts guards/raw-frame-loop.test.ts',
      },
    ]);
  });

  test('several companions with cases of their own are one notice naming each', async () => {
    const copy = shippedGuardSource('raw-frame-loop') ?? '';
    const mine = "import { rawFrameLoops } from './raw-frame-loop';\ntest('mine', () => {});\n";
    const app = memoryCodemodApp({
      [SHIPPED_GUARD_CONFIG]: config({}),
      'guards/raw-frame-loop.ts': copy,
      'guards/raw-frame-loop.test.ts': mine,
      'guards/raw-frame-loop.test.tsx': mine,
    });
    const result = await codemod.run(app);
    expect(result.changed).toEqual([]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]?.reason).toContain(
      'guards/raw-frame-loop.test.ts, guards/raw-frame-loop.test.tsx hold cases no release shipped',
    );
    expect(result.skipped[0]?.reason).toContain(
      'then rm guards/raw-frame-loop.ts guards/raw-frame-loop.test.ts guards/raw-frame-loop.test.tsx',
    );
  });

  test('an edited vendored copy keeps its edit and loses only the report-only line', async () => {
    const edited = reportOnly('raw-frame-loop').replace('frameLoop', 'frameLoop /* mine */');
    const app = memoryCodemodApp({ 'guards/raw-frame-loop.ts': edited });
    const result = await codemod.run(app);
    const after = app.files['guards/raw-frame-loop.ts'] ?? '';
    expect(after).toContain('/* mine */');
    expect(after).not.toContain("severity: 'warning'");
    expect(result.changed).toContain('guards/raw-frame-loop.ts');
  });

  test('a second run changes nothing', async () => {
    const app = memoryCodemodApp({
      [SHIPPED_GUARD_CONFIG]: config({ 'motion-adapter': 'warning' }),
      'guards/raw-frame-loop.ts': reportOnly('raw-frame-loop').replace(
        'frameLoop',
        'frameLoop /* x */',
      ),
    });
    await codemod.run(app);
    const once = { ...app.files };
    const again = await codemod.run(app);
    expect(app.files).toEqual(once);
    expect(again.changed).toEqual([]);
  });
});
